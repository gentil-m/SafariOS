/**
 * Trip Monitor tools (prompt.md §10, agent 4; §14 the three incident tests).
 *
 * The three incidents are the demo's plot twists, and each has a deterministic shape here:
 *  - **flight delay** → shift the airport transfer, find a driver who is still free at the new
 *    time (the originally assigned one is now busy), reassign, notify the hotel and the tourist;
 *  - **vehicle breakdown** → mark the vehicle broken (an order), reassign a free vehicle *and* a
 *    free driver to every affected step;
 *  - **park closed** → replace the activity with one in the same area, and let Finance compute the
 *    price difference (never this agent: it has no money tools at all).
 *
 * Every change to an existing row is an `agent_orders` row, and a time shift is **low risk** while a
 * cancellation or a price change is **high risk** — `classifyRisk` decides, not the model.
 */
import {
  type BookingRow,
  classifyRisk,
  makeEvent,
  newBookingRef,
  newRawRef,
  type TripStepRow,
} from '@safarios/shared';
import { z } from 'zod';
import { readOne, readTable } from '../../data/rows';
import {
  activityOfStep,
  findFreeDriver,
  findFreeGuide,
  findFreeVehicle,
  tripStepsOf,
} from '../../domain/availability';
import { loadCatalogue, loadTrip } from '../../domain/catalogue';
import {
  newArrivalAtForRun,
  pickupStartFromArrival,
} from '../../domain/airport-pickup';
import { fail, succeed } from '../../errors';
import type { AgentContext } from '../../ports';
import { addMinutes, epochMs, kigaliDate } from '../../time';
import { defineTool, type ToolSpec } from '../../tools/define';
import { lastFreeResource, rememberFreeResource } from './run-memory';

/* ------------------------------------------------------------------------- */
/* Schemas                                                                   */
/* ------------------------------------------------------------------------- */

const scheduleInput = z
  .object({
    trip_ref: z.string().min(1).optional().describe('Trip to read; defaults to this run trip.'),
  })
  .strict();

const shiftTransferInput = z
  .object({
    step_ref: z.string().min(1).describe('Transfer step to move.'),
    new_start_at: z
      .string()
      .min(10)
      .optional()
      .describe(
        'Ignored for the day-1 airport pickup when this run carries newArrivalAt; otherwise ISO 8601 UTC.',
      ),
    delay_minutes: z
      .number()
      .int()
      .min(-1440)
      .max(2880)
      .optional()
      .describe('Shift by minutes when no flight-delay arrival is in context.'),
    reason: z.string().max(500).optional().describe('Why the transfer moves.'),
  })
  .strict();

const findFreeInput = z
  .object({
    date: z.string().min(10).optional().describe('Day to check, YYYY-MM-DD (defaults to today).'),
    from: z.string().min(5).optional().describe('Window start, ISO 8601 UTC.'),
    to: z.string().min(5).optional().describe('Window end, ISO 8601 UTC.'),
    vehicle_type: z.enum(['4x4', 'minibus']).optional(),
    seats_needed: z.number().int().min(1).max(30).optional(),
    near_location_ref: z.string().min(1).optional(),
    exclude_refs: z.array(z.string().min(1)).max(10).optional(),
  })
  .strict();

const reassignInput = z
  .object({
    step_refs: z.array(z.string().min(1)).min(1).max(60).describe('Trip steps to update.'),
    resource_ref: z
      .string()
      .min(1)
      .optional()
      .describe('Vehicle, driver or guide ref; omit to pick the first free one.'),
    reason: z.string().max(500).optional(),
  })
  .strict();

const notifyHotelInput = z
  .object({
    accommodation_ref: z
      .string()
      .min(1)
      .optional()
      .describe('Hotel ref; omit to infer from the trip night on the affected date.'),
    step_ref: z
      .string()
      .min(1)
      .optional()
      .describe('Night or transfer step used to infer the hotel.'),
    message: z.string().min(1).max(1000),
    new_arrival_at: z.string().min(10).optional().describe('New arrival, ISO 8601 UTC.'),
  })
  .strict();

const notifyTouristInput = z
  .object({
    message: z.string().min(1).max(1000).describe('Short message in the tourist language.'),
    level: z.enum(['info', 'warning', 'error']).default('warning'),
  })
  .strict();

const proposeAlternativeInput = z
  .object({
    step_ref: z.string().min(1).describe('Activity step whose activity is unavailable.'),
    activity_ref: z
      .string()
      .min(1)
      .optional()
      .describe('Replacement activity ref; omit to look for one in the same area.'),
    reason: z.string().max(500).optional(),
  })
  .strict();

const resolveInput = z
  .object({
    incident_ref: z.string().min(1).optional().describe('Incident to close; defaults to this run.'),
    resolution_summary: z
      .string()
      .min(1)
      .max(2000)
      .describe('What was done, decision by decision.'),
  })
  .strict();

const escalateInput = z
  .object({
    incident_ref: z.string().min(1).optional(),
    reason: z.string().min(1).max(1000).describe('What blocks the automatic resolution.'),
  })
  .strict();

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

async function requireTripRef(
  context: AgentContext,
  explicit?: string | undefined,
): Promise<string | null> {
  return explicit ?? context.tripRef;
}

/** The trip's steps, ordered. */
async function stepsFor(context: AgentContext, tripRef: string): Promise<TripStepRow[]> {
  return tripStepsOf(
    (await readTable(context.replica, 'trip_steps', { filter: { trip_ref: tripRef } })).rows,
    tripRef,
  );
}

/** Window of a step in ISO terms, when it has a start. */
function stepWindow(step: TripStepRow): { from: string; to: string } | null {
  if (step.start_at === null) return null;
  return { from: step.start_at, to: step.end_at ?? addMinutes(step.start_at, 60) };
}

/** The driver/vehicle still free for a step's window (or busy, with its name). */
export function resourceStatusForWindow(
  step: TripStepRow,
  kind: 'driver' | 'vehicle',
  resourceRef: string | null,
  bookings: readonly BookingRow[],
): {
  readonly free: boolean;
  readonly resourceRef: string | null;
  readonly conflict: string | null;
} {
  if (resourceRef === null) return { free: true, resourceRef: null, conflict: null };
  const window = stepWindow(step);
  if (window === null) return { free: true, resourceRef, conflict: null };
  const clash = bookings
    .filter((booking) => booking.kind === kind && booking.status !== 'released')
    .filter((booking) => booking.resource_ref === resourceRef)
    .filter((booking) => booking.trip_ref !== step.trip_ref)
    .find(
      (booking) =>
        booking.date_from <= kigaliDate(window.from) && booking.date_to >= kigaliDate(window.to),
    );
  return clash === undefined
    ? { free: true, resourceRef, conflict: null }
    : {
        free: false,
        resourceRef,
        conflict: `${kind} ${resourceRef} is booked from ${clash.date_from} to ${clash.date_to}`,
      };
}

/* ------------------------------------------------------------------------- */
/* Handlers                                                                  */
/* ------------------------------------------------------------------------- */

async function getScheduleHandler(input: { trip_ref?: string | undefined }, context: AgentContext) {
  const tripRef = await requireTripRef(context, input.trip_ref);
  if (tripRef === null) return fail('invalid_state', 'No trip in this run.');
  const bundle = await loadTrip(context, tripRef);
  if (bundle === null) return fail('not_found', `Unknown trip ${tripRef}.`);

  const [vehicles, drivers, guides, incidents] = await Promise.all([
    readTable(context.replica, 'vehicles'),
    readTable(context.replica, 'drivers'),
    readTable(context.replica, 'guides'),
    readTable(context.replica, 'incidents', { filter: { trip_ref: tripRef } }),
  ]);
  const vehicleByRef = new Map(vehicles.rows.map((row) => [row.ref, row]));
  const driverByRef = new Map(drivers.rows.map((row) => [row.ref, row]));
  const guideByRef = new Map(guides.rows.map((row) => [row.ref, row]));

  return succeed({
    tripRef,
    status: bundle.trip.status,
    startDate: bundle.trip.start_date,
    endDate: bundle.trip.end_date,
    pax: bundle.trip.pax,
    arrivalAt: bundle.trip.arrival_at,
    flightNumber: bundle.trip.flight_number,
    steps: bundle.steps.map((step) => ({
      stepRef: step.ref,
      day: step.day,
      seq: step.seq,
      kind: step.kind,
      startAt: step.start_at,
      endAt: step.end_at,
      status: step.status,
      trajetRef: step.trajet_ref,
      activityRef: step.activity_ref,
      accommodationRef: step.accommodation_ref,
      vehicle: step.vehicle_ref === null ? null : (vehicleByRef.get(step.vehicle_ref) ?? null),
      driver: step.driver_ref === null ? null : (driverByRef.get(step.driver_ref) ?? null),
      guide: step.guide_ref === null ? null : (guideByRef.get(step.guide_ref) ?? null),
      rooms: step.rooms,
    })),
    openIncidents: incidents.rows.filter((incident) => incident.status !== 'resolved'),
  });
}

async function shiftTransferHandler(
  input: {
    step_ref: string;
    new_start_at?: string | undefined;
    delay_minutes?: number | undefined;
    reason?: string | undefined;
  },
  context: AgentContext,
) {
  const tripRef = context.tripRef;
  if (tripRef === null) return fail('invalid_state', 'No trip in this run.');
  const step = await readOne(context.replica, 'trip_steps', input.step_ref);
  if (step === null) return fail('not_found', `Unknown step ${input.step_ref}.`);
  if (step.trip_ref !== tripRef) return fail('invalid_arguments', 'That step is not on this trip.');
  if (step.kind !== 'transfer') {
    return fail('invalid_state', `Step ${input.step_ref} is a ${step.kind} step, not a transfer.`);
  }
  if (step.start_at === null) return fail('invalid_state', 'That transfer has no start time.');

  const arrivalPickup = step.day === 1 && step.kind === 'transfer';
  const arrivalAt = arrivalPickup ? await newArrivalAtForRun(context) : null;
  let newStart: string;
  let clientTimeIgnored: string | null = null;
  if (arrivalPickup && arrivalAt !== null) {
    newStart = pickupStartFromArrival(arrivalAt);
    if (input.new_start_at !== undefined && input.new_start_at !== newStart) {
      clientTimeIgnored = input.new_start_at;
    }
  } else if (input.delay_minutes !== undefined) {
    newStart = addMinutes(step.start_at, input.delay_minutes);
  } else if (input.new_start_at !== undefined) {
    newStart = input.new_start_at;
  } else if (arrivalPickup) {
    const hours =
      typeof context.facts?.['hours'] === 'number' && context.facts['hours'] > 0
        ? context.facts['hours']
        : null;
    if (hours !== null) {
      newStart = addMinutes(step.start_at, hours * 60);
    } else {
      return fail(
        'invalid_arguments',
        'For the airport pickup, call shift_transfer with step_ref only (the server uses newArrivalAt from the incident).',
      );
    }
  } else {
    return fail('invalid_arguments', 'Give delay_minutes or new_start_at for non-arrival transfers.');
  }

  const durationMinutes =
    step.end_at === null
      ? null
      : Math.round((epochMs(step.end_at) - epochMs(step.start_at)) / 60_000);
  const newEnd = durationMinutes === null ? null : addMinutes(newStart, durationMinutes);

  const patch: Record<string, unknown> = { start_at: newStart };
  if (newEnd !== null) patch['end_at'] = newEnd;

  const order = await context.writer.appendOrder({
    runId: context.runId,
    agent: 'trip_monitor',
    op: 'update',
    tableAlias: 'trip_steps',
    targetRef: step.ref,
    patch,
    reason: input.reason ?? `Transfer moved from ${step.start_at} to ${newStart}.`,
    risk: classifyRisk({ op: 'update', tableAlias: 'trip_steps', patch }),
  });

  return succeed({
    stepRef: step.ref,
    previousStartAt: step.start_at,
    newStartAt: newStart,
    newEndAt: newEnd,
    orderRef: order.ref,
    pickupComputedFromArrival: arrivalAt !== null,
    clientTimeIgnored,
    // The assigned driver may no longer be free at the new time: that is the caller's next check.
    assignedDriverRef: step.driver_ref,
    assignedVehicleRef: step.vehicle_ref,
  });
}

async function findFreeResourceHandler(
  input: {
    date?: string | undefined;
    from?: string | undefined;
    to?: string | undefined;
    vehicle_type?: '4x4' | 'minibus' | undefined;
    seats_needed?: number | undefined;
    near_location_ref?: string | undefined;
    exclude_refs?: string[] | undefined;
  },
  context: AgentContext,
  kind: 'vehicle' | 'driver' | 'guide',
) {
  const catalogue = await loadCatalogue(context);
  const tripRef = context.tripRef;
  const pax =
    tripRef === null
      ? (input.seats_needed ?? 2)
      : ((await loadTrip(context, tripRef))?.trip.pax ?? 2);

  // A datetime window is more precise than a date; fall back to the date when no window is given.
  const dates = input.date === undefined ? [] : [input.date];
  if (input.from !== undefined) dates.push(kigaliDate(input.from));
  if (input.to !== undefined) dates.push(kigaliDate(input.to));

  if (dates.length === 0) {
    return fail('invalid_arguments', 'Give a date or a time window.');
  }

  if (kind === 'vehicle') {
    const vehicle = findFreeVehicle({
      vehicles: catalogue.vehicles,
      bookings: catalogue.bookings,
      steps: catalogue.steps,
      dates,
      pax,
      preferredType: input.vehicle_type ?? null,
      excludeRefs: input.exclude_refs ?? [],
      ownTripRef: tripRef,
      ...(input.from === undefined || input.to === undefined
        ? {}
        : { window: { from: input.from, to: input.to } }),
    });
    if (vehicle === null) {
      return fail('unavailable', 'No free vehicle for that window.', { dates });
    }
    rememberFreeResource(context.runId, 'vehicle', vehicle.ref);
    return succeed({
      kind,
      resourceRef: vehicle.ref,
      label: `${vehicle.plate} ${vehicle.model}`,
      seats: vehicle.seats,
      type: vehicle.type,
      dates,
    });
  }

  if (kind === 'driver') {
    const driver = findFreeDriver({
      drivers: catalogue.drivers,
      bookings: catalogue.bookings,
      steps: catalogue.steps,
      dates,
      nearLocationRef: input.near_location_ref ?? null,
      excludeRefs: input.exclude_refs ?? [],
      ownTripRef: tripRef,
      ...(input.from === undefined || input.to === undefined
        ? {}
        : { window: { from: input.from, to: input.to } }),
    });
    if (driver === null) return fail('unavailable', 'No free driver for that window.', { dates });
    rememberFreeResource(context.runId, 'driver', driver.ref);
    return succeed({
      kind,
      resourceRef: driver.ref,
      label: driver.name,
      languages: driver.languages,
      phone: driver.phone,
      dates,
    });
  }

  const guide = findFreeGuide({
    guides: catalogue.guides,
    bookings: catalogue.bookings,
    steps: catalogue.steps,
    dates,
    excludeRefs: input.exclude_refs ?? [],
    ownTripRef: tripRef,
    ...(input.from === undefined || input.to === undefined
      ? {}
      : { window: { from: input.from, to: input.to } }),
  });
  if (guide === null) return fail('unavailable', 'No free guide.', { dates });
  rememberFreeResource(context.runId, 'guide', guide.ref);
  return succeed({
    kind,
    resourceRef: guide.ref,
    label: guide.name,
    languages: guide.languages,
    phone: guide.phone,
    dates,
  });
}

async function reassignHandler(
  input: { step_refs: string[]; resource_ref?: string | undefined; reason?: string | undefined },
  context: AgentContext,
  kind: 'vehicle' | 'driver' | 'guide',
) {
  const tripRef = context.tripRef;
  if (tripRef === null) return fail('invalid_state', 'No trip in this run.');
  const catalogue = await loadCatalogue(context);

  let chosenRef = input.resource_ref ?? lastFreeResource(context.runId, kind) ?? undefined;
  const resource =
    chosenRef === undefined
      ? null
      : kind === 'vehicle'
        ? (catalogue.vehicles.find((row) => row.ref === chosenRef) ?? null)
        : kind === 'driver'
          ? (catalogue.drivers.find((row) => row.ref === chosenRef) ?? null)
          : (catalogue.guides.find((row) => row.ref === chosenRef) ?? null);
  if (chosenRef === undefined || resource === null) {
    return fail(
      'invalid_arguments',
      'Give resource_ref or call find_free_* on the same dates first — the last find result is reused when omitted.',
      { kind, last_free_ref: lastFreeResource(context.runId, kind) },
    );
  }
  chosenRef = resource.ref;

  const column =
    kind === 'vehicle' ? 'vehicle_ref' : kind === 'driver' ? 'driver_ref' : 'guide_ref';
  const orders: { orderRef: string; targetRef: string }[] = [];
  for (const stepRef of input.step_refs) {
    const patch: Record<string, unknown> = { [column]: chosenRef };
    const order = await context.writer.appendOrder({
      runId: context.runId,
      agent: 'trip_monitor',
      op: 'update',
      tableAlias: 'trip_steps',
      targetRef: stepRef,
      patch,
      reason: input.reason ?? `Reassigned ${kind} after an incident.`,
      risk: classifyRisk({ op: 'update', tableAlias: 'trip_steps', patch }),
    });
    orders.push({ orderRef: order.ref, targetRef: stepRef });
  }

  // Record the new hold so the next conflict check sees it.
  const steps = await stepsFor(context, tripRef);
  const targets = steps.filter((step) => input.step_refs.includes(step.ref));
  const from = targets
    .map((step) => (step.start_at === null ? null : kigaliDate(step.start_at)))
    .filter(isString)
    .sort()[0];
  const to = targets
    .map((step) =>
      step.end_at === null
        ? step.start_at === null
          ? null
          : kigaliDate(step.start_at)
        : kigaliDate(step.end_at),
    )
    .filter(isString)
    .sort()
    .pop();

  if (from !== undefined && to !== undefined) {
    const now = context.clock.nowIso();
    const booking: BookingRow = {
      ref: newBookingRef(),
      created_at: now,
      updated_at: now,
      source: 'agent',
      trip_ref: tripRef as BookingRow['trip_ref'],
      kind,
      resource_ref: chosenRef,
      date_from: from,
      date_to: to,
      qty: 1,
      status: 'held',
      partner_cost_usd: 0 as BookingRow['partner_cost_usd'],
      commission_usd: 0 as BookingRow['commission_usd'],
    };
    await context.writer.appendRecord('bookings', booking as unknown as Record<string, unknown>);
  }

  return succeed({ kind, resourceRef: chosenRef, stepRefs: input.step_refs, orders });
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

async function notifyHotelHandler(
  input: {
    accommodation_ref?: string | undefined;
    step_ref?: string | undefined;
    message: string;
    new_arrival_at?: string | undefined;
  },
  context: AgentContext,
) {
  const tripRef = context.tripRef;
  let accommodationRef = input.accommodation_ref;
  if (accommodationRef === undefined && tripRef !== null) {
    const steps = tripStepsOf(
      (await readTable(context.replica, 'trip_steps', { filter: { trip_ref: tripRef } })).rows,
      tripRef,
    );
    const step =
      input.step_ref === undefined
        ? steps.find((row) => row.kind === 'night')
        : (steps.find((row) => row.ref === input.step_ref) ?? null);
    if (step?.kind === 'night' && step.accommodation_ref !== null) {
      accommodationRef = step.accommodation_ref;
    }
    if (accommodationRef === undefined) {
      const nights = steps.filter((row) => row.kind === 'night' && row.accommodation_ref !== null);
      return fail('invalid_arguments', 'Give accommodation_ref or a night step_ref.', {
        available_night_steps: nights.map((row) => ({
          stepRef: row.ref,
          accommodationRef: row.accommodation_ref,
        })),
      });
    }
  }
  if (accommodationRef === undefined) {
    return fail('invalid_arguments', 'Give accommodation_ref or run get_trip_schedule first.');
  }
  const accommodation = await readOne(context.replica, 'accommodations', accommodationRef);
  if (accommodation === null) {
    const catalogue = await loadCatalogue(context);
    return fail('not_found', `Unknown accommodation ${accommodationRef}.`, {
      known_accommodation_refs: catalogue.accommodations.map((row) => row.ref),
    });
  }

  // A partner message is simulated: no real email leaves this process (prompt.md §19 "Partners
  // advanced: automatic sync" is roadmap). The notification is what the demo shows.
  await context.events.emit(
    makeEventOf(context, {
      type: 'notification',
      level: 'info',
      title: `Message to ${accommodation.name}`,
      body: input.message,
      audience: 'operator',
    }),
  );

  return succeed({
    delivered: true,
    channel: 'simulated',
    to: accommodation.contact_email ?? accommodation.contact_phone ?? 'unknown',
    accommodationRef: accommodation.ref,
    message: input.message,
  });
}

async function notifyTouristHandler(
  input: { message: string; level: 'info' | 'warning' | 'error' },
  context: AgentContext,
) {
  if (context.tripRef === null) return fail('invalid_state', 'No trip in this run.');
  await context.events.emit(
    makeEventOf(context, {
      type: 'notification',
      level: input.level,
      title: 'Trip update',
      body: input.message,
      audience: 'tourist',
    }),
  );
  return succeed({ delivered: true, audience: 'tourist', message: input.message });
}

async function proposeAlternativeHandler(
  input: { step_ref: string; activity_ref?: string | undefined; reason?: string | undefined },
  context: AgentContext,
) {
  const tripRef = context.tripRef;
  if (tripRef === null) return fail('invalid_state', 'No trip in this run.');
  const step = await readOne(context.replica, 'trip_steps', input.step_ref);
  if (step === null) return fail('not_found', `Unknown step ${input.step_ref}.`);
  if (step.kind !== 'activity') return fail('invalid_state', 'That step is not an activity.');
  if (step.activity_ref === null)
    return fail('invalid_state', 'That activity step has no activity.');

  const catalogue = await loadCatalogue(context);
  const current = activityOfStep(step, catalogue.activities);
  if (current === null) return fail('not_found', `Unknown activity ${step.activity_ref}.`);

  const parkByRef = new Map(catalogue.parks.map((park) => [park.ref, park]));
  // The "area" of an activity is its park's location when it has a park, else its own location:
  // an Akagera game drive has `location_ref: null` but the park sits in Akagera NP.
  const areaOf = (activity: {
    readonly park_ref: string | null;
    readonly location_ref: string | null;
  }): string | null =>
    activity.park_ref === null
      ? activity.location_ref
      : (parkByRef.get(activity.park_ref)?.location_ref ?? activity.location_ref);
  const currentArea = areaOf(current);

  // Same area, different activity, cheapest first — an alternative the operator can accept.
  const candidates = catalogue.activities
    .filter((activity) => activity.ref !== current.ref)
    .filter((activity) => {
      const area = areaOf(activity);
      return area !== null && area === currentArea;
    })
    // Note: an activity inside the same park IS a valid alternative — the demo replaces a flooded
    // game drive with the Lake Ihema boat trip, both in Akagera. What is excluded is the activity
    // that is unavailable, not its park.
    .sort((a, b) => a.price_usd_per_person - b.price_usd_per_person);

  const chosen =
    input.activity_ref === undefined
      ? (candidates[0] ?? null)
      : (catalogue.activities.find((activity) => activity.ref === input.activity_ref) ?? null);
  if (chosen === null) {
    return fail('unavailable', 'No alternative activity in the same area.', {
      closedActivityRef: current.ref,
      areaRef: currentArea,
    });
  }

  const patch = { activity_ref: chosen.ref };
  const order = await context.writer.appendOrder({
    runId: context.runId,
    agent: 'trip_monitor',
    op: 'update',
    tableAlias: 'trip_steps',
    targetRef: step.ref,
    patch,
    reason:
      input.reason ??
      `${current.name} is unavailable; replaced by ${chosen.name} in the same area.`,
    risk: classifyRisk({ op: 'update', tableAlias: 'trip_steps', patch }),
  });

  return succeed({
    stepRef: step.ref,
    closedActivity: {
      ref: current.ref,
      name: current.name,
      pricePerPersonCents: current.price_usd_per_person,
    },
    alternative: {
      ref: chosen.ref,
      name: chosen.name,
      pricePerPersonCents: chosen.price_usd_per_person,
    },
    orderRef: order.ref,
    // The price difference is Finance's job, never this agent's (R7).
    priceDifferenceNote: 'Ask Finance to compute the price difference on the quote.',
  });
}

/** Closes the incident when operational tools succeeded but the model omitted mark_incident_resolved. */
export async function autoResolveIncident(
  context: AgentContext,
  summary: string,
): Promise<{ readonly incidentRef: string; readonly resolutionSummary: string } | null> {
  const result = await markResolvedHandler({ resolution_summary: summary }, context);
  if (result.ok !== true) return null;
  return {
    incidentRef: String(result.output.incidentRef),
    resolutionSummary: String(result.output.resolutionSummary),
  };
}

async function markResolvedHandler(
  input: { incident_ref?: string | undefined; resolution_summary: string },
  context: AgentContext,
) {
  const incidentRef = input.incident_ref ?? readIncidentFact(context);
  if (incidentRef === null) {
    return fail('invalid_state', 'No incident in this run: nothing to resolve.');
  }
  const incident = await readOne(context.replica, 'incidents', incidentRef);
  if (incident === null) return fail('not_found', `Unknown incident ${incidentRef}.`);

  const order = await context.writer.appendOrder({
    runId: context.runId,
    agent: 'trip_monitor',
    op: 'update',
    tableAlias: 'incidents',
    targetRef: incident.ref,
    patch: { status: 'resolved', resolution_summary: input.resolution_summary },
    reason: 'Incident handled by the Trip Monitor.',
    risk: 'low',
  });

  await context.events.emit(
    makeEventOf(context, {
      type: 'incident_resolved',
      incidentRef: incident.ref,
      status: 'resolved',
      resolutionSummary: input.resolution_summary,
    }),
  );

  return succeed({
    incidentRef: incident.ref,
    status: 'resolved',
    orderRef: order.ref,
    resolutionSummary: input.resolution_summary,
  });
}

async function escalateHandler(
  input: { incident_ref?: string | undefined; reason: string },
  context: AgentContext,
) {
  const incidentRef = input.incident_ref ?? readIncidentFact(context);
  if (incidentRef === null) return fail('invalid_state', 'No incident in this run to escalate.');
  const incident = await readOne(context.replica, 'incidents', incidentRef);
  if (incident === null) return fail('not_found', `Unknown incident ${incidentRef}.`);

  const order = await context.writer.appendOrder({
    runId: context.runId,
    agent: 'trip_monitor',
    op: 'update',
    tableAlias: 'incidents',
    targetRef: incident.ref,
    patch: { status: 'needs_operator', resolution_summary: input.reason },
    reason: 'The Trip Monitor cannot resolve this incident alone.',
    risk: 'high',
  });

  await context.events.emit(
    makeEventOf(context, {
      type: 'notification',
      level: 'error',
      title: 'Incident needs the operator',
      body: input.reason,
      audience: 'operator',
    }),
  );

  return succeed({
    incidentRef: incident.ref,
    status: 'needs_operator',
    orderRef: order.ref,
    reason: input.reason,
  });
}

/** The incident ref the orchestrator put in the run facts, when there is one. */
function readIncidentFact(context: AgentContext): string | null {
  const value = context.facts?.['incident_ref'];
  return typeof value === 'string' ? value : null;
}

/** `notification` / `incident_resolved` envelope helper. */
function makeEventOf(
  context: AgentContext,
  input:
    | {
        type: 'notification';
        level: 'info' | 'warning' | 'error';
        title: string;
        body: string;
        audience: 'operator' | 'tourist';
      }
    | {
        type: 'incident_resolved';
        incidentRef: string;
        status: 'resolved' | 'needs_operator';
        resolutionSummary: string;
      },
) {
  const base = { id: newRawRef('evt'), ts: context.clock.nowIso(), room: context.room };
  if (input.type === 'notification') {
    return makeEvent({
      ...base,
      type: 'notification',
      data: {
        level: input.level,
        title: input.title,
        body: input.body,
        audience: input.audience,
        ...(context.tripRef === null ? {} : { tripRef: context.tripRef }),
      },
    });
  }
  return makeEvent({
    ...base,
    type: 'incident_resolved',
    data: {
      tripRef: context.tripRef ?? '',
      incidentRef: input.incidentRef,
      status: input.status,
      resolutionSummary: input.resolutionSummary,
    },
  });
}

/* ------------------------------------------------------------------------- */
/* The toolset                                                               */
/* ------------------------------------------------------------------------- */

export const tripMonitorTools: readonly ToolSpec[] = [
  defineTool({
    name: 'get_trip_schedule',
    description:
      "The trip's steps with their assigned vehicle, driver and guide, plus any open incident. Call this first, always.",
    schema: scheduleInput,
    handler: getScheduleHandler,
  }),
  defineTool({
    name: 'shift_transfer',
    description:
      'Moves a transfer to a new start time (or by a delay) and recomputes its end. Returns the driver and vehicle it was assigned to, so you can check whether they are still free.',
    schema: shiftTransferInput,
    handler: shiftTransferHandler,
  }),
  defineTool({
    name: 'find_free_driver',
    description: 'A driver with no booking over the given dates or time window.',
    schema: findFreeInput,
    handler: (input, context) => findFreeResourceHandler(input, context, 'driver'),
  }),
  defineTool({
    name: 'find_free_vehicle',
    description: 'A vehicle that seats the party and has no booking over the given window.',
    schema: findFreeInput,
    handler: (input, context) => findFreeResourceHandler(input, context, 'vehicle'),
  }),
  defineTool({
    name: 'reassign_driver',
    description: 'Assigns a driver to the given trip steps, as orders, and records the hold.',
    schema: reassignInput,
    handler: (input, context) => reassignHandler(input, context, 'driver'),
  }),
  defineTool({
    name: 'reassign_vehicle',
    description: 'Assigns a vehicle to the given trip steps, as orders, and records the hold.',
    schema: reassignInput,
    handler: (input, context) => reassignHandler(input, context, 'vehicle'),
  }),
  defineTool({
    name: 'notify_hotel',
    description:
      'Tells a partner hotel about a change (a late arrival). The message is simulated: it is shown to the operator, never actually sent.',
    schema: notifyHotelInput,
    handler: notifyHotelHandler,
  }),
  defineTool({
    name: 'notify_tourist',
    description: 'Pushes a short message to the tourist, in their language.',
    schema: notifyTouristInput,
    handler: notifyTouristHandler,
  }),
  defineTool({
    name: 'propose_alternative_activity',
    description:
      'Replaces an unavailable activity with one in the same area, cheapest first. Never computes a price difference: Finance does that.',
    schema: proposeAlternativeInput,
    handler: proposeAlternativeHandler,
  }),
  defineTool({
    name: 'mark_incident_resolved',
    description: 'Closes the incident with a summary of each decision.',
    schema: resolveInput,
    handler: markResolvedHandler,
  }),
  defineTool({
    name: 'escalate_to_operator',
    description: 'Hands the incident to a human when no automatic fix fits.',
    schema: escalateInput,
    handler: escalateHandler,
  }),
];
