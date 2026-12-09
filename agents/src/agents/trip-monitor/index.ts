/**
 * Trip Monitor agent entry point (prompt.md §10, agent 4; §10.1 fallback; §14 the incident tests).
 *
 * `reorganiseDeterministically` is the code behind the demo's plot twists. It runs on the happy
 * path too (the LLM is asked first, but the incident must be handled even if the model is down),
 * and it is what the incident scenario tests assert on:
 *
 * | incident           | what it does                                                        |
 * |--------------------|---------------------------------------------------------------------|
 * | `flight_delay`     | shift the arrival transfer, re-check the driver at the new time,     |
 * |                    | reassign the free one, notify the hotel and the tourist, close it    |
 * | `vehicle_breakdown`| mark the vehicle broken, reassign a free vehicle and driver, notify, |
 * |                    | close it                                                            |
 * | `park_closed`      | replace the activity with one in the same area, notify; escalate     |
 * |                    | only when no alternative exists, because a price change is Finance's |
 *
 * Everything it changes is an **order** or a **new row**; nothing is updated in place (R4).
 */
import type { IncidentRow, TripStepRow } from '@safarios/shared';
import { classifyRisk, formatUsd, makeEvent, newRawRef } from '@safarios/shared';
import { readOne, readTable } from '../../data/rows';
import { pickupStartFromArrival } from '../../domain/airport-pickup';
import {
  activityOfStep,
  busyWindowsFor,
  findFreeDriver,
  findFreeVehicle,
  isResourceFree,
  tripStepsOf,
} from '../../domain/availability';
import { loadCatalogue, loadTrip } from '../../domain/catalogue';
import type { AgentContext } from '../../ports';
import { addMinutes, epochMs, kigaliDate } from '../../time';
import {
  type AgentDefinition,
  type AgentRunInput,
  type BoundAgent,
  createAgent,
  type LlmRunner,
} from '../harness';
import { promptSource } from './prompt.generated';
import { autoResolveIncident, tripMonitorTools } from './tools';

/** One decision the monitor took, in order — what the operator reads. */
export interface MonitorDecision {
  readonly action: string;
  readonly detail: string;
  readonly orderRefs: readonly string[];
}

export interface MonitorOutput {
  readonly incidentRef: string | null;
  readonly incidentType: 'flight_delay' | 'vehicle_breakdown' | 'park_closed' | null;
  readonly status: 'resolved' | 'needs_operator' | 'no_incident';
  readonly summary: string;
  readonly decisions: readonly MonitorDecision[];
  readonly reassignedDriverRef: string | null;
  readonly reassignedVehicleRef: string | null;
  readonly alternativeActivityRef: string | null;
  readonly shiftedStepRef: string | null;
  readonly newStartAt: string | null;
  /** True when a human must decide (a price change, or nothing fits). */
  readonly needsOperator: boolean;
}

/* ------------------------------------------------------------------------- */
/* Incident payload                                                          */
/* ------------------------------------------------------------------------- */

interface IncidentPayload {
  readonly hours?: number;
  readonly flight_number?: string;
  readonly original_arrival_at?: string;
  readonly new_arrival_at?: string;
  readonly newArrivalAt?: string;
  readonly vehicle_ref?: string;
  readonly spare_vehicle_ref?: string;
  readonly free_driver_ref?: string;
  readonly park_ref?: string;
  readonly date?: string;
  readonly reason?: string;
  readonly closed_activity_ref?: string;
}

function payloadOf(incident: IncidentRow): IncidentPayload {
  try {
    const parsed: unknown = JSON.parse(incident.payload_json);
    return typeof parsed === 'object' && parsed !== null ? (parsed as IncidentPayload) : {};
  } catch {
    return {};
  }
}

/* ------------------------------------------------------------------------- */
/* Deterministic reorganisation                                              */
/* ------------------------------------------------------------------------- */

/** Finds the incident this run is about: the fact, else the newest open one on the trip. */
async function findIncident(
  context: AgentContext,
): Promise<{ incident: IncidentRow; steps: TripStepRow[] } | null> {
  const tripRef = context.tripRef;
  if (tripRef === null) return null;
  const factRef = context.facts?.['incident_ref'];
  if (typeof factRef === 'string') {
    const incident = await readOne(context.replica, 'incidents', factRef);
    if (incident !== null) return { incident, steps: await stepsOf(context, tripRef) };
  }
  const open = (
    await readTable(context.replica, 'incidents', { filter: { trip_ref: tripRef } })
  ).rows
    .filter((incident) => incident.status === 'open' || incident.status === 'needs_operator')
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
  const first = open[0];
  if (first === undefined) return null;
  return { incident: first, steps: await stepsOf(context, tripRef) };
}

async function stepsOf(context: AgentContext, tripRef: string): Promise<TripStepRow[]> {
  return tripStepsOf(
    (await readTable(context.replica, 'trip_steps', { filter: { trip_ref: tripRef } })).rows,
    tripRef,
  );
}

/** The arrival transfer: day 1, `kind: transfer`, the earliest one. */
function arrivalTransfer(steps: readonly TripStepRow[]): TripStepRow | null {
  return steps.find((step) => step.kind === 'transfer' && step.day === 1) ?? null;
}

/**
 * Reorganises the trip for the incident, without an LLM. Never throws for a business reason: an
 * unsolvable incident ends as `needs_operator` with the reason.
 */
export async function reorganiseDeterministically(
  _input: AgentRunInput,
  context: AgentContext,
): Promise<{ output: MonitorOutput; log: string[] }> {
  const found = await findIncident(context);
  if (found === null) {
    return {
      output: emptyOutput('no_incident', 'No open incident on this trip.'),
      log: ['no open incident: nothing to reorganise'],
    };
  }
  const { incident, steps } = found;
  const payload = payloadOf(incident);

  switch (incident.type) {
    case 'flight_delay':
      return handleFlightDelay(context, incident, payload, steps);
    case 'vehicle_breakdown':
      return handleBreakdown(context, incident, payload, steps);
    case 'park_closed':
      return handleParkClosed(context, incident, payload, steps);
  }
}

/* ------------------------------------------------------------------------- */
/* Flight delay                                                              */
/* ------------------------------------------------------------------------- */

async function handleFlightDelay(
  context: AgentContext,
  incident: IncidentRow,
  payload: IncidentPayload,
  steps: readonly TripStepRow[],
): Promise<{ output: MonitorOutput; log: string[] }> {
  const decisions: MonitorDecision[] = [];
  const log: string[] = [];
  const transfer = arrivalTransfer(steps);
  if (transfer === null) {
    return {
      output: {
        ...emptyOutput('needs_operator', 'There is no arrival transfer to move.'),
        incidentRef: incident.ref,
        incidentType: 'flight_delay',
        needsOperator: true,
      },
      log: ['no arrival transfer on the trip: escalate'],
    };
  }

  const hours = typeof payload.hours === 'number' && payload.hours > 0 ? payload.hours : 2;
  const baseStart = transfer.start_at ?? payload.original_arrival_at ?? context.clock.nowIso();
  const delayedArrival =
    typeof payload.new_arrival_at === 'string'
      ? payload.new_arrival_at
      : typeof payload.newArrivalAt === 'string'
        ? payload.newArrivalAt
        : null;
  const newStart =
    delayedArrival !== null
      ? pickupStartFromArrival(delayedArrival)
      : addMinutes(baseStart, hours * 60);
  const duration =
    transfer.end_at === null
      ? 25
      : Math.round((epochMs(transfer.end_at) - epochMs(baseStart)) / 60_000);
  const newEnd = addMinutes(newStart, duration);

  const shiftOrder = await context.writer.appendOrder({
    runId: context.runId,
    agent: 'trip_monitor',
    op: 'update',
    tableAlias: 'trip_steps',
    targetRef: transfer.ref,
    patch: { start_at: newStart, end_at: newEnd },
    reason:
      `Flight ${payload.flight_number ?? ''} is ${String(hours)} h late; airport pickup moved.`.trim(),
    risk: classifyRisk({ op: 'update', tableAlias: 'trip_steps', patch: { start_at: newStart } }),
  });
  decisions.push({
    action: 'shift_transfer',
    detail: `Airport pickup moved from ${baseStart} to ${newStart} (+${String(hours)} h).`,
    orderRefs: [shiftOrder.ref],
  });
  log.push(`shifted transfer ${transfer.ref} to ${newStart}`);

  /* Is the assigned driver still free at the new time? ------------------- */
  const catalogue = await loadCatalogue(context);
  const tripRef = incident.trip_ref;
  const newDates = [kigaliDate(newStart), kigaliDate(newEnd)];
  const currentDriver = transfer.driver_ref;
  // The precise new window, not just the day: a driver booked 13:00–19:00 for a walk-in job is
  // still busy at a 15:20 pickup even though the rest of the day is free.
  const driverStillFree =
    currentDriver !== null &&
    isResourceFree({
      windows: busyWindowsFor({
        bookings: catalogue.bookings,
        steps: catalogue.steps,
        kind: 'driver',
        resourceRef: currentDriver,
        ownTripRef: tripRef,
      }),
      dates: newDates,
      window: { from: newStart, to: newEnd },
    });

  let reassignedDriverRef: string | null = null;
  if (!driverStillFree) {
    // Find a driver free for the *new* window. The originally assigned driver is busy now.
    const free = findFreeDriver({
      drivers: catalogue.drivers,
      bookings: catalogue.bookings,
      steps: catalogue.steps,
      dates: newDates,
      excludeRefs: currentDriver === null ? [] : [currentDriver],
      ownTripRef: tripRef,
      // The precise new window: a driver free in the morning but booked 13:00–19:00 is busy.
      window: { from: newStart, to: newEnd },
    });
    if (free === null) {
      const reason = `No driver is free at the new arrival time (${newStart}); the operator must assign one.`;
      await escalateIncident(context, incident, reason, decisions);
      return {
        output: {
          incidentRef: incident.ref,
          incidentType: 'flight_delay',
          status: 'needs_operator',
          summary: reason,
          decisions,
          reassignedDriverRef: null,
          reassignedVehicleRef: null,
          alternativeActivityRef: null,
          shiftedStepRef: transfer.ref,
          newStartAt: newStart,
          needsOperator: true,
        },
        log: [...log, 'no free driver at the new time: escalated'],
      };
    }
    const reassign = await context.writer.appendOrder({
      runId: context.runId,
      agent: 'trip_monitor',
      op: 'update',
      tableAlias: 'trip_steps',
      targetRef: transfer.ref,
      patch: { driver_ref: free.ref },
      reason: `The assigned driver is no longer free after the delay; ${free.name} takes the pickup.`,
      risk: classifyRisk({
        op: 'update',
        tableAlias: 'trip_steps',
        patch: { driver_ref: free.ref },
      }),
    });
    reassignedDriverRef = free.ref;
    decisions.push({
      action: 'reassign_driver',
      detail: `Pickup reassigned to ${free.name}, free at ${newStart}.`,
      orderRefs: [reassign.ref],
    });
    log.push(`reassigned the pickup to driver ${free.name}`);
  } else {
    decisions.push({
      action: 'keep_driver',
      detail: 'The assigned driver is still free at the new time; nothing to reassign.',
      orderRefs: [],
    });
    log.push('the assigned driver is still free: no reassignment');
  }

  /* Notify the hotel of the late arrival -------------------------------- */
  const nightStep = steps.find((step) => step.kind === 'night' && step.accommodation_ref !== null);
  if (nightStep?.accommodation_ref != null) {
    const accommodation = await readOne(
      context.replica,
      'accommodations',
      nightStep.accommodation_ref,
    );
    if (accommodation !== null) {
      await emitNotification(context, {
        audience: 'operator',
        level: 'info',
        title: `Message to ${accommodation.name}`,
        body: `Late arrival: the party now reaches you around ${newEnd.slice(11, 16)} UTC (${String(hours)} h delay). Please hold the room.`,
      });
      decisions.push({
        action: 'notify_hotel',
        detail: `${accommodation.name} told about the late arrival (simulated message).`,
        orderRefs: [],
      });
      log.push(`notified ${accommodation.name} of the late arrival`);
    }
  }

  /* Notify the tourist -------------------------------------------------- */
  await emitNotification(context, {
    audience: 'tourist',
    level: 'warning',
    title: 'Your flight is delayed',
    body: `We have moved your airport pickup to the new arrival time and briefed your hotel. Your driver will be waiting in the arrivals hall.`,
  });
  decisions.push({
    action: 'notify_tourist',
    detail: 'The tourist was told about the new pickup time.',
    orderRefs: [],
  });
  log.push('notified the tourist');

  const summary = [
    `Flight ${payload.flight_number ?? ''} arrived ${String(hours)} h late.`.replace('  ', ' '),
    `The airport pickup moved to ${newStart}.`,
    reassignedDriverRef === null
      ? 'The assigned driver was still free.'
      : `The assigned driver was busy at the new time, so ${driverName(catalogue, reassignedDriverRef)} took the pickup.`,
    'The hotel was told about the late arrival and the tourist was notified.',
  ].join(' ');

  await resolveIncident(context, incident, summary, decisions, 'resolved');
  return {
    output: {
      incidentRef: incident.ref,
      incidentType: 'flight_delay',
      status: 'resolved',
      summary,
      decisions,
      reassignedDriverRef,
      reassignedVehicleRef: null,
      alternativeActivityRef: null,
      shiftedStepRef: transfer.ref,
      newStartAt: newStart,
      needsOperator: false,
    },
    log,
  };
}

/* ------------------------------------------------------------------------- */
/* Vehicle breakdown                                                         */
/* ------------------------------------------------------------------------- */

async function handleBreakdown(
  context: AgentContext,
  incident: IncidentRow,
  payload: IncidentPayload,
  steps: readonly TripStepRow[],
): Promise<{ output: MonitorOutput; log: string[] }> {
  const decisions: MonitorDecision[] = [];
  const log: string[] = [];
  const tripRef = incident.trip_ref;

  const assignedVehicleRef =
    payload.vehicle_ref ?? steps.find((step) => step.vehicle_ref !== null)?.vehicle_ref ?? null;
  const affected = steps.filter((step) => step.kind !== 'night');
  const affectedRefs = affected.map((step) => step.ref);

  if (assignedVehicleRef !== null) {
    await context.writer.appendOrder({
      runId: context.runId,
      agent: 'trip_monitor',
      op: 'update',
      tableAlias: 'vehicles',
      targetRef: assignedVehicleRef,
      patch: { status: 'broken', notes: `Broken down: ${payload.reason ?? 'incident reported'}` },
      reason: 'Vehicle reported broken; taken out of service.',
      risk: classifyRisk({ op: 'update', tableAlias: 'vehicles', patch: { status: 'broken' } }),
    });
    decisions.push({
      action: 'mark_vehicle_broken',
      detail: `Vehicle ${assignedVehicleRef} taken out of service.`,
      orderRefs: [],
    });
    log.push(`marked vehicle ${assignedVehicleRef} broken`);
  }

  const catalogue = await loadCatalogue(context);
  const dates = [
    ...new Set(
      affectedRefs.map((ref) => {
        const step = steps.find((entry) => entry.ref === ref);
        return step?.start_at == null ? null : kigaliDate(step.start_at);
      }),
    ),
  ]
    .filter((date): date is string => date !== null)
    .sort();

  const pax = (await loadTrip(context, tripRef))?.trip.pax ?? 2;
  const sparePreferred =
    payload.spare_vehicle_ref === undefined
      ? null
      : (catalogue.vehicles.find((row) => row.ref === payload.spare_vehicle_ref) ?? null);

  const spare =
    sparePreferred !== null && sparePreferred.status === 'available'
      ? sparePreferred
      : findFreeVehicle({
          vehicles: catalogue.vehicles,
          bookings: catalogue.bookings,
          steps: catalogue.steps,
          dates,
          pax,
          excludeRefs: assignedVehicleRef === null ? [] : [assignedVehicleRef],
          ownTripRef: tripRef,
        });

  if (spare === null) {
    const reason = 'No free vehicle can replace the broken one; the operator must assign one.';
    await escalateIncident(context, incident, reason, decisions);
    return {
      output: {
        incidentRef: incident.ref,
        incidentType: 'vehicle_breakdown',
        status: 'needs_operator',
        summary: reason,
        decisions,
        reassignedDriverRef: null,
        reassignedVehicleRef: null,
        alternativeActivityRef: null,
        shiftedStepRef: null,
        newStartAt: null,
        needsOperator: true,
      },
      log: [...log, 'no spare vehicle: escalated'],
    };
  }

  for (const step of affected) {
    const order = await context.writer.appendOrder({
      runId: context.runId,
      agent: 'trip_monitor',
      op: 'update',
      tableAlias: 'trip_steps',
      targetRef: step.ref,
      patch: { vehicle_ref: spare.ref },
      reason: `Broken vehicle replaced by ${spare.plate}.`,
      risk: classifyRisk({
        op: 'update',
        tableAlias: 'trip_steps',
        patch: { vehicle_ref: spare.ref },
      }),
    });
    decisions.push({
      action: 'reassign_vehicle',
      detail: `${spare.plate} ${spare.model} takes step ${String(step.seq)} of day ${String(step.day)}.`,
      orderRefs: [order.ref],
    });
  }
  log.push(`reassigned ${String(affected.length)} step(s) to vehicle ${spare.plate}`);

  /* A driver who can drive the spare ------------------------------------ */
  const currentDriver = steps.find((step) => step.driver_ref !== null)?.driver_ref ?? null;
  // The replacement driver must be free for the window of the steps being covered.
  const windowFrom = affected.find((step) => step.start_at !== null)?.start_at;
  const windowTo = affected[affected.length - 1]?.end_at;
  const freeDriver = findFreeDriver({
    drivers: catalogue.drivers,
    bookings: catalogue.bookings,
    steps: catalogue.steps,
    dates,
    ...(payload.free_driver_ref === undefined
      ? { excludeRefs: currentDriver === null ? [] : [currentDriver] }
      : {}),
    ownTripRef: tripRef,
    ...(windowFrom == null || windowTo == null
      ? {}
      : { window: { from: windowFrom, to: windowTo } }),
  });
  let reassignedDriverRef: string | null = null;
  if (freeDriver !== null && freeDriver.ref !== currentDriver) {
    for (const step of affected) {
      await context.writer.appendOrder({
        runId: context.runId,
        agent: 'trip_monitor',
        op: 'update',
        tableAlias: 'trip_steps',
        targetRef: step.ref,
        patch: { driver_ref: freeDriver.ref },
        reason: `Driver ${freeDriver.name} takes over with the replacement vehicle.`,
        risk: classifyRisk({
          op: 'update',
          tableAlias: 'trip_steps',
          patch: { driver_ref: freeDriver.ref },
        }),
      });
    }
    reassignedDriverRef = freeDriver.ref;
    decisions.push({
      action: 'reassign_driver',
      detail: `${freeDriver.name} drives the replacement vehicle.`,
      orderRefs: [],
    });
    log.push(`reassigned driver ${freeDriver.name}`);
  }

  await emitNotification(context, {
    audience: 'tourist',
    level: 'warning',
    title: 'Your vehicle was changed',
    body: 'Your driver is on the way with a replacement vehicle. Your programme is unchanged.',
  });
  decisions.push({
    action: 'notify_tourist',
    detail: 'The tourist was told about the replacement vehicle.',
    orderRefs: [],
  });

  const summary = [
    `The assigned vehicle broke down.`,
    `It was replaced by ${spare.plate} ${spare.model} on every step of the trip.`,
    reassignedDriverRef === null
      ? 'The driver was kept.'
      : `${driverName(catalogue, reassignedDriverRef)} drives the replacement.`,
    'The tourist was notified.',
  ].join(' ');

  await resolveIncident(context, incident, summary, decisions, 'resolved');
  return {
    output: {
      incidentRef: incident.ref,
      incidentType: 'vehicle_breakdown',
      status: 'resolved',
      summary,
      decisions,
      reassignedDriverRef,
      reassignedVehicleRef: spare.ref,
      alternativeActivityRef: null,
      shiftedStepRef: null,
      newStartAt: null,
      needsOperator: false,
    },
    log,
  };
}

/* ------------------------------------------------------------------------- */
/* Park closed                                                               */
/* ------------------------------------------------------------------------- */

async function handleParkClosed(
  context: AgentContext,
  incident: IncidentRow,
  payload: IncidentPayload,
  steps: readonly TripStepRow[],
): Promise<{ output: MonitorOutput; log: string[] }> {
  const decisions: MonitorDecision[] = [];
  const log: string[] = [];
  const catalogue = await loadCatalogue(context);
  const parkRef = payload.park_ref ?? null;
  const date = payload.date ?? null;

  /* Mark the park closed ------------------------------------------------- */
  if (parkRef !== null) {
    await context.writer.appendOrder({
      runId: context.runId,
      agent: 'trip_monitor',
      op: 'update',
      tableAlias: 'parks',
      targetRef: parkRef,
      patch: { status: 'closed', closure_reason: payload.reason ?? 'Closed by weather' },
      reason: 'Park closed: the operator page should reflect it.',
      risk: classifyRisk({ op: 'update', tableAlias: 'parks', patch: { status: 'closed' } }),
    });
    decisions.push({
      action: 'mark_park_closed',
      detail: `Park ${parkRef} marked closed (${payload.reason ?? 'weather'}).`,
      orderRefs: [],
    });
    log.push(`marked park ${parkRef} closed`);
  }

  /* Find the affected activity steps ------------------------------------- */
  const affected = steps.filter((step) => {
    if (step.kind !== 'activity' || step.activity_ref === null) return false;
    if (date !== null && step.start_at !== null && kigaliDate(step.start_at) !== date) return false;
    const activity = activityOfStep(step, catalogue.activities);
    if (activity === null) return false;
    if (payload.closed_activity_ref !== undefined)
      return activity.ref === payload.closed_activity_ref;
    return parkRef === null || activity.park_ref === parkRef;
  });

  if (affected.length === 0) {
    const summary = 'The closure affects no activity of this trip.';
    await resolveIncident(context, incident, summary, decisions, 'resolved');
    return {
      output: {
        incidentRef: incident.ref,
        incidentType: 'park_closed',
        status: 'resolved',
        summary,
        decisions,
        reassignedDriverRef: null,
        reassignedVehicleRef: null,
        alternativeActivityRef: null,
        shiftedStepRef: null,
        newStartAt: null,
        needsOperator: false,
      },
      log: [...log, 'no activity affected: incident closed with nothing to change'],
    };
  }

  /* Replace each affected activity with one in the same area ------------- */
  let alternativeActivityRef: string | null = null;
  for (const step of affected) {
    const current = activityOfStep(step, catalogue.activities);
    if (current === null) continue;
    const parkByRef = new Map(catalogue.parks.map((park) => [park.ref, park]));
    const areaOf = (parkActivity: {
      readonly park_ref: string | null;
      readonly location_ref: string | null;
    }): string | null =>
      parkActivity.park_ref === null
        ? parkActivity.location_ref
        : (parkByRef.get(parkActivity.park_ref)?.location_ref ?? parkActivity.location_ref);
    const area = areaOf(current);

    const candidates = catalogue.activities
      .filter((activity) => activity.ref !== current.ref)
      .filter((activity) => {
        const activityArea = areaOf(activity);
        return activityArea !== null && activityArea === area;
      })
      // An activity inside the same park is a valid alternative (the demo replaces a flooded game
      // drive with the Lake Ihema boat trip, both in Akagera): what is unavailable is one activity,
      // not necessarily the whole park's programme.
      .sort((a, b) => a.price_usd_per_person - b.price_usd_per_person);

    const alternative = candidates[0];
    if (alternative === undefined) {
      const reason = `No alternative activity in the same area for ${current.name}; the operator must decide.`;
      await escalateIncident(context, incident, reason, decisions);
      return {
        output: {
          incidentRef: incident.ref,
          incidentType: 'park_closed',
          status: 'needs_operator',
          summary: reason,
          decisions,
          reassignedDriverRef: null,
          reassignedVehicleRef: null,
          alternativeActivityRef: null,
          shiftedStepRef: null,
          newStartAt: null,
          needsOperator: true,
        },
        log: [...log, 'no alternative in the area: escalated'],
      };
    }

    const order = await context.writer.appendOrder({
      runId: context.runId,
      agent: 'trip_monitor',
      op: 'update',
      tableAlias: 'trip_steps',
      targetRef: step.ref,
      patch: { activity_ref: alternative.ref },
      reason: `${current.name} is unavailable (${payload.reason ?? 'park closed'}); replaced by ${alternative.name}.`,
      risk: classifyRisk({
        op: 'update',
        tableAlias: 'trip_steps',
        patch: { activity_ref: alternative.ref },
      }),
    });
    alternativeActivityRef = alternative.ref;
    const difference = alternative.price_usd_per_person - current.price_usd_per_person;
    decisions.push({
      action: 'propose_alternative_activity',
      detail: `${current.name} → ${alternative.name} (${formatUsd(
        Math.abs(difference) as never,
      )} per person ${difference <= 0 ? 'cheaper' : 'more expensive'}; Finance must recompute the quote).`,
      orderRefs: [order.ref],
    });
    log.push(`replaced ${current.name} with ${alternative.name}`);
  }

  await emitNotification(context, {
    audience: 'tourist',
    level: 'warning',
    title: 'A change to your programme',
    body: `An activity was closed by the operator's partner. We have replaced it with another one in the same area and your guide will confirm details on the day.`,
  });
  decisions.push({
    action: 'notify_tourist',
    detail: 'The tourist was told about the replacement activity.',
    orderRefs: [],
  });

  // A price change must be recomputed by Finance and approved by the operator: the Trip Monitor
  // has no money tools at all, and the order above is high-risk by construction (R7).
  const summary = [
    'The park was closed.',
    'The affected activity was replaced by another one in the same area.',
    'Finance must recompute the quote for the new activity, and the operator approves the price change.',
    'The tourist was notified.',
  ].join(' ');

  await resolveIncident(context, incident, summary, decisions, 'resolved');
  return {
    output: {
      incidentRef: incident.ref,
      incidentType: 'park_closed',
      status: 'resolved',
      summary,
      decisions,
      reassignedDriverRef: null,
      reassignedVehicleRef: null,
      alternativeActivityRef,
      shiftedStepRef: null,
      newStartAt: null,
      needsOperator: false,
    },
    log,
  };
}

/* ------------------------------------------------------------------------- */
/* Shared helpers                                                            */
/* ------------------------------------------------------------------------- */

async function resolveIncident(
  context: AgentContext,
  incident: IncidentRow,
  summary: string,
  decisions: MonitorDecision[],
  status: 'resolved' | 'needs_operator',
): Promise<void> {
  const order = await context.writer.appendOrder({
    runId: context.runId,
    agent: 'trip_monitor',
    op: 'update',
    tableAlias: 'incidents',
    targetRef: incident.ref,
    patch: { status, resolution_summary: summary },
    reason: 'Incident handled by the Trip Monitor.',
    risk: 'low',
  });
  decisions.push({ action: 'mark_incident_resolved', detail: summary, orderRefs: [order.ref] });
  await context.events.emit(
    makeEvent({
      id: newRawRef('evt'),
      ts: context.clock.nowIso(),
      room: context.room,
      type: 'incident_resolved',
      data: {
        tripRef: incident.trip_ref,
        incidentRef: incident.ref,
        status,
        resolutionSummary: summary,
      },
    }),
  );
}

async function escalateIncident(
  context: AgentContext,
  incident: IncidentRow,
  reason: string,
  decisions: MonitorDecision[],
): Promise<void> {
  const order = await context.writer.appendOrder({
    runId: context.runId,
    agent: 'trip_monitor',
    op: 'update',
    tableAlias: 'incidents',
    targetRef: incident.ref,
    patch: { status: 'needs_operator', resolution_summary: reason },
    reason: 'The Trip Monitor cannot resolve this incident alone.',
    risk: 'high',
  });
  decisions.push({ action: 'escalate_to_operator', detail: reason, orderRefs: [order.ref] });
  await emitNotification(context, {
    audience: 'operator',
    level: 'error',
    title: 'Incident needs the operator',
    body: reason,
  });
}

async function emitNotification(
  context: AgentContext,
  input: {
    audience: 'operator' | 'tourist';
    level: 'info' | 'warning' | 'error';
    title: string;
    body: string;
  },
): Promise<void> {
  await context.events.emit(
    makeEvent({
      id: newRawRef('evt'),
      ts: context.clock.nowIso(),
      room: context.room,
      type: 'notification',
      data: {
        level: input.level,
        title: input.title,
        body: input.body,
        audience: input.audience,
        ...(context.tripRef === null ? {} : { tripRef: context.tripRef }),
      },
    }),
  );
}

function driverName(
  catalogue: Awaited<ReturnType<typeof loadCatalogue>>,
  driverRef: string,
): string {
  return catalogue.drivers.find((row) => row.ref === driverRef)?.name ?? driverRef;
}

function emptyOutput(status: MonitorOutput['status'], summary: string): MonitorOutput {
  return {
    incidentRef: null,
    incidentType: null,
    status,
    summary,
    decisions: [],
    reassignedDriverRef: null,
    reassignedVehicleRef: null,
    alternativeActivityRef: null,
    shiftedStepRef: null,
    newStartAt: null,
    needsOperator: status === 'needs_operator',
  };
}

type ToolEnvelope = { readonly ok?: boolean; readonly output?: Record<string, unknown> };

function toolPayload(record: {
  readonly status: string;
  readonly tool: string;
  readonly output: unknown;
}): Record<string, unknown> | null {
  if (record.status !== 'ok') return null;
  const envelope = record.output as ToolEnvelope | null;
  if (envelope?.ok !== true || envelope.output === undefined) return null;
  return envelope.output;
}

function decisionsFromToolCalls(
  toolCalls: readonly {
    readonly tool: string;
    readonly status: string;
    readonly output: unknown;
  }[],
): MonitorDecision[] {
  const decisions: MonitorDecision[] = [];
  for (const record of toolCalls) {
    const payload = toolPayload(record);
    if (payload === null) continue;
    const orderRefs: string[] = [];
    if (typeof payload['orderRef'] === 'string') orderRefs.push(payload['orderRef']);
    if (record.tool === 'shift_transfer') {
      decisions.push({
        action: 'shift_transfer',
        detail: `Step ${String(payload['stepRef'] ?? '')}`,
        orderRefs,
      });
    } else if (record.tool.startsWith('reassign_')) {
      decisions.push({
        action: record.tool,
        detail: String(payload['resourceRef'] ?? payload['label'] ?? ''),
        orderRefs,
      });
    } else if (record.tool === 'mark_incident_resolved') {
      decisions.push({
        action: 'mark_incident_resolved',
        detail: String(payload['resolutionSummary'] ?? ''),
        orderRefs,
      });
    }
  }
  return decisions;
}

function toolOk(record: {
  readonly tool: string;
  readonly status: string;
  readonly output: unknown;
}): boolean {
  if (record.status !== 'ok') return false;
  const envelope = record.output as { ok?: boolean } | null;
  return envelope?.ok !== false;
}

/** Shift + reassign succeeded; closing the incident is the only missing step. */
export function monitorOperationalSuccess(
  toolCalls: readonly {
    readonly tool: string;
    readonly status: string;
    readonly output: unknown;
  }[],
): boolean {
  if (toolCalls.length === 0) return false;
  const shift = toolCalls.some((record) => record.tool === 'shift_transfer' && toolOk(record));
  const reassign = toolCalls.some(
    (record) =>
      (record.tool === 'reassign_driver' || record.tool === 'reassign_vehicle') && toolOk(record),
  );
  return shift && reassign;
}

/** True when the incident is closed or escalated — ends the forced tool phase. */
export function monitorToolPhaseComplete(
  toolCalls: readonly {
    readonly tool: string;
    readonly status: string;
    readonly output: unknown;
  }[],
): boolean {
  return toolCalls.some(
    (record) =>
      (record.tool === 'mark_incident_resolved' || record.tool === 'escalate_to_operator') &&
      toolOk(record),
  );
}

/** Prompt for the model when it answers in prose before the operational sequence is done. */
export function monitorIdleNudge(
  toolCalls: readonly {
    readonly tool: string;
    readonly status: string;
    readonly output: unknown;
  }[],
): string | null {
  if (monitorToolPhaseComplete(toolCalls)) return null;
  const remaining: string[] = [];
  if (!toolCalls.some((record) => record.tool === 'shift_transfer' && toolOk(record))) {
    remaining.push('shift_transfer');
  }
  if (
    !toolCalls.some(
      (record) =>
        (record.tool === 'reassign_driver' || record.tool === 'reassign_vehicle') && toolOk(record),
    )
  ) {
    remaining.push('reassign_driver and/or reassign_vehicle');
  }
  if (!toolCalls.some((record) => record.tool === 'mark_incident_resolved' && toolOk(record))) {
    remaining.push('mark_incident_resolved (or escalate_to_operator if you cannot close it)');
  }
  if (remaining.length === 0) return null;
  return `Remaining steps: ${remaining.join(' → ')}. Call the next tool now — do not summarise yet.`;
}

export function monitorOutputFromToolCalls(
  toolCalls: readonly {
    readonly tool: string;
    readonly status: string;
    readonly output: unknown;
  }[],
  fallbackIncidentRef: string | null,
): MonitorOutput | null {
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const record = toolCalls[index];
    if (record?.tool !== 'mark_incident_resolved' || record.status !== 'ok') continue;
    const payload = toolPayload(record);
    if (payload === null || payload['status'] !== 'resolved') continue;
    return {
      incidentRef:
        typeof payload['incidentRef'] === 'string' ? payload['incidentRef'] : fallbackIncidentRef,
      incidentType: 'flight_delay',
      status: 'resolved',
      summary: String(payload['resolutionSummary'] ?? 'Incident resolved.'),
      decisions: decisionsFromToolCalls(toolCalls),
      reassignedDriverRef: null,
      reassignedVehicleRef: null,
      alternativeActivityRef: null,
      shiftedStepRef: null,
      newStartAt: null,
      needsOperator: false,
    };
  }
  return null;
}

/** The operator-facing text of a monitor run. */
export function describeMonitor(output: MonitorOutput): string {
  if (output.decisions.length === 0) return output.summary;
  return [
    output.summary,
    '',
    ...output.decisions.map((decision) => `- ${decision.action}: ${decision.detail}`),
  ].join('\n');
}

/* ------------------------------------------------------------------------- */
/* The agent                                                                 */
/* ------------------------------------------------------------------------- */

export interface TripMonitorAgent extends BoundAgent<MonitorOutput> {
  reorganise(
    input: AgentRunInput,
    context: AgentContext,
  ): Promise<{ output: MonitorOutput; log: string[] }>;
}

export function createTripMonitor(options: { llm: LlmRunner }): TripMonitorAgent {
  const definition: AgentDefinition<MonitorOutput> = {
    name: 'trip_monitor',
    promptSource,
    tools: tripMonitorTools,
    toolLoop: {
      isPhaseComplete: (records) => monitorToolPhaseComplete(records),
      idleNudge: (records) => monitorIdleNudge(records),
    },
    fallback: async (input, context) => {
      const handled = await reorganiseDeterministically(input, context);
      return {
        output: handled.output,
        log: handled.log,
        text: describeMonitor(handled.output),
      };
    },
  };

  const agent = createAgent({ definition, llm: options.llm });

  return {
    ...agent,
    reorganise: reorganiseDeterministically,
    async run(input, context) {
      const result = await agent.run(input, context);
      const incidentRef =
        typeof context.facts?.['incident_ref'] === 'string' ? context.facts['incident_ref'] : null;
      let toolCalls = result.toolCalls;
      let fromTools = monitorOutputFromToolCalls(toolCalls, incidentRef);
      if (
        fromTools === null &&
        monitorOperationalSuccess(toolCalls) &&
        toolCalls.some((record) => record.tool === 'shift_transfer')
      ) {
        const summary =
          'Transfer rescheduled and replacement driver/vehicle assigned after the flight delay.';
        const closed = await autoResolveIncident(context, summary);
        if (closed !== null) {
          toolCalls = [
            ...toolCalls,
            {
              run_id: context.runId,
              agent: 'trip_monitor',
              tool: 'mark_incident_resolved',
              input: { resolution_summary: summary },
              output: {
                ok: true,
                output: {
                  incidentRef: closed.incidentRef,
                  status: 'resolved',
                  resolutionSummary: closed.resolutionSummary,
                },
              },
              status: 'ok',
              duration_ms: 0,
              ts: context.clock.nowIso(),
            },
          ];
          fromTools = monitorOutputFromToolCalls(toolCalls, incidentRef);
        }
      }
      const harnessDeterministic = result.toolCalls.some(
        (record) => record.tool === 'deterministic_fallback',
      );
      if (fromTools !== null) {
        return {
          ...result,
          toolCalls,
          output: fromTools,
          text: describeMonitor(fromTools),
          usedFallback: harnessDeterministic || result.usedFallback,
          fallbackTrigger: harnessDeterministic ? result.fallbackTrigger : null,
        };
      }
      if (result.output !== null) return result;

      const handled = await reorganiseDeterministically(input, context);
      return {
        ...result,
        text: describeMonitor(handled.output),
        output: handled.output,
        usedFallback: true,
        fallbackTrigger: result.fallbackTrigger ?? 'invalid_final_output',
        toolCalls: [
          ...result.toolCalls,
          {
            run_id: context.runId,
            agent: 'trip_monitor',
            tool: 'deterministic_fallback',
            input: { reason: 'the model did not resolve the incident' },
            output: { steps: handled.log },
            status: 'ok',
            duration_ms: 0,
            ts: context.clock.nowIso(),
          },
        ],
      };
    },
  };
}
