/**
 * The plan projection: a validated itinerary becomes the trip's `trip_steps` and its
 * `itinerary_json` (prompt.md §4 "the Planner produces an Itinerary", §9).
 *
 * Why this exists at all: the Planner hands its result to the orchestrator as validated JSON, and
 * **nothing else in the system turns that JSON into the rows the rest of the demo reads**. Without
 * this step a freshly requested trip has a quote but no steps — so the Booker has nothing to assign,
 * the Trip Monitor has no transfer to shift, "today's programme" is empty and the three incidents
 * cannot even be attempted. That is the hole this module fills; it is not optional decoration.
 *
 * Rules it respects:
 *  - **every figure comes from the itinerary**, which came from `validateItinerary` (R7). This module
 *    copies times, refs and room counts; it computes nothing and invents nothing;
 *  - it writes through the **`WorkpegWriter` port** for the steps (they are new rows, which an agent
 *    may add) and through the trip service's own append for the trip row (the platform owns the
 *    projection, exactly as `acceptQuote` writes the accepted status);
 *  - it is **idempotent**: the step refs are derived from the itinerary's own step ids, so a retried
 *    alarm re-appends the same refs and the writer deduplicates them.
 *
 * What it deliberately does **not** do: re-materialise the steps of a trip that already has them.
 * A revision ("cheaper hotel") changes the itinerary and the quote; rewriting the steps would also
 * have to release and re-place assignments and bookings, which is an operator decision (a high-risk
 * order), not something a background run may do. It logs that clearly instead of half-doing it.
 */

import type { Logger, WorkpegWriter } from '@safarios/agents';
import { kigaliDate } from '@safarios/agents';
import {
  type AccommodationRow,
  type ActivityRow,
  classifyRisk,
  type Itinerary,
  type ItineraryStep,
  newStepRef,
  parseItinerary,
  type StepStatus,
  stepRefSchema,
  type TrajetRow,
  type TripStepRow,
} from '@safarios/shared';
import type { ReplicaClient } from '../services/replica-client';

export interface MaterialiseInput {
  readonly tripRef: string;
  /** Run that produced this itinerary (for agent_orders). */
  readonly runId: string;
  /** The itinerary JSON the Planner carried (`RunCarry.itineraryJson`). */
  readonly itineraryJson: string;
  readonly replica: ReplicaClient;
  readonly writer: WorkpegWriter;
  readonly logger: Logger;
  readonly nowIso: string;
}

export interface MaterialiseResult {
  readonly created: number;
  /** Step rows updated to match a revised itinerary. */
  readonly synced: number;
  readonly skipped: boolean;
  readonly reason: string | null;
}

/** Parses an itinerary defensively; `null` when the carry is not one. */
export function parseItineraryCarry(json: string): Itinerary | null {
  try {
    return parseItinerary(JSON.parse(json) as unknown);
  } catch {
    return null;
  }
}

/**
 * Writes the itinerary of a trip as rows.
 *
 * Returns `skipped: true` when the trip already has steps (a revision) or when the itinerary is
 * unusable; both cases are logged with the reason so an operator reading the log is not misled.
 */
export async function materialisePlan(input: MaterialiseInput): Promise<MaterialiseResult> {
  const itinerary = parseItineraryCarry(input.itineraryJson);
  if (itinerary === null) {
    input.logger.log('warn', 'the planned itinerary could not be parsed; no steps written', {
      tripRef: input.tripRef,
    });
    return {
      created: 0,
      synced: 0,
      skipped: true,
      reason: 'the planned itinerary is not a valid Itinerary',
    };
  }
  if (itinerary.days.length === 0) {
    return { created: 0, synced: 0, skipped: true, reason: 'the planned itinerary has no day' };
  }

  const existing = await input.replica.rows('trip_steps', { filter: { trip_ref: input.tripRef } });
  const stepsExist = existing.length > 0;
  if (stepsExist) {
    input.logger.log('info', 'the trip already has steps; only its itinerary is updated', {
      tripRef: input.tripRef,
      existingSteps: existing.length,
      consequence:
        'a revision replaces the itinerary (which Finance prices) but not the step rows, which would need operator-approved orders',
    });
  }

  const [trajets, activities, accommodations] = await Promise.all([
    input.replica.rows('trajets'),
    input.replica.rows('activities'),
    input.replica.rows('accommodations'),
  ]);
  const trajetByRef = new Map(
    trajets
      .filter((row): row is TrajetRow => typeof row['ref'] === 'string')
      .map((row) => [String(row['ref']), row as unknown as TrajetRow]),
  );
  const activityByRef = new Map(
    activities
      .filter((row): row is ActivityRow => typeof row['ref'] === 'string')
      .map((row) => [String(row['ref']), row as unknown as ActivityRow]),
  );
  const accommodationByRef = new Map(
    accommodations
      .filter((row): row is AccommodationRow => typeof row['ref'] === 'string')
      .map((row) => [String(row['ref']), row as unknown as AccommodationRow]),
  );

  let created = 0;
  let synced = 0;
  if (!stepsExist) {
    for (const day of itinerary.days) {
      for (const [index, step] of day.steps.entries()) {
        const row = toStepRow({
          step,
          tripRef: input.tripRef,
          day: day.day,
          seq: index + 1,
          nowIso: input.nowIso,
          trajetByRef,
          activityByRef,
          accommodationByRef,
        });
        const appended = await input.writer.appendRecord(
          'trip_steps',
          row as unknown as Record<string, unknown>,
        );
        if (!appended.deduplicated) created += 1;
      }
    }
  } else {
    synced = await syncExistingStepsFromItinerary({
      tripRef: input.tripRef,
      runId: input.runId,
      itinerary,
      existing,
      trajetByRef,
      activityByRef,
      accommodationByRef,
      writer: input.writer,
      logger: input.logger,
      nowIso: input.nowIso,
    });
  }

  // The trip row carries the itinerary the tourist app renders and Finance prices. Written here
  // rather than by an agent because it is the platform persisting a validated artefact (the same
  // way `acceptQuote` writes the accepted status), not an agent editing an operator-owned field.
  //
  // This must happen on **every** plan step, not only the first: a revision produces a new
  // itinerary, and Finance prices `trips.itinerary_json` — leaving the old one there while the
  // quote version advances would show the tourist a v2 quote for v1's programme at v1's price.
  const stepRows = (
    await input.replica.rows('trip_steps', { filter: { trip_ref: input.tripRef } })
  ).map((row) => row as unknown as TripStepRow);
  const alignedItinerary =
    stepRows.length > 0 ? alignItineraryWithTripSteps(itinerary, stepRows) : itinerary;

  const tripRow = await input.replica.getRow('trips', input.tripRef);
  if (tripRow !== null) {
    const existingTitle = typeof tripRow['title'] === 'string' ? tripRow['title'] : null;
    const title = tripTitleFromItinerary(alignedItinerary, existingTitle);
    await input.replica.append(
      'trips',
      {
        ...tripRow,
        title,
        itinerary_json: JSON.stringify(alignedItinerary),
        start_date: alignedItinerary.startDate,
        end_date: alignedItinerary.endDate,
        pax: alignedItinerary.pax,
        updated_at: input.nowIso,
      },
      { syncState: 'pending' },
    );
  }

  input.logger.log('info', 'materialised the planned itinerary', {
    tripRef: input.tripRef,
    steps: created,
    syncedSteps: synced,
    template: itinerary.templateName,
    replacedItinerary: stepsExist,
  });
  return {
    created,
    synced,
    skipped: stepsExist && synced === 0,
    reason:
      stepsExist && synced === 0
        ? 'the step rows could not be synced; the itinerary was replaced'
        : stepsExist
          ? 'the step rows were synced to the revised itinerary'
          : null,
  };
}

/** Copies canonical `stp_` refs (and transfer times) from materialised rows into the itinerary JSON. */
export function alignItineraryWithTripSteps(
  itinerary: Itinerary,
  steps: readonly TripStepRow[],
): Itinerary {
  const sorted = [...steps]
    .filter((row) => row.trip_ref === steps[0]?.trip_ref)
    .sort((a, b) => a.day - b.day || a.seq - b.seq);
  const days = itinerary.days.map((day) => ({
    ...day,
    steps: day.steps.map((step, index) => {
      const row =
        sorted.find((entry) => entry.day === day.day && entry.seq === index + 1) ??
        sorted.find((entry) => entry.ref === step.id);
      if (row === undefined) return step;
      if (step.kind === 'transfer') {
        return {
          ...step,
          id: row.ref,
          ...(row.start_at !== null ? { startAt: row.start_at } : {}),
          ...(row.start_at !== null && row.end_at !== null
            ? {
                durationMinutes: transferDurationMinutes(
                  row.start_at,
                  row.end_at,
                  step.durationMinutes,
                ),
              }
            : {}),
        };
      }
      return { ...step, id: row.ref };
    }),
  }));
  return { ...itinerary, days };
}

function transferDurationMinutes(startAt: string, endAt: string, fallback: number): number {
  const start = Date.parse(startAt);
  const end = Date.parse(endAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return fallback;
  return Math.max(1, Math.round((end - start) / 60_000));
}

function tripTitleFromItinerary(itinerary: Itinerary, existingTitle: string | null): string {
  const base = itinerary.templateName ?? 'Safari trip';
  const suffix = existingTitle?.match(/\(([^)]+)\)\s*$/)?.[1];
  return suffix !== undefined && suffix !== '' ? `${base} (${suffix})` : base;
}

/** Aligns existing `trip_steps` rows with a revised itinerary (same day/seq positions). */
export async function syncExistingStepsFromItinerary(input: {
  readonly tripRef: string;
  readonly runId: string;
  readonly itinerary: Itinerary;
  readonly existing: readonly Record<string, unknown>[];
  readonly trajetByRef: ReadonlyMap<string, TrajetRow>;
  readonly activityByRef: ReadonlyMap<string, ActivityRow>;
  readonly accommodationByRef: ReadonlyMap<string, AccommodationRow>;
  readonly writer: WorkpegWriter;
  readonly logger: Logger;
  readonly nowIso: string;
}): Promise<number> {
  const planned: { readonly day: number; readonly seq: number; readonly step: ItineraryStep }[] =
    [];
  for (const day of input.itinerary.days) {
    for (const [index, step] of day.steps.entries()) {
      planned.push({ day: day.day, seq: index + 1, step });
    }
  }
  const sortedExisting = input.existing
    .map((row) => row as unknown as TripStepRow)
    .filter((row) => row.trip_ref === input.tripRef)
    .sort((a, b) => a.day - b.day || a.seq - b.seq);

  if (sortedExisting.length !== planned.length) {
    input.logger.log('warn', 'revision step count differs from existing rows; partial sync only', {
      tripRef: input.tripRef,
      existing: sortedExisting.length,
      planned: planned.length,
    });
  }

  let synced = 0;
  const existingByRef = new Map(sortedExisting.map((row) => [row.ref, row]));
  for (let index = 0; index < planned.length; index += 1) {
    const plan = planned[index];
    if (plan === undefined) continue;
    const row =
      existingByRef.get(plan.step.id) ??
      sortedExisting[index] ??
      sortedExisting.find((entry) => entry.day === plan.day && entry.seq === plan.seq);
    if (row === undefined) continue;
    const desired = toStepRow({
      step: plan.step,
      tripRef: input.tripRef,
      day: plan.day,
      seq: plan.seq,
      nowIso: input.nowIso,
      trajetByRef: input.trajetByRef,
      activityByRef: input.activityByRef,
      accommodationByRef: input.accommodationByRef,
    });
    const patch: Record<string, unknown> = { updated_at: input.nowIso };
    if (row.kind !== desired.kind) patch['kind'] = desired.kind;
    if (desired.kind === 'night' && row.accommodation_ref !== desired.accommodation_ref) {
      patch['accommodation_ref'] = desired.accommodation_ref;
      patch['rooms'] = desired.rooms;
    }
    if (desired.kind === 'activity' && row.activity_ref !== desired.activity_ref) {
      patch['activity_ref'] = desired.activity_ref;
      patch['start_at'] = desired.start_at;
      patch['end_at'] = desired.end_at;
    }
    if (desired.kind === 'transfer') {
      if (row.trajet_ref !== desired.trajet_ref) patch['trajet_ref'] = desired.trajet_ref;
      if (row.start_at !== desired.start_at) patch['start_at'] = desired.start_at;
      if (row.end_at !== desired.end_at) patch['end_at'] = desired.end_at;
    }
    if (Object.keys(patch).length <= 1) continue;
    await input.writer.appendOrder({
      runId: input.runId,
      agent: 'planner',
      op: 'update',
      tableAlias: 'trip_steps',
      targetRef: row.ref,
      patch,
      reason: 'Revision: align trip step with the updated itinerary.',
      risk: classifyRisk({ op: 'update', tableAlias: 'trip_steps', patch }),
    });
    synced += 1;
  }
  return synced;
}

/** One itinerary step → one `trip_steps` row. No number is computed here. */
function stepRefFromItinerary(step: ItineraryStep): string {
  const parsed = stepRefSchema.safeParse(step.id);
  return parsed.success ? parsed.data : newStepRef();
}

function toStepRow(input: {
  readonly step: ItineraryStep;
  readonly tripRef: string;
  readonly day: number;
  readonly seq: number;
  readonly nowIso: string;
  readonly trajetByRef: ReadonlyMap<string, TrajetRow>;
  readonly activityByRef: ReadonlyMap<string, ActivityRow>;
  readonly accommodationByRef: ReadonlyMap<string, AccommodationRow>;
}): TripStepRow {
  const status: StepStatus = 'planned';
  const base = {
    ref: stepRefFromItinerary(input.step),
    created_at: input.nowIso,
    updated_at: input.nowIso,
    source: 'agent' as const,
    trip_ref: input.tripRef as TripStepRow['trip_ref'],
    day: input.day,
    seq: input.seq,
    status,
  };

  switch (input.step.kind) {
    case 'transfer': {
      const trajetRef = input.step.trajetRef;
      return {
        ...base,
        kind: 'transfer',
        start_at: input.step.startAt,
        end_at: endOf(input.step.startAt, input.step.durationMinutes),
        trajet_ref: trajetRef === null ? null : (trajetRef as TripStepRow['trajet_ref']),
        activity_ref: null,
        accommodation_ref: null,
        vehicle_ref: null,
        driver_ref: null,
        guide_ref: null,
        rooms: null,
      };
    }
    case 'activity':
      return {
        ...base,
        kind: 'activity',
        start_at: input.step.startAt,
        end_at: input.step.endAt,
        trajet_ref: null,
        activity_ref: input.step.activityRef as TripStepRow['activity_ref'],
        accommodation_ref: null,
        vehicle_ref: null,
        driver_ref: null,
        guide_ref: null,
        rooms: null,
      };
    case 'night':
      return {
        ...base,
        kind: 'night',
        // A night step has no clock time in the itinerary; the trip's own convention (the seed and
        // the builder both use a 15:00 Kigali check-in) is left to the day, so `start_at` is null.
        start_at: null,
        end_at: null,
        trajet_ref: null,
        activity_ref: null,
        accommodation_ref: input.step.accommodationRef as TripStepRow['accommodation_ref'],
        vehicle_ref: null,
        driver_ref: null,
        guide_ref: null,
        rooms: input.step.rooms,
      };
  }
}

/** `startAt + durationMinutes`, or `null` when the start is unknown. */
function endOf(startAt: string, durationMinutes: number): string | null {
  const ms = Date.parse(startAt);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms + durationMinutes * 60_000).toISOString();
}

/** The Kigali day of a step, for the logs (kept local so the module has no other dependency). */
export function stepDayOf(iso: string): string {
  return kigaliDate(iso);
}

/**
 * The triggers whose run plans an itinerary. Everything else (`quote.accepted`,
 * `payment.succeeded`, incidents, assistant commands) reuses the trip's existing itinerary, so only
 * these three can produce a new `itinerary_json` worth projecting.
 */
export const PLANNING_TRIGGERS = [
  'trip.requested',
  'trip.message',
  'channel.message_received',
] as const;
