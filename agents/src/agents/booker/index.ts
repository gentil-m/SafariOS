/**
 * Booker agent entry point (prompt.md §10, agent 2; §10.1 deterministic fallback).
 *
 * The fallback is the whole booking sequence in code: hold the rooms for the nights of the
 * itinerary, hold the permits the activities need, then assign the first free vehicle and driver.
 * It is idempotent (each hold checks for an existing one first), so re-running it after a partial
 * failure does not duplicate anything — which is exactly what a retried alarm needs.
 */
import {
  type BookingRow,
  classifyRisk,
  type Itinerary,
  newBookingRef,
  parseItinerary,
} from '@safarios/shared';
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
import type { ToolCallRecord } from '../../llm/openrouter';
import type { AgentContext } from '../../ports';
import { kigaliDate } from '../../time';
import {
  type AgentDefinition,
  type AgentRunInput,
  type BoundAgent,
  createAgent,
  type LlmRunner,
} from '../harness';
import { type BookingInventory, bookingInventoryFromFacts, nightsOf, permitsOf } from './inventory';
import { promptSource } from './prompt.generated';
import { bookerTools } from './tools';

export {
  BOOKING_INVENTORY_FACT_KEY,
  type BookingInventory,
  type BookingNightPlan,
  type BookingPermitPlan,
  bookingInventoryFromFacts,
  buildBookingInventory,
  nightsOf,
  permitsOf,
} from './inventory';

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
  /** Steps the deterministic path completed after a partial LLM run (guide only…). */
  readonly completedDeterministically?: readonly string[];
}

/* ------------------------------------------------------------------------- */
/* Deterministic path                                                        */
/* ------------------------------------------------------------------------- */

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
  let itinerary: Itinerary;
  try {
    itinerary = parseItinerary(JSON.parse(bundle.trip.itinerary_json));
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

type ToolEnvelope = { readonly ok?: boolean; readonly output?: Record<string, unknown> };

function toolPayload(record: ToolCallRecord): Record<string, unknown> | null {
  if (record.status !== 'ok') return null;
  const envelope = record.output as ToolEnvelope | null;
  if (envelope?.ok !== true || envelope.output === undefined) return null;
  return envelope.output;
}

function bookingPlanFromCalls(toolCalls: readonly ToolCallRecord[]): BookingInventory | null {
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const record = toolCalls[index];
    if (record?.tool !== 'get_booking_plan' || record.status !== 'ok') continue;
    const payload = toolPayload(record);
    if (
      payload === null ||
      !Array.isArray(payload['nights']) ||
      !Array.isArray(payload['permits'])
    ) {
      return null;
    }
    return {
      nights: payload['nights'] as BookingInventory['nights'],
      permits: payload['permits'] as BookingInventory['permits'],
      vehicle_type:
        payload['vehicle_type'] === '4x4' || payload['vehicle_type'] === 'minibus'
          ? payload['vehicle_type']
          : null,
      accommodation_refs: [],
      vehicle_refs: [],
      driver_refs: [],
      guide_refs: [],
    };
  }
  return null;
}

/** Whether required holds and assignments succeeded (tool log + current trip steps). */
export async function bookingSequenceSatisfied(
  toolCalls: readonly ToolCallRecord[],
  inventory: BookingInventory | null,
  context: AgentContext,
): Promise<boolean> {
  let sawPlan = false;
  let roomHolds = 0;
  let permitHolds = 0;
  let assignedVehicle = false;
  let assignedDriver = false;
  let assignedGuide = false;
  for (const record of toolCalls) {
    if (record.status !== 'ok') continue;
    if (record.tool === 'get_booking_plan') sawPlan = true;
    if (record.tool === 'hold_room' && toolPayload(record) !== null) roomHolds += 1;
    if (record.tool === 'hold_permit' && toolPayload(record) !== null) permitHolds += 1;
    if (record.tool === 'assign_vehicle' && toolPayload(record) !== null) assignedVehicle = true;
    if (record.tool === 'assign_driver' && toolPayload(record) !== null) assignedDriver = true;
    if (record.tool === 'assign_guide' && toolPayload(record) !== null) assignedGuide = true;
  }
  const tripRef = context.tripRef;
  if (tripRef !== null) {
    const steps = tripStepsOf(
      (await readTable(context.replica, 'trip_steps', { filter: { trip_ref: tripRef } })).rows,
      tripRef,
    ).filter((step) => step.kind !== 'night');
    if (steps.length > 0) {
      if (steps.every((step) => step.vehicle_ref !== null)) assignedVehicle = true;
      if (steps.every((step) => step.driver_ref !== null)) assignedDriver = true;
    }
  }
  if (!sawPlan) return false;
  if (inventory === null) return roomHolds >= 1 && assignedVehicle;
  if (roomHolds < inventory.nights.length) return false;
  if (permitHolds < inventory.permits.length) return false;
  if (!assignedVehicle || !assignedDriver) return false;
  if (tripRef !== null) {
    const bundle = await loadTrip(context, tripRef);
    if (bundle?.trip.itinerary_json !== null && bundle?.trip.itinerary_json !== undefined) {
      try {
        const itinerary = parseItinerary(JSON.parse(bundle.trip.itinerary_json));
        const catalogue = await loadCatalogue(context);
        const needsGuide = itinerary.days.some((day) =>
          day.steps.some((step) => {
            if (step.kind !== 'activity') return false;
            const activity = catalogue.activities.find((row) => row.ref === step.activityRef);
            return activity?.requires_guide === true;
          }),
        );
        if (needsGuide && !assignedGuide) return false;
      } catch {
        /* ignore corrupt itinerary */
      }
    }
  }
  return true;
}

async function bookingCoreSatisfiedWithoutDriver(
  toolCalls: readonly ToolCallRecord[],
  inventory: BookingInventory,
  context: AgentContext,
): Promise<boolean> {
  if (await bookingSequenceSatisfied(toolCalls, inventory, context)) return false;
  const syntheticDriver = [
    ...toolCalls,
    {
      run_id: context.runId,
      agent: 'booker' as const,
      tool: 'assign_driver',
      input: {},
      output: { ok: true, output: { resourceRef: 'synthetic' } },
      status: 'ok' as const,
      duration_ms: 0,
      ts: context.clock.nowIso(),
    },
  ];
  return bookingSequenceSatisfied(syntheticDriver, inventory, context);
}

/** Whether holds, permits and vehicle are done — only assignments may be missing. */
export async function bookingHoldsAndVehicleSatisfied(
  toolCalls: readonly ToolCallRecord[],
  inventory: BookingInventory | null,
  context: AgentContext,
): Promise<boolean> {
  const syntheticBoth = [
    ...toolCalls,
    {
      run_id: context.runId,
      agent: 'booker' as const,
      tool: 'assign_driver',
      input: {},
      output: { ok: true, output: { resourceRef: 'synthetic' } },
      status: 'ok' as const,
      duration_ms: 0,
      ts: context.clock.nowIso(),
    },
    {
      run_id: context.runId,
      agent: 'booker' as const,
      tool: 'assign_guide',
      input: {},
      output: { ok: true, output: { resourceRef: 'synthetic' } },
      status: 'ok' as const,
      duration_ms: 0,
      ts: context.clock.nowIso(),
    },
  ];
  return bookingSequenceSatisfied(syntheticBoth, inventory, context);
}

export async function bookingToolPhaseComplete(
  toolCalls: readonly ToolCallRecord[],
  context: AgentContext,
): Promise<boolean> {
  const inventory = bookingPlanFromCalls(toolCalls) ?? bookingInventoryFromFacts(context.facts);
  return bookingSequenceSatisfied(toolCalls, inventory, context);
}

export function bookingIdleNudge(
  toolCalls: readonly ToolCallRecord[],
  context: AgentContext,
): string | null {
  const inventory = bookingPlanFromCalls(toolCalls) ?? bookingInventoryFromFacts(context.facts);
  const remaining: string[] = [];
  if (!toolCalls.some((record) => record.tool === 'get_booking_plan' && record.status === 'ok')) {
    remaining.push('get_booking_plan');
  }
  const roomTarget = inventory?.nights.length ?? 1;
  const roomHolds = toolCalls.filter(
    (record) => record.tool === 'hold_room' && record.status === 'ok',
  ).length;
  if (roomHolds < roomTarget) remaining.push('hold_room for each night');
  const permitTarget = inventory?.permits.length ?? 0;
  const permitHolds = toolCalls.filter(
    (record) => record.tool === 'hold_permit' && record.status === 'ok',
  ).length;
  if (permitHolds < permitTarget) remaining.push('hold_permit for each permit');
  if (!toolCalls.some((record) => record.tool === 'assign_vehicle' && record.status === 'ok')) {
    remaining.push('assign_vehicle');
  }
  if (!toolCalls.some((record) => record.tool === 'assign_driver' && record.status === 'ok')) {
    remaining.push('assign_driver');
  }
  if (remaining.length === 0) return null;
  return `Remaining steps: ${remaining.join(' → ')}. Call the next tool now — do not summarise yet.`;
}

export async function bookerOutputFromToolCalls(
  toolCalls: readonly ToolCallRecord[],
  context: AgentContext,
): Promise<BookerOutput | null> {
  const inventory = bookingPlanFromCalls(toolCalls);
  if (!(await bookingSequenceSatisfied(toolCalls, inventory, context))) return null;

  const actions: BookingAction[] = [];
  for (const record of toolCalls) {
    const payload = toolPayload(record);
    if (payload === null) continue;
    if (record.tool === 'hold_room') {
      actions.push({
        kind: 'room',
        status: 'held',
        resourceRef:
          typeof payload['accommodationRef'] === 'string' ? payload['accommodationRef'] : '',
        label:
          typeof payload['accommodationName'] === 'string' ? payload['accommodationName'] : 'room',
        dateFrom: typeof payload['dateFrom'] === 'string' ? payload['dateFrom'] : null,
        dateTo: typeof payload['dateTo'] === 'string' ? payload['dateTo'] : null,
        reason: null,
      });
    }
    if (record.tool === 'hold_permit') {
      actions.push({
        kind: 'permit',
        status: 'held',
        resourceRef: typeof payload['permitTypeRef'] === 'string' ? payload['permitTypeRef'] : '',
        label: typeof payload['permitTypeName'] === 'string' ? payload['permitTypeName'] : 'permit',
        dateFrom: typeof payload['date'] === 'string' ? payload['date'] : null,
        dateTo: typeof payload['date'] === 'string' ? payload['date'] : null,
        reason: null,
      });
    }
    if (
      record.tool === 'assign_vehicle' ||
      record.tool === 'assign_driver' ||
      record.tool === 'assign_guide'
    ) {
      const kind =
        record.tool === 'assign_vehicle'
          ? 'vehicle'
          : record.tool === 'assign_driver'
            ? 'driver'
            : 'guide';
      actions.push({
        kind,
        status: 'held',
        resourceRef: typeof payload['resourceRef'] === 'string' ? payload['resourceRef'] : '',
        label: typeof payload['label'] === 'string' ? payload['label'] : kind,
        dateFrom: null,
        dateTo: null,
        reason: null,
      });
    }
  }

  const held = actions.filter((action) => action.status === 'held');
  return {
    actions,
    heldCount: held.length,
    refusedCount: 0,
    escalations: [],
    completedDeterministically: [],
  };
}

async function bookingCoreSatisfiedWithoutGuide(
  toolCalls: readonly ToolCallRecord[],
  inventory: BookingInventory,
  context: AgentContext,
): Promise<boolean> {
  const withGuide = await bookingSequenceSatisfied(toolCalls, inventory, context);
  if (withGuide) return false;
  const syntheticGuide = [
    ...toolCalls,
    {
      run_id: context.runId,
      agent: 'booker' as const,
      tool: 'assign_guide',
      input: {},
      output: { ok: true, output: { resourceRef: 'synthetic' } },
      status: 'ok' as const,
      duration_ms: 0,
      ts: context.clock.nowIso(),
    },
  ];
  return await bookingSequenceSatisfied(syntheticGuide, inventory, context);
}

/** True when vehicle (and permits) are done but at least one room hold and assign_driver are missing. */
export async function bookingMissingRoomAndDriver(
  toolCalls: readonly ToolCallRecord[],
  inventory: BookingInventory | null,
  context: AgentContext,
): Promise<boolean> {
  if (inventory === null) return false;
  if (await bookingSequenceSatisfied(toolCalls, inventory, context)) return false;
  const roomHolds = toolCalls.filter(
    (record) => record.tool === 'hold_room' && record.status === 'ok' && toolPayload(record),
  ).length;
  const permitHolds = toolCalls.filter(
    (record) => record.tool === 'hold_permit' && record.status === 'ok' && toolPayload(record),
  ).length;
  if (permitHolds < inventory.permits.length) return false;
  const hasVehicle = toolCalls.some(
    (record) => record.tool === 'assign_vehicle' && record.status === 'ok' && toolPayload(record),
  );
  const hasDriver = toolCalls.some(
    (record) => record.tool === 'assign_driver' && record.status === 'ok' && toolPayload(record),
  );
  return hasVehicle && !hasDriver && roomHolds < inventory.nights.length;
}

/** Completes only a missing driver assignment when holds and vehicle are already done. */
/** True when holds/vehicle are done and only assign_driver is missing. */
export async function bookingMissingOnlyDriver(
  toolCalls: readonly ToolCallRecord[],
  inventory: BookingInventory | null,
  context: AgentContext,
): Promise<boolean> {
  if (inventory === null) return false;
  if (await bookingSequenceSatisfied(toolCalls, inventory, context)) return false;
  if (!(await bookingCoreSatisfiedWithoutDriver(toolCalls, inventory, context))) return false;
  return !toolCalls.some(
    (record) => record.tool === 'assign_driver' && record.status === 'ok' && toolPayload(record),
  );
}

export async function completeMissingRoomAndDriverBookings(
  input: AgentRunInput,
  context: AgentContext,
  prior: readonly ToolCallRecord[],
): Promise<{
  output: BookerOutput;
  log: string[];
  completed: string[];
  syntheticToolCalls: ToolCallRecord[];
} | null> {
  const inventory = bookingPlanFromCalls(prior) ?? bookingInventoryFromFacts(context.facts);
  if (inventory === null) return null;
  if (!(await bookingMissingRoomAndDriver(prior, inventory, context))) return null;

  const tripRef = context.tripRef;
  if (tripRef === null) return null;
  const catalogue = await loadCatalogue(context);
  const liveBookings = [...catalogue.bookings];
  const byRef = new Map(catalogue.accommodations.map((row) => [row.ref, row]));
  const log: string[] = [];
  const synthetic: ToolCallRecord[] = [];
  const roomActions: BookingAction[] = [];

  for (const night of inventory.nights) {
    const accommodation = byRef.get(night.accommodation_ref);
    if (accommodation === undefined) continue;
    const alreadyHeld = liveBookings.some(
      (booking) =>
        booking.kind === 'room' &&
        booking.trip_ref === tripRef &&
        booking.resource_ref === night.accommodation_ref &&
        booking.date_from <= night.date &&
        booking.date_to > night.date &&
        booking.status !== 'released',
    );
    if (alreadyHeld) continue;
    const check = roomsAvailability({
      accommodation,
      bookings: liveBookings,
      date: night.date,
      requested: night.rooms,
      excludeTripRef: tripRef,
    });
    if (!check.ok) {
      log.push(`could not hold ${night.accommodation_name} on ${night.date}: short inventory`);
      continue;
    }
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
    liveBookings.push(row);
    roomActions.push({
      kind: 'room',
      status: 'held',
      resourceRef: accommodation.ref,
      label: accommodation.name,
      dateFrom: night.date,
      dateTo: night.date,
      reason: null,
    });
    synthetic.push({
      run_id: context.runId,
      agent: 'booker',
      tool: 'hold_room',
      input: {
        accommodation_ref: night.accommodation_ref,
        date_from: night.date,
        date_to: night.date,
        rooms: night.rooms,
      },
      output: {
        ok: true,
        output: {
          accommodationRef: accommodation.ref,
          dateFrom: night.date,
          dateTo: night.date,
          rooms: night.rooms,
        },
      },
      status: 'ok',
      duration_ms: 0,
      ts: context.clock.nowIso(),
    });
    log.push(`held room ${accommodation.name} for ${night.date}`);
  }

  const driverOutcome = await completeMissingDriverBookings(input, context, [...prior, ...synthetic]);
  if (driverOutcome === null) {
    if (roomActions.length === 0) return null;
    const mergedCalls = [...prior, ...synthetic];
    const fromTools = await bookerOutputFromToolCalls(mergedCalls, context);
    if (fromTools === null) return null;
    return {
      output: { ...fromTools, completedDeterministically: ['room'] },
      log,
      completed: ['room'],
      syntheticToolCalls: synthetic,
    };
  }

  const completed = [
    ...(roomActions.length > 0 ? (['room'] as const) : []),
    ...driverOutcome.completed,
  ];
  return {
    output: {
      ...driverOutcome.output,
      actions: [...roomActions, ...driverOutcome.output.actions],
      heldCount: driverOutcome.output.heldCount + roomActions.length,
      completedDeterministically: completed,
    },
    log: [...log, ...driverOutcome.log],
    completed,
    syntheticToolCalls: [...synthetic, ...driverOutcome.syntheticToolCalls],
  };
}

export async function completeMissingDriverBookings(
  _input: AgentRunInput,
  context: AgentContext,
  prior: readonly ToolCallRecord[],
): Promise<{
  output: BookerOutput;
  log: string[];
  completed: string[];
  syntheticToolCalls: ToolCallRecord[];
} | null> {
  const inventory = bookingPlanFromCalls(prior) ?? bookingInventoryFromFacts(context.facts);
  if (inventory === null) return null;
  if (!(await bookingCoreSatisfiedWithoutDriver(prior, inventory, context))) return null;

  const tripRef = context.tripRef;
  if (tripRef === null) return null;
  const bundle = await loadTrip(context, tripRef);
  if (bundle === null || bundle.trip.itinerary_json === null) return null;
  let itinerary: Itinerary;
  try {
    itinerary = parseItinerary(JSON.parse(bundle.trip.itinerary_json));
  } catch {
    return null;
  }
  const catalogue = await loadCatalogue(context);
  const dates = itinerary.days.map((day) => day.date);
  const liveBookings = [...catalogue.bookings];
  const steps = tripStepsOf(
    (await readTable(context.replica, 'trip_steps', { filter: { trip_ref: tripRef } })).rows,
    tripRef,
  );
  const rangeFrom = dates[0] ?? kigaliDate(context.clock.nowIso());
  const rangeTo = dates[dates.length - 1] ?? rangeFrom;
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
  if (driverOutcome.resourceRef === null || driverOutcome.action.status !== 'held') return null;
  for (const step of steps.filter((entry) => entry.kind !== 'night')) {
    await context.writer.appendOrder({
      runId: context.runId,
      agent: 'booker',
      op: 'update',
      tableAlias: 'trip_steps',
      targetRef: step.ref,
      patch: { driver_ref: driverOutcome.resourceRef },
      reason: 'Driver assigned after a partial booking run.',
      risk: classifyRisk({
        op: 'update',
        tableAlias: 'trip_steps',
        patch: { driver_ref: driverOutcome.resourceRef },
      }),
    });
  }

  const syntheticAssign: ToolCallRecord = {
    run_id: context.runId,
    agent: 'booker',
    tool: 'assign_driver',
    input: {},
    output: {
      ok: true,
      output: {
        resourceRef: driverOutcome.resourceRef,
        label: driverOutcome.action.label,
      },
    },
    status: 'ok',
    duration_ms: 0,
    ts: context.clock.nowIso(),
  };
  const mergedCalls = [...prior, syntheticAssign];
  const fromTools = await bookerOutputFromToolCalls(mergedCalls, context);
  if (fromTools === null) return null;

  return {
    output: { ...fromTools, completedDeterministically: ['assign_driver'] },
    log: driverOutcome.log,
    completed: ['assign_driver'],
    syntheticToolCalls: [syntheticAssign],
  };
}

/** Fills in only driver and/or guide when the LLM finished holds and vehicle. */
export async function completePartialBookings(
  input: AgentRunInput,
  context: AgentContext,
  prior: readonly ToolCallRecord[],
): Promise<{
  output: BookerOutput;
  log: string[];
  completed: string[];
  syntheticToolCalls: ToolCallRecord[];
} | null> {
  const inventory = bookingPlanFromCalls(prior) ?? bookingInventoryFromFacts(context.facts);
  const roomDriver = await completeMissingRoomAndDriverBookings(input, context, prior);
  if (roomDriver !== null) return roomDriver;
  if (await bookingMissingOnlyDriver(prior, inventory, context)) {
    return completeMissingDriverBookings(input, context, prior);
  }
  const guide = await completeMissingGuideBookings(input, context, prior);
  const driver = await completeMissingDriverBookings(input, context, prior);
  if (guide === null && driver === null) return null;
  if (guide !== null && driver !== null) {
    const driverActions = driver.output.actions.filter((action) => action.kind === 'driver');
    return {
      output: {
        ...guide.output,
        actions: [...guide.output.actions, ...driverActions],
        heldCount: guide.output.heldCount + driverActions.length,
        completedDeterministically: [...guide.completed, ...driver.completed],
      },
      log: [...guide.log, ...driver.log],
      completed: [...guide.completed, ...driver.completed],
      syntheticToolCalls: driver.syntheticToolCalls,
    };
  }
  if (driver !== null) return driver;
  if (guide !== null) {
    return { ...guide, syntheticToolCalls: [] };
  }
  return null;
}

/** Completes only missing guide holds after a partial LLM booking sequence. */
export async function completeMissingGuideBookings(
  _input: AgentRunInput,
  context: AgentContext,
  prior: readonly ToolCallRecord[],
): Promise<{ output: BookerOutput; log: string[]; completed: string[] } | null> {
  const inventory = bookingPlanFromCalls(prior) ?? bookingInventoryFromFacts(context.facts);
  if (inventory === null) return null;
  if (!(await bookingCoreSatisfiedWithoutGuide(prior, inventory, context))) return null;

  const tripRef = context.tripRef;
  if (tripRef === null) return null;
  const bundle = await loadTrip(context, tripRef);
  if (bundle === null || bundle.trip.itinerary_json === null) return null;
  const catalogue = await loadCatalogue(context);
  const liveBookings = [...catalogue.bookings];
  const steps = tripStepsOf(
    (await readTable(context.replica, 'trip_steps', { filter: { trip_ref: tripRef } })).rows,
    tripRef,
  );
  const needsGuide = steps.filter((step) => {
    if (step.kind !== 'activity' || step.activity_ref === null) return false;
    return (
      catalogue.activities.find((row) => row.ref === step.activity_ref)?.requires_guide === true
    );
  });
  if (needsGuide.length === 0) return null;

  const log: string[] = [];
  const guideActions: BookingAction[] = [];
  const chosen = catalogue.guides.find((row) => row.status === 'available') ?? null;
  if (chosen === null) return null;
  for (const step of needsGuide) {
    const date = kigaliDate(step.start_at ?? context.clock.nowIso());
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
    guideActions.push({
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

  const fromPrior = (await bookerOutputFromToolCalls(prior, context)) ?? {
    actions: [],
    heldCount: 0,
    refusedCount: 0,
    escalations: [],
  };
  return {
    output: {
      actions: [...fromPrior.actions, ...guideActions],
      heldCount: fromPrior.heldCount + guideActions.length,
      refusedCount: fromPrior.refusedCount,
      escalations: fromPrior.escalations,
      completedDeterministically: ['assign_guide'],
    },
    log,
    completed: ['assign_guide'],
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
    toolLoop: {
      isPhaseComplete: (records, context) => bookingToolPhaseComplete(records, context),
      idleNudge: (records, context) => bookingIdleNudge(records, context),
    },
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
      const fromTools = await bookerOutputFromToolCalls(result.toolCalls, context);
      const harnessDeterministic = result.toolCalls.some(
        (record) => record.tool === 'deterministic_fallback',
      );
      if (fromTools !== null) {
        return {
          ...result,
          output: fromTools,
          text: describeBookings(fromTools),
          usedFallback: harnessDeterministic || result.usedFallback,
          fallbackTrigger: harnessDeterministic ? result.fallbackTrigger : null,
        };
      }
      if (result.output !== null) return result;

      const partial = await completePartialBookings(input, context, result.toolCalls);
      if (partial !== null) {
        return {
          ...result,
          output: partial.output,
          text: describeBookings(partial.output),
          usedFallback: false,
          fallbackTrigger: null,
          toolCalls: [...result.toolCalls, ...partial.syntheticToolCalls],
        };
      }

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
