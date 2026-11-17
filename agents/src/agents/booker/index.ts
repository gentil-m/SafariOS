/**
 * Booker agent entry point (prompt.md §10, agent 2; §10.1 deterministic fallback).
 *
 * The fallback is the whole booking sequence in code: hold the rooms for the nights of the
 * itinerary, hold the permits the activities need, then assign the first free vehicle and driver.
 * It is idempotent (each hold checks for an existing one first), so re-running it after a partial
 * failure does not duplicate anything — which is exactly what a retried alarm needs.
 */
import type { ActivityRow, BookingRow } from '@safarios/shared';
import { classifyRisk, newBookingRef } from '@safarios/shared';
import { readTable } from '../../data/rows';
import {
  findFreeDriver,
  findFreeVehicle,
  liveBookingsOf,
  permitAvailability,
  roomsAvailability,
  tripStepsOf,
} from '../../domain/availability';
import { loadCatalogue, loadTrip } from '../../domain/catalogue';
import type { AgentContext } from '../../ports';
import { kigaliDate } from '../../time';
import {
  type AgentDefinition,
  type AgentRunInput,
  type BoundAgent,
  createAgent,
  type LlmRunner,
} from '../harness';
import { promptSource } from './prompt.generated';
import { bookerTools } from './tools';

/** One hold or assignment the Booker performed, for the summary and the tests. */
export interface BookingAction {
  readonly kind: 'room' | 'permit' | 'vehicle' | 'driver' | 'guide';
  readonly status: 'held' | 'skipped' | 'refused';
  readonly resourceRef: string;
  readonly label: string;
  readonly dateFrom: string | null;
  readonly dateTo: string | null;
  readonly reason: string | null;
}

export interface BookerOutput {
  readonly actions: readonly BookingAction[];
  readonly heldCount: number;
  readonly refusedCount: number;
  /** Things the operator must handle by hand (no free vehicle, quota short…). */
  readonly escalations: readonly string[];
}

/* ------------------------------------------------------------------------- */
/* Deterministic path                                                        */
/* ------------------------------------------------------------------------- */

/** The nights of an itinerary, as `{ date, accommodationRef, rooms }`. */
export function nightsOf(itinerary: {
  readonly days: readonly {
    readonly date: string;
    readonly steps: readonly {
      readonly kind: string;
      readonly accommodationRef?: string;
      readonly rooms?: number;
    }[];
  }[];
}): { date: string; accommodationRef: string; rooms: number }[] {
  const out: { date: string; accommodationRef: string; rooms: number }[] = [];
  for (const day of itinerary.days) {
    for (const step of day.steps) {
      if (step.kind !== 'night') continue;
      if (step.accommodationRef === undefined || step.rooms === undefined) continue;
      out.push({ date: day.date, accommodationRef: step.accommodationRef, rooms: step.rooms });
    }
  }
  return out;
}

/** The permits an itinerary needs, aggregated per `(permitTypeRef, date)`. */
export function permitsOf(
  itinerary: {
    readonly pax: number;
    readonly days: readonly {
      readonly date: string;
      readonly steps: readonly {
        readonly kind: string;
        readonly activityRef?: string;
        readonly pax?: number;
      }[];
    }[];
  },
  activities: readonly ActivityRow[],
): { permitTypeRef: string; date: string; qty: number }[] {
  const byRef = new Map(activities.map((row) => [row.ref, row]));
  const demand = new Map<string, { permitTypeRef: string; date: string; qty: number }>();
  for (const day of itinerary.days) {
    for (const step of day.steps) {
      if (step.kind !== 'activity' || step.activityRef === undefined) continue;
      const activity = byRef.get(step.activityRef);
      if (activity === undefined || activity.permit_type_ref === null) continue;
      const key = `${activity.permit_type_ref}|${day.date}`;
      const current = demand.get(key);
      const qty = step.pax ?? itinerary.pax;
      if (current === undefined)
        demand.set(key, { permitTypeRef: activity.permit_type_ref, date: day.date, qty });
      else current.qty += qty;
    }
  }
  return [...demand.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/** Books everything the itinerary needs, without an LLM. */
export async function bookDeterministically(
  _input: AgentRunInput,
  context: AgentContext,
): Promise<{ output: BookerOutput; log: string[] }> {
  const log: string[] = [];
  const actions: BookingAction[] = [];
  const escalations: string[] = [];
  const tripRef = context.tripRef;

  if (tripRef === null) {
    return {
      output: { actions, heldCount: 0, refusedCount: 0, escalations: ['no trip in this run'] },
      log: ['no trip in this run: nothing to book'],
    };
  }

  const bundle = await loadTrip(context, tripRef);
  if (bundle === null) {
    return {
      output: { actions, heldCount: 0, refusedCount: 0, escalations: ['unknown trip'] },
      log: ['unknown trip: nothing to book'],
    };
  }
  if (bundle.trip.itinerary_json === null) {
    return {
      output: {
        actions,
        heldCount: 0,
        refusedCount: 0,
        escalations: ['the trip has no itinerary'],
      },
      log: ['no itinerary on the trip: the Planner must run before the Booker'],
    };
  }

  const catalogue = await loadCatalogue(context);
  let itinerary: {
    pax: number;
    days: readonly {
      date: string;
      steps: readonly {
        kind: string;
        accommodationRef?: string;
        rooms?: number;
        activityRef?: string;
        pax?: number;
      }[];
    }[];
  };
  try {
    itinerary = JSON.parse(bundle.trip.itinerary_json) as typeof itinerary;
  } catch {
    return {
      output: {
        actions,
        heldCount: 0,
        refusedCount: 0,
        escalations: ['the itinerary is not valid JSON'],
      },
      log: ['the itinerary of the trip is corrupt: nothing booked'],
    };
  }

  const byRef = new Map(catalogue.accommodations.map((row) => [row.ref, row]));
  const liveBookings: BookingRow[] = [...catalogue.bookings];

  /* Rooms ---------------------------------------------------------------- */
  for (const night of nightsOf(itinerary)) {
    const accommodation = byRef.get(night.accommodationRef);
    if (accommodation === undefined) {
      actions.push({
        kind: 'room',
        status: 'refused',
        resourceRef: night.accommodationRef,
        label: night.accommodationRef,
        dateFrom: night.date,
        dateTo: night.date,
        reason: 'unknown accommodation',
      });
      continue;
    }
    const alreadyHeld = liveBookings.find(
      (booking) =>
        booking.kind === 'room' &&
        booking.trip_ref === tripRef &&
        booking.resource_ref === accommodation.ref &&
        booking.date_from <= night.date &&
        booking.date_to >= night.date &&
        booking.status !== 'released',
    );
    if (alreadyHeld !== undefined) {
      actions.push({
        kind: 'room',
        status: 'skipped',
        resourceRef: accommodation.ref,
        label: accommodation.name,
        dateFrom: night.date,
        dateTo: night.date,
        reason: 'already held',
      });
      continue;
    }
    const check = roomsAvailability({
      accommodation,
      bookings: liveBookings,
      date: night.date,
      requested: night.rooms,
      excludeTripRef: tripRef,
    });
    if (!check.ok) {
      actions.push({
        kind: 'room',
        status: 'refused',
        resourceRef: accommodation.ref,
        label: accommodation.name,
        dateFrom: night.date,
        dateTo: night.date,
        reason: `only ${String(check.available)} room(s) left`,
      });
      escalations.push(`${accommodation.name} is short of rooms on ${night.date}.`);
      continue;
    }

    // One booking per contiguous stay: extend the previous row when the next night is the same
    // hotel, so a 2-night stay is one booking (as the seed data does).
    const previousIndex = actions.length - 1;
    const previous = actions[previousIndex];
    const row = await createHold(context, {
      tripRef,
      kind: 'room',
      resourceRef: accommodation.ref,
      dateFrom: night.date,
      dateTo: nextDay(night.date),
      qty: night.rooms,
      partnerCostCents: accommodation.price_per_night_usd * night.rooms,
      commissionCents: Math.round(
        (accommodation.price_per_night_usd * night.rooms * accommodation.commission_pct) / 100,
      ),
    });
    const continuesStay =
      previous !== undefined &&
      previous.kind === 'room' &&
      previous.status === 'held' &&
      previous.resourceRef === accommodation.ref &&
      previous.dateTo === night.date;
    if (continuesStay && previous !== undefined) {
      // The stay is one booking: extend its end date and do not add a second line.
      actions[previousIndex] = {
        ...previous,
        dateTo: nextDay(night.date),
      };
    } else {
      actions.push({
        kind: 'room',
        status: 'held',
        resourceRef: accommodation.ref,
        label: accommodation.name,
        dateFrom: row.date_from,
        dateTo: row.date_to,
        reason: null,
      });
    }
    log.push(
      `held ${String(night.rooms)} room(s) at ${accommodation.name} for the night of ${night.date}`,
    );
  }

  /* Permits -------------------------------------------------------------- */
  for (const permit of permitsOf(itinerary, catalogue.activities)) {
    const permitType = catalogue.permitTypes.find((row) => row.ref === permit.permitTypeRef);
    if (permitType === undefined) {
      escalations.push(`Unknown permit type ${permit.permitTypeRef}.`);
      continue;
    }
    const existing = liveBookings.find(
      (booking) =>
        booking.kind === 'permit' &&
        booking.trip_ref === tripRef &&
        booking.resource_ref === permitType.ref &&
        booking.date_from === permit.date &&
        booking.status !== 'released',
    );
    if (existing !== undefined) {
      actions.push({
        kind: 'permit',
        status: 'skipped',
        resourceRef: permitType.ref,
        label: permitType.name,
        dateFrom: permit.date,
        dateTo: permit.date,
        reason: 'already held',
      });
      continue;
    }
    const check = permitAvailability(
      catalogue.permitAvailability,
      permitType.ref,
      permit.date,
      permit.qty,
    );
    if (!check.ok) {
      actions.push({
        kind: 'permit',
        status: 'refused',
        resourceRef: permitType.ref,
        label: permitType.name,
        dateFrom: permit.date,
        dateTo: permit.date,
        reason:
          check.reason === 'no_inventory_row'
            ? 'no inventory published for that day'
            : `only ${String(check.available)} left`,
      });
      escalations.push(`${permitType.name} quota is short on ${permit.date}.`);
      continue;
    }
    const row = await createHold(context, {
      tripRef,
      kind: 'permit',
      resourceRef: permitType.ref,
      dateFrom: permit.date,
      dateTo: permit.date,
      qty: permit.qty,
      partnerCostCents: permitType.price_usd_foreign * permit.qty,
      commissionCents: 0,
    });
    liveBookings.push(row);
    actions.push({
      kind: 'permit',
      status: 'held',
      resourceRef: permitType.ref,
      label: permitType.name,
      dateFrom: permit.date,
      dateTo: permit.date,
      reason: null,
    });
    log.push(`held ${String(permit.qty)} ${permitType.name} permit(s) for ${permit.date}`);
  }

  /* Resources ------------------------------------------------------------ */
  const steps = tripStepsOf(
    (await readTable(context.replica, 'trip_steps', { filter: { trip_ref: tripRef } })).rows,
    tripRef,
  );
  const dates = itinerary.days.map((day) => day.date);
  const rangeFrom = dates[0] ?? kigaliDate(context.clock.nowIso());
  const rangeTo = dates[dates.length - 1] ?? rangeFrom;

  /* Vehicle and driver: idempotent, so a retried alarm never books twice -------------- */
  const vehicleOutcome = await ensureAssigned(context, {
    tripRef,
    kind: 'vehicle',
    dates,
    rangeFrom,
    rangeTo,
    liveBookings,
    pick: () =>
      findFreeVehicle({
        vehicles: catalogue.vehicles,
        bookings: liveBookings,
        steps: catalogue.steps,
        dates,
        pax: itinerary.pax,
        ownTripRef: tripRef,
      }),
    label: (row) => `${row.plate} ${row.model}`,
    existing: liveBookings.find(
      (booking) =>
        booking.kind === 'vehicle' && booking.trip_ref === tripRef && booking.status !== 'released',
    ),
  });
  liveBookings.push(...vehicleOutcome.added);
  actions.push(vehicleOutcome.action);
  log.push(...vehicleOutcome.log);
  if (vehicleOutcome.resourceRef !== null && vehicleOutcome.action.status === 'held') {
    for (const step of steps.filter((entry) => entry.kind === 'transfer')) {
      await context.writer.appendOrder({
        runId: context.runId,
        agent: 'booker',
        op: 'update',
        tableAlias: 'trip_steps',
        targetRef: step.ref,
        patch: { vehicle_ref: vehicleOutcome.resourceRef },
        reason: 'Vehicle assigned after the deposit was paid.',
        risk: classifyRisk({
          op: 'update',
          tableAlias: 'trip_steps',
          patch: { vehicle_ref: vehicleOutcome.resourceRef },
        }),
      });
    }
  } else if (vehicleOutcome.action.status === 'refused') {
    escalations.push('No free vehicle for the trip dates: the operator must assign one.');
  }

  const driverOutcome = await ensureAssigned(context, {
    tripRef,
    kind: 'driver',
    dates,
    rangeFrom,
    rangeTo,
    liveBookings,
    pick: () =>
      findFreeDriver({
        drivers: catalogue.drivers,
        bookings: liveBookings,
        steps: catalogue.steps,
        dates,
        ownTripRef: tripRef,
      }),
    label: (row) => row.name,
    existing: liveBookings.find(
      (booking) =>
        booking.kind === 'driver' && booking.trip_ref === tripRef && booking.status !== 'released',
    ),
  });
  liveBookings.push(...driverOutcome.added);
  actions.push(driverOutcome.action);
  log.push(...driverOutcome.log);
  if (driverOutcome.resourceRef !== null && driverOutcome.action.status === 'held') {
    for (const step of steps.filter((entry) => entry.kind !== 'night')) {
      await context.writer.appendOrder({
        runId: context.runId,
        agent: 'booker',
        op: 'update',
        tableAlias: 'trip_steps',
        targetRef: step.ref,
        patch: { driver_ref: driverOutcome.resourceRef },
        reason: 'Driver assigned after the deposit was paid.',
        risk: classifyRisk({
          op: 'update',
          tableAlias: 'trip_steps',
          patch: { driver_ref: driverOutcome.resourceRef },
        }),
      });
    }
  } else if (driverOutcome.action.status === 'refused') {
    escalations.push('No free driver for the trip dates: the operator must assign one.');
  }

  // Guides: one per activity that requires one, on the activity day.
  const needsGuide = steps.filter((step) => {
    if (step.kind !== 'activity' || step.activity_ref === null) return false;
    return (
      catalogue.activities.find((row) => row.ref === step.activity_ref)?.requires_guide === true
    );
  });
  if (needsGuide.length > 0) {
    const guide = liveBookings
      .filter((booking) => booking.kind === 'guide' && booking.trip_ref === tripRef)
      .map((booking) => booking.resource_ref)[0];
    const chosen =
      guide !== undefined
        ? (catalogue.guides.find((row) => row.ref === guide) ?? null)
        : (catalogue.guides.find((row) => row.status === 'available') ?? null);
    if (chosen === null) {
      escalations.push('No guide available for the activity days.');
    } else {
      const guideDates = [
        ...new Set(needsGuide.map((step) => kigaliDate(step.start_at ?? context.clock.nowIso()))),
      ].sort();
      for (const date of guideDates) {
        const already = liveBookings.some(
          (booking) =>
            booking.kind === 'guide' &&
            booking.trip_ref === tripRef &&
            booking.resource_ref === chosen.ref &&
            booking.date_from === date &&
            booking.status !== 'released',
        );
        if (already) continue;
        const row = await createHold(context, {
          tripRef,
          kind: 'guide',
          resourceRef: chosen.ref,
          dateFrom: date,
          dateTo: date,
          qty: 1,
          partnerCostCents: chosen.daily_rate_usd,
          commissionCents: 0,
        });
        liveBookings.push(row);
        actions.push({
          kind: 'guide',
          status: 'held',
          resourceRef: chosen.ref,
          label: chosen.name,
          dateFrom: date,
          dateTo: date,
          reason: null,
        });
        log.push(`held guide ${chosen.name} for ${date}`);
      }
    }
  }

  const heldCount = actions.filter((action) => action.status === 'held').length;
  const refusedCount = actions.filter((action) => action.status === 'refused').length;
  return { output: { actions, heldCount, refusedCount, escalations }, log };
}

async function createHold(
  context: AgentContext,
  input: {
    tripRef: string;
    kind: BookingRow['kind'];
    resourceRef: string;
    dateFrom: string;
    dateTo: string;
    qty: number;
    partnerCostCents: number;
    commissionCents: number;
  },
): Promise<BookingRow> {
  const now = context.clock.nowIso();
  const row: BookingRow = {
    ref: newBookingRef(),
    created_at: now,
    updated_at: now,
    source: 'agent',
    trip_ref: input.tripRef as BookingRow['trip_ref'],
    kind: input.kind,
    resource_ref: input.resourceRef,
    date_from: input.dateFrom,
    date_to: input.dateTo,
    qty: input.qty,
    status: 'held',
    partner_cost_usd: input.partnerCostCents as BookingRow['partner_cost_usd'],
    commission_usd: input.commissionCents as BookingRow['commission_usd'],
  };
  await context.writer.appendRecord('bookings', row as unknown as Record<string, unknown>);
  return row;
}

function nextDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** One resource hold, idempotent: an existing hold is reported, never duplicated. */
async function ensureAssigned<T extends { readonly ref: string }>(
  context: AgentContext,
  input: {
    readonly tripRef: string;
    readonly kind: 'vehicle' | 'driver';
    readonly dates: readonly string[];
    readonly rangeFrom: string;
    readonly rangeTo: string;
    readonly liveBookings: readonly BookingRow[];
    readonly pick: () => T | null;
    readonly label: (row: T) => string;
    readonly existing: BookingRow | undefined;
  },
): Promise<{
  action: BookingAction;
  added: BookingRow[];
  log: string[];
  resourceRef: string | null;
}> {
  if (input.existing !== undefined) {
    return {
      action: {
        kind: input.kind,
        status: 'skipped',
        resourceRef: input.existing.resource_ref,
        label: input.existing.resource_ref,
        dateFrom: input.existing.date_from,
        dateTo: input.existing.date_to,
        reason: 'already held',
      },
      added: [],
      log: [`${input.kind} already held for this trip: ${input.existing.resource_ref}`],
      resourceRef: input.existing.resource_ref,
    };
  }

  const picked = input.pick();
  if (picked === null) {
    return {
      action: {
        kind: input.kind,
        status: 'refused',
        resourceRef: '',
        label: `any ${input.kind}`,
        dateFrom: input.rangeFrom,
        dateTo: input.rangeTo,
        reason: `no free ${input.kind}`,
      },
      added: [],
      log: [`no free ${input.kind} for ${input.rangeFrom} → ${input.rangeTo}`],
      resourceRef: null,
    };
  }

  const label = input.label(picked);
  const row = await createHold(context, {
    tripRef: input.tripRef,
    kind: input.kind,
    resourceRef: picked.ref,
    dateFrom: input.rangeFrom,
    dateTo: input.rangeTo,
    qty: 1,
    partnerCostCents: 0,
    commissionCents: 0,
  });
  return {
    action: {
      kind: input.kind,
      status: 'held',
      resourceRef: picked.ref,
      label,
      dateFrom: input.rangeFrom,
      dateTo: input.rangeTo,
      reason: null,
    },
    added: [row],
    log: [`assigned ${input.kind} ${label} for ${input.rangeFrom} → ${input.rangeTo}`],
    resourceRef: picked.ref,
  };
}

/** The operator-facing summary of a booking run. */
export function describeBookings(output: BookerOutput): string {
  const lines: string[] = [];
  const held = output.actions.filter((action) => action.status === 'held');
  for (const action of held) {
    lines.push(
      `- ${action.kind}: ${action.label} (${action.dateFrom ?? ''}${action.dateTo !== null && action.dateTo !== action.dateFrom ? ` → ${action.dateTo}` : ''})`,
    );
  }
  for (const action of output.actions.filter((entry) => entry.status === 'refused')) {
    lines.push(`- refused ${action.kind} ${action.label}: ${action.reason ?? 'unavailable'}`);
  }
  if (output.escalations.length > 0) {
    lines.push('', 'Operator action needed:', ...output.escalations.map((item) => `- ${item}`));
  }
  if (lines.length === 0) return 'Nothing to book for this trip.';
  return [`Booked ${String(held.length)} item(s).`, ...lines].join('\n');
}

/* ------------------------------------------------------------------------- */
/* The agent                                                                 */
/* ------------------------------------------------------------------------- */

export interface BookerAgent extends BoundAgent<BookerOutput> {
  book(
    input: AgentRunInput,
    context: AgentContext,
  ): Promise<{ output: BookerOutput; log: string[] }>;
}

export function createBooker(options: { llm: LlmRunner }): BookerAgent {
  const definition: AgentDefinition<BookerOutput> = {
    name: 'booker',
    promptSource,
    tools: bookerTools,
    fallback: async (input, context) => {
      const booked = await bookDeterministically(input, context);
      return {
        output: booked.output,
        log: booked.log,
        text: describeBookings(booked.output),
      };
    },
  };

  const agent = createAgent({ definition, llm: options.llm });

  return {
    ...agent,
    book: bookDeterministically,
    async run(input, context) {
      const result = await agent.run(input, context);
      if (result.output !== null) return result;

      const booked = await bookDeterministically(input, context);
      return {
        ...result,
        text: describeBookings(booked.output),
        output: booked.output,
        usedFallback: true,
        fallbackTrigger: result.fallbackTrigger ?? 'invalid_final_output',
        toolCalls: [
          ...result.toolCalls,
          {
            run_id: context.runId,
            agent: 'booker',
            tool: 'deterministic_fallback',
            input: { reason: 'the model did not complete the booking sequence' },
            output: { steps: booked.log },
            status: 'ok',
            duration_ms: 0,
            ts: context.clock.nowIso(),
          },
        ],
      };
    },
  };
}

/** Kept exported for the orchestrator's summary: bookings still held for a trip. */
export async function heldBookingsOf(
  context: AgentContext,
  tripRef: string,
): Promise<BookingRow[]> {
  return liveBookingsOf(
    (await readTable(context.replica, 'bookings', { filter: { trip_ref: tripRef } })).rows,
    'room',
  ).filter((booking) => booking.trip_ref === tripRef);
}
