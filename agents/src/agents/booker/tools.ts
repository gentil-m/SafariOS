/**
 * Booker tools (prompt.md §10, agent 2).
 *
 * After the deposit, the Booker holds and assigns everything the itinerary needs **without double
 * booking**. Three rules are structural here, not prompt-level:
 *  - every hold calls a deterministic availability check first, and refuses with the reason;
 *  - a hold is a **new `bookings` row** (`status: "held"`), never an update;
 *  - assigning a vehicle/driver/guide to a trip step is an **order** on `trip_steps`, because it
 *    changes an existing row (R4).
 */
import {
  type BookingRow,
  type BookingStatus,
  classifyRisk,
  newBookingRef,
  newIncidentRef,
} from '@safarios/shared';
import { z } from 'zod';
import { readTable } from '../../data/rows';
import {
  coversDay,
  findFreeDriver,
  findFreeGuide,
  findFreeVehicle,
  liveBookingsOf,
  permitAvailability,
  roomsAvailability,
  tripStepsOf,
} from '../../domain/availability';
import { loadCatalogue, loadTrip } from '../../domain/catalogue';
import { fail, succeed } from '../../errors';
import type { AgentContext } from '../../ports';
import { addDays, kigaliDate } from '../../time';
import { defineTool, type ToolSpec } from '../../tools/define';
import {
  BOOKING_INVENTORY_FACT_KEY,
  bookingInventoryFromFacts,
  buildBookingInventory,
} from './inventory';

const getBookingPlanInput = z.object({}).strict();

function knownRefsForKind(
  catalogue: Awaited<ReturnType<typeof loadCatalogue>>,
  kind: 'room' | 'permit' | 'vehicle' | 'driver' | 'guide',
): readonly string[] {
  switch (kind) {
    case 'room':
      return catalogue.accommodations.map((row) => row.ref);
    case 'permit':
      return catalogue.permitTypes.map((row) => row.ref);
    case 'vehicle':
      return catalogue.vehicles.map((row) => row.ref);
    case 'driver':
      return catalogue.drivers.map((row) => row.ref);
    case 'guide':
      return catalogue.guides.map((row) => row.ref);
  }
}

/* ------------------------------------------------------------------------- */
/* Schemas                                                                   */
/* ------------------------------------------------------------------------- */

const availabilityInput = z
  .object({
    kind: z
      .enum(['room', 'permit', 'vehicle', 'driver', 'guide'])
      .describe('What to check availability for.'),
    resource_ref: z
      .string()
      .min(1)
      .optional()
      .describe('Ref of the resource. Omit to list every free resource of that kind.'),
    date_from: z.string().min(10).describe('First day, YYYY-MM-DD.'),
    date_to: z.string().min(10).optional().describe('Last day inclusive; defaults to date_from.'),
    qty: z.number().int().min(1).max(30).default(1).describe('Rooms, permits or travellers.'),
  })
  .strict();

const holdRoomInput = z
  .object({
    accommodation_ref: z.string().min(1),
    date_from: z.string().min(10),
    date_to: z.string().min(10).optional(),
    rooms: z.number().int().min(1).max(20),
  })
  .strict();

const holdPermitInput = z
  .object({
    permit_type_ref: z.string().min(1),
    date: z.string().min(10),
    qty: z.number().int().min(1).max(30),
  })
  .strict();

const assignInput = z
  .object({
    resource_ref: z
      .string()
      .min(1)
      .optional()
      .describe('Vehicle, driver or guide ref. Omit to pick the first free one.'),
    step_refs: z
      .array(z.string().min(1))
      .min(1)
      .max(60)
      .optional()
      .describe('Trip steps to assign. Omit to assign every step of the trip in range.'),
  })
  .strict();

const releaseInput = z
  .object({
    booking_ref: z.string().min(1).describe('The hold to release.'),
    reason: z.string().max(500).optional().describe('Why it is released.'),
  })
  .strict();

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/** The trip's date range, from its steps (the itinerary is the source, not the row). */
async function tripDateRange(
  context: AgentContext,
  tripRef: string,
): Promise<{ from: string; to: string; stepRefs: string[] } | null> {
  const steps = tripStepsOf(
    (await readTable(context.replica, 'trip_steps', { filter: { trip_ref: tripRef } })).rows,
    tripRef,
  );
  if (steps.length === 0) return null;
  const dates: string[] = [];
  for (const step of steps) {
    if (step.start_at !== null) dates.push(kigaliDate(step.start_at));
    if (step.end_at !== null) dates.push(kigaliDate(step.end_at));
  }
  if (dates.length === 0) return null;
  const sorted = [...dates].sort();
  return {
    from: sorted[0] as string,
    to: sorted[sorted.length - 1] as string,
    stepRefs: steps.map((step) => step.ref),
  };
}

/** Every day a range touches (inclusive). */
/** One hotel stay: `dateToExclusive` is checkout (check-in + nights). */
function contiguousHotelStay(
  nights: readonly { readonly date: string; readonly accommodation_ref: string }[],
  accommodationRef: string,
  requestedFrom: string,
  requestedToExclusive: string | undefined,
): { readonly dateFrom: string; readonly dateToExclusive: string } {
  const dates = nights
    .filter((night) => night.accommodation_ref === accommodationRef)
    .map((night) => night.date)
    .sort();
  if (dates.length === 0) {
    return {
      dateFrom: requestedFrom,
      dateToExclusive: requestedToExclusive ?? addDays(requestedFrom, 1),
    };
  }
  let anchor = dates.includes(requestedFrom) ? requestedFrom : (dates[0] ?? requestedFrom);
  let end = anchor;
  const startIndex = dates.indexOf(anchor);
  for (let index = Math.max(0, startIndex); index < dates.length; index += 1) {
    const date = dates[index];
    if (date === undefined) break;
    if (index > startIndex && date !== addDays(dates[index - 1]!, 1)) break;
    end = date;
  }
  const fromPlan = { dateFrom: anchor, dateToExclusive: addDays(end, 1) };
  if (requestedToExclusive !== undefined && requestedToExclusive > fromPlan.dateToExclusive) {
    return { dateFrom: requestedFrom, dateToExclusive: requestedToExclusive };
  }
  return fromPlan;
}

function daysOfRange(from: string, to: string): string[] {
  const out: string[] = [];
  let cursor = from;
  let guard = 0;
  while (cursor <= to && guard < 120) {
    out.push(cursor);
    cursor = addDays(cursor, 1);
    guard += 1;
  }
  return out;
}

/** Creates a `held` booking row and returns it. */
async function holdBooking(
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
    status?: BookingStatus;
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
    status: input.status ?? 'held',
    partner_cost_usd: input.partnerCostCents as BookingRow['partner_cost_usd'],
    commission_usd: input.commissionCents as BookingRow['commission_usd'],
  };
  await context.writer.appendRecord('bookings', row as unknown as Record<string, unknown>);
  return row;
}

/* ------------------------------------------------------------------------- */
/* Handlers                                                                  */
/* ------------------------------------------------------------------------- */

async function checkAvailabilityHandler(
  input: {
    kind: 'room' | 'permit' | 'vehicle' | 'driver' | 'guide';
    resource_ref?: string | undefined;
    date_from: string;
    date_to?: string | undefined;
    qty: number;
  },
  context: AgentContext,
) {
  const tripRef = context.tripRef;
  if (tripRef === null) return fail('invalid_state', 'No trip in this run.');
  const to = input.date_to ?? input.date_from;
  const days = daysOfRange(input.date_from, to);
  const catalogue = await loadCatalogue(context);

  if (input.kind === 'room') {
    if (input.resource_ref !== undefined) {
      const exact = catalogue.accommodations.find((row) => row.ref === input.resource_ref);
      if (exact === undefined) {
        return fail('not_found', `Unknown accommodation ${input.resource_ref}.`, {
          known_accommodation_refs: [...knownRefsForKind(catalogue, 'room')],
        });
      }
    }
    const candidates = catalogue.accommodations.filter(
      (row) => input.resource_ref === undefined || row.ref === input.resource_ref,
    );
    if (candidates.length === 0) {
      return fail('not_found', 'No such accommodation.', {
        known_accommodation_refs: [...knownRefsForKind(catalogue, 'room')],
      });
    }
    // A stay consumes each night but not the checkout day.
    const nights = daysOfRange(input.date_from, addDays(to, -1));
    const report = candidates.map((accommodation) => {
      const checks = nights.map((date) =>
        roomsAvailability({
          accommodation,
          bookings: catalogue.bookings,
          date,
          requested: input.qty,
          excludeTripRef: tripRef,
        }),
      );
      const minAvailable = checks.reduce(
        (min, check) => Math.min(min, check.available),
        accommodation.rooms_total,
      );
      return {
        resourceRef: accommodation.ref,
        name: accommodation.name,
        tier: accommodation.tier,
        pricePerNightCents: accommodation.price_per_night_usd,
        available: checks.every((check) => check.ok),
        availableRooms: minAvailable,
        roomsTotal: accommodation.rooms_total,
      };
    });
    return succeed({
      kind: 'room',
      dateFrom: input.date_from,
      dateTo: to,
      nights,
      rooms: input.qty,
      report,
    });
  }

  if (input.kind === 'permit') {
    const permitType =
      catalogue.permitTypes.find((row) => row.ref === input.resource_ref) ??
      catalogue.permitTypes[0] ??
      null;
    if (permitType === null) return fail('not_found', 'There is no permit type configured.');
    const check = permitAvailability(
      catalogue.permitAvailability,
      permitType.ref,
      input.date_from,
      input.qty,
    );
    return succeed({
      kind: 'permit',
      dateFrom: input.date_from,
      dateTo: input.date_from,
      permitType: { ref: permitType.ref, name: permitType.name, minAge: permitType.min_age },
      available: check.ok,
      availableQty: check.available,
      reason: check.reason,
    });
  }

  // Vehicle / driver / guide: one shared shape, so the three branches cannot diverge.
  const free = await freeResourceOf(context, catalogue, input.kind, days, input.qty, tripRef);
  if (free === null && input.resource_ref === undefined) {
    return fail('unavailable', `No free ${input.kind} on those dates.`, { dates: days });
  }
  const chosen =
    input.resource_ref === undefined
      ? free
      : await namedResource(context, catalogue, input.kind, input.resource_ref, days, tripRef);
  if (chosen === null) {
    const ref = input.resource_ref ?? '';
    return fail('not_found', `Unknown ${input.kind} ${ref}.`.trim(), {
      [`known_${input.kind}_refs`]: [...knownRefsForKind(catalogue, input.kind)],
    });
  }
  return succeed({
    kind: input.kind,
    dateFrom: input.date_from,
    dateTo: to,
    dates: days,
    resourceRef: chosen.ref,
    label: chosen.label,
    available: chosen.available,
    reason: chosen.reason,
  });
}

/** One resource family resolved to `{ ref, label, available, reason }`. */
interface ResourceView {
  readonly ref: string;
  readonly label: string;
  readonly available: boolean;
  readonly reason: string | null;
}

/** The first free resource of a family, with a readable label. */
async function freeResourceOf(
  context: AgentContext,
  catalogue: Awaited<ReturnType<typeof loadCatalogue>>,
  kind: 'vehicle' | 'driver' | 'guide',
  days: readonly string[],
  pax: number,
  tripRef: string,
): Promise<ResourceView | null> {
  void context;
  if (kind === 'vehicle') {
    const vehicle = findFreeVehicle({
      vehicles: catalogue.vehicles,
      bookings: catalogue.bookings,
      steps: catalogue.steps,
      dates: days,
      pax,
      ownTripRef: tripRef,
    });
    return vehicle === null
      ? null
      : {
          ref: vehicle.ref,
          label: `${vehicle.plate} ${vehicle.model}`,
          available: true,
          reason: null,
        };
  }
  if (kind === 'driver') {
    const driver = findFreeDriver({
      drivers: catalogue.drivers,
      bookings: catalogue.bookings,
      steps: catalogue.steps,
      dates: days,
      ownTripRef: tripRef,
    });
    return driver === null
      ? null
      : { ref: driver.ref, label: driver.name, available: true, reason: null };
  }
  const guide = findFreeGuide({
    guides: catalogue.guides,
    bookings: catalogue.bookings,
    steps: catalogue.steps,
    dates: days,
    ownTripRef: tripRef,
  });
  return guide === null
    ? null
    : { ref: guide.ref, label: guide.name, available: true, reason: null };
}

/** One named resource, with whether it is actually free (and why not). */
async function namedResource(
  context: AgentContext,
  catalogue: Awaited<ReturnType<typeof loadCatalogue>>,
  kind: 'vehicle' | 'driver' | 'guide',
  resourceRef: string,
  days: readonly string[],
  tripRef: string,
): Promise<ResourceView | null> {
  const row =
    kind === 'vehicle'
      ? catalogue.vehicles.find((entry) => entry.ref === resourceRef)
      : kind === 'driver'
        ? catalogue.drivers.find((entry) => entry.ref === resourceRef)
        : catalogue.guides.find((entry) => entry.ref === resourceRef);
  if (row === undefined) return null;

  const label =
    'plate' in row ? `${row.plate} ${row.model}` : 'name' in row ? row.name : resourceRef;
  const free = await confirmFree(context, kind, resourceRef, days, tripRef);
  const statusOk = row.status === 'available';
  return {
    ref: resourceRef,
    label,
    available: free && statusOk,
    reason: !statusOk ? `status is ${row.status}` : free ? null : 'already booked on those dates',
  };
}

async function holdRoomHandler(
  input: {
    accommodation_ref: string;
    date_from: string;
    date_to?: string | undefined;
    rooms: number;
  },
  context: AgentContext,
) {
  const tripRef = context.tripRef;
  if (tripRef === null) return fail('invalid_state', 'No trip in this run.');
  const catalogue = await loadCatalogue(context);
  const accommodation = catalogue.accommodations.find((row) => row.ref === input.accommodation_ref);
  if (accommodation === undefined) {
    return fail('not_found', `Unknown accommodation ${input.accommodation_ref}.`, {
      known_accommodation_refs: catalogue.accommodations.map((row) => row.ref),
    });
  }

  const plan = (await buildBookingInventory(context)) ?? bookingInventoryFromFacts(context.facts);
  const stay = contiguousHotelStay(
    plan?.nights ?? [],
    accommodation.ref,
    input.date_from,
    input.date_to,
  );
  let dateFrom = stay.dateFrom;
  let dateTo = stay.dateToExclusive;
  if (plan !== null) {
    for (const night of plan.nights) {
      if (night.accommodation_ref === accommodation.ref) continue;
      const otherFrom = night.date;
      const otherTo = addDays(night.date, 1);
      if (dateFrom < otherTo && otherFrom < dateTo) {
        const nightForHotel = plan.nights.find((entry) => entry.accommodation_ref === accommodation.ref);
        return fail(
          'invalid_arguments',
          `These dates overlap another night of this trip (${night.accommodation_name}, ${otherFrom} → ${otherTo}). Hold only ${accommodation.name} for ${nightForHotel?.date ?? stay.dateFrom} (checkout ${stay.dateToExclusive}).`,
          {
            requested: { date_from: input.date_from, date_to: input.date_to ?? null },
            suggested_hold: nightForHotel
              ? {
                  accommodation_ref: nightForHotel.accommodation_ref,
                  date_from: nightForHotel.date,
                  date_to: addDays(nightForHotel.date, 1),
                  rooms: nightForHotel.rooms,
                }
              : { date_from: stay.dateFrom, date_to: stay.dateToExclusive },
            other_nights: plan.nights.map((entry) => ({
              accommodation_ref: entry.accommodation_ref,
              accommodation_name: entry.accommodation_name,
              date: entry.date,
              hold: { date_from: entry.date, date_to: addDays(entry.date, 1) },
            })),
          },
        );
      }
    }
  }

  // `date_to` is the checkout day; omitted means a one-night stay.
  const to = dateTo;
  const nights = daysOfRange(dateFrom, addDays(to, -1));

  // Idempotent: a hold already made by this trip for those nights is returned, not duplicated.
  const existing = liveBookingsOf(catalogue.bookings, 'room')
    .filter((booking) => booking.trip_ref === tripRef)
    .find(
      (booking) =>
        booking.resource_ref === accommodation.ref &&
        booking.date_from === dateFrom &&
        booking.qty === input.rooms,
    );
  if (existing !== undefined) {
    return succeed({
      bookingRef: existing.ref,
      accommodationRef: accommodation.ref,
      dateFrom: existing.date_from,
      dateTo: existing.date_to,
      rooms: existing.qty,
      status: existing.status,
      deduplicated: true,
    });
  }

  for (const date of nights) {
    const check = roomsAvailability({
      accommodation,
      bookings: catalogue.bookings,
      date,
      requested: input.rooms,
      excludeTripRef: tripRef,
    });
    if (!check.ok) {
      return fail(
        'unavailable',
        `${accommodation.name} has ${String(check.available)} room(s) left on ${date}, ${String(input.rooms)} needed.`,
        { accommodationRef: accommodation.ref, date, available: check.available },
      );
    }
  }

  const nightCount = Math.max(1, nights.length);
  const partnerCost = accommodation.price_per_night_usd * input.rooms * nightCount;
  const commission = Math.round((partnerCost * accommodation.commission_pct) / 100);
  const booking = await holdBooking(context, {
    tripRef,
    kind: 'room',
    resourceRef: accommodation.ref,
    dateFrom,
    dateTo: to,
    qty: input.rooms,
    partnerCostCents: partnerCost,
    commissionCents: commission,
  });

  return succeed({
    bookingRef: booking.ref,
    accommodationRef: accommodation.ref,
    accommodationName: accommodation.name,
    dateFrom: booking.date_from,
    dateTo: booking.date_to,
    rooms: booking.qty,
    status: booking.status,
    partnerCostCents: booking.partner_cost_usd,
    commissionCents: booking.commission_usd,
    deduplicated: false,
  });
}

async function holdPermitHandler(
  input: { permit_type_ref: string; date: string; qty: number },
  context: AgentContext,
) {
  const tripRef = context.tripRef;
  if (tripRef === null) return fail('invalid_state', 'No trip in this run.');
  const catalogue = await loadCatalogue(context);
  const permitType = catalogue.permitTypes.find((row) => row.ref === input.permit_type_ref);
  if (permitType === undefined) {
    return fail('not_found', `Unknown permit type ${input.permit_type_ref}.`);
  }

  const existing = liveBookingsOf(catalogue.bookings, 'permit')
    .filter((booking) => booking.trip_ref === tripRef)
    .find(
      (booking) =>
        booking.resource_ref === permitType.ref &&
        booking.date_from === input.date &&
        booking.qty === input.qty,
    );
  if (existing !== undefined) {
    return succeed({
      bookingRef: existing.ref,
      permitTypeRef: permitType.ref,
      date: existing.date_from,
      qty: existing.qty,
      status: existing.status,
      deduplicated: true,
    });
  }

  const check = permitAvailability(
    catalogue.permitAvailability,
    permitType.ref,
    input.date,
    input.qty,
  );
  if (!check.ok) {
    return fail(
      'unavailable',
      check.reason === 'no_inventory_row'
        ? `No ${permitType.name} inventory is published for ${input.date}.`
        : `Only ${String(check.available)} ${permitType.name} permit(s) left on ${input.date}, ${String(input.qty)} needed.`,
      { permitTypeRef: permitType.ref, date: input.date, available: check.available },
    );
  }

  const partnerCost = permitType.price_usd_foreign * input.qty;
  const booking = await holdBooking(context, {
    tripRef,
    kind: 'permit',
    resourceRef: permitType.ref,
    dateFrom: input.date,
    dateTo: input.date,
    qty: input.qty,
    partnerCostCents: partnerCost,
    commissionCents: 0,
  });

  // Also ask the operator page to move the day's `held` count: inventory is an operator row.
  // The order addresses the inventory row by `permit_type_ref` (its own key), never by a Workpeg
  // row id we cannot know (R4, `via.key`).
  const inventoryRef = await permitInventoryRowRef(context, permitType.ref, input.date);
  if (inventoryRef !== null) {
    await context.writer.appendOrder({
      runId: context.runId,
      agent: 'booker',
      op: 'update',
      tableAlias: 'permit_inventory',
      targetRef: inventoryRef,
      patch: { held: check.held + input.qty },
      reason: `Hold ${String(input.qty)} ${permitType.name} permit(s) for trip ${tripRef}.`,
      risk: 'low',
    });
  }

  return succeed({
    bookingRef: booking.ref,
    permitTypeRef: permitType.ref,
    permitName: permitType.name,
    date: booking.date_from,
    qty: booking.qty,
    status: booking.status,
    partnerCostCents: booking.partner_cost_usd,
    deduplicated: false,
  });
}

/** Resolves the `pin_…` inventory row for one permit type and day (never the `pmt_…` type ref). */
async function permitInventoryRowRef(
  context: AgentContext,
  permitTypeRef: string,
  date: string,
): Promise<string | null> {
  const inventory = await readTable(context.replica, 'permit_inventory', {
    filter: { permit_type_ref: permitTypeRef, date },
  });
  const row = inventory.rows[0];
  return row === undefined ? null : row.ref;
}

/** Assigns a vehicle, driver or guide to the trip's steps — as orders, never as direct writes. */
async function assignHandler(
  input: { resource_ref?: string | undefined; step_refs?: string[] | undefined },
  context: AgentContext,
  kind: 'vehicle' | 'driver' | 'guide',
) {
  const tripRef = context.tripRef;
  if (tripRef === null) return fail('invalid_state', 'No trip in this run.');

  const catalogue = await loadCatalogue(context);
  const range = await tripDateRange(context, tripRef);
  if (range === null) return fail('invalid_state', 'This trip has no scheduled steps yet.');

  // Only the steps that need this kind of resource: a night needs none of them.
  const steps = tripStepsOf(
    (await readTable(context.replica, 'trip_steps', { filter: { trip_ref: tripRef } })).rows,
    tripRef,
  ).filter((step) => (kind === 'guide' ? step.kind === 'activity' : step.kind !== 'night'));
  const requested = input.step_refs ?? [];
  const validRefs = new Set(steps.map((step) => step.ref));
  const invented =
    requested.length > 0
      ? requested.filter((ref) => !validRefs.has(ref) && !ref.startsWith('trp_'))
      : [];
  if (invented.length > 0) {
    return fail('invalid_arguments', 'One or more step_refs are not on this trip.', {
      invalid_step_refs: invented,
      valid_step_refs: steps.map((step) => step.ref),
      step_kinds: steps.map((step) => ({ ref: step.ref, kind: step.kind, day: step.day })),
    });
  }
  let targets = steps.filter(
    (step) => input.step_refs === undefined || requested.includes(step.ref),
  );
  if (targets.length === 0) {
    if (requested.includes(tripRef) || requested.some((ref) => ref.startsWith('trp_'))) {
      targets = steps.filter((step) => step.kind !== 'night');
    }
  }
  if (targets.length === 0) {
    const looksLikeTrajet = requested.some((ref) => ref.startsWith('trj_'));
    const looksLikeStepTypo = requested.some((ref) => ref.startsWith('trs_'));
    return fail(
      'invalid_arguments',
      looksLikeTrajet
        ? 'Use trip step refs (stp_…), not transfer/trajet refs (trj_…).'
        : looksLikeStepTypo
          ? 'Use trip step refs (stp_…), not trs_….'
          : 'No step of this trip matches those refs.',
      {
        requested_step_refs: requested,
        available_step_refs: steps.map((step) => step.ref),
        step_kinds: steps.map((step) => ({ ref: step.ref, kind: step.kind })),
      },
    );
  }

  const days = daysOfRange(range.from, range.to);
  const pax = await tripPax(context, tripRef);

  if (kind === 'vehicle') {
    const vehicle =
      input.resource_ref === undefined
        ? findFreeVehicle({
            vehicles: catalogue.vehicles,
            bookings: catalogue.bookings,
            steps: catalogue.steps,
            dates: days,
            pax,
            ownTripRef: tripRef,
          })
        : (catalogue.vehicles.find((row) => row.ref === input.resource_ref) ?? null);
    if (vehicle === null) {
      return fail('unavailable', 'No free vehicle for this trip on its dates.', { dates: days });
    }
    const available = await confirmFree(context, 'vehicle', vehicle.ref, days, tripRef);
    if (!available) {
      return fail('conflict', `${vehicle.plate} is already booked on those dates.`);
    }
    const orders = await orderPatch(
      context,
      targets.map((step) => step.ref),
      {
        vehicle_ref: vehicle.ref,
      },
      `Assign vehicle ${vehicle.plate} to the trip.`,
    );
    await holdBooking(context, {
      tripRef,
      kind: 'vehicle',
      resourceRef: vehicle.ref,
      dateFrom: range.from,
      dateTo: range.to,
      qty: 1,
      partnerCostCents: 0,
      commissionCents: 0,
    });
    return succeed({
      kind,
      resourceRef: vehicle.ref,
      label: `${vehicle.plate} ${vehicle.model}`,
      stepRefs: targets.map((step) => step.ref),
      orders,
    });
  }

  if (kind === 'driver') {
    const driver =
      input.resource_ref === undefined
        ? findFreeDriver({
            drivers: catalogue.drivers,
            bookings: catalogue.bookings,
            steps: catalogue.steps,
            dates: days,
            ownTripRef: tripRef,
          })
        : (catalogue.drivers.find((row) => row.ref === input.resource_ref) ?? null);
    if (driver === null)
      return fail('unavailable', 'No free driver for this trip.', { dates: days });
    const available = await confirmFree(context, 'driver', driver.ref, days, tripRef);
    if (!available) return fail('conflict', `${driver.name} is already booked on those dates.`);
    const orders = await orderPatch(
      context,
      targets.map((step) => step.ref),
      {
        driver_ref: driver.ref,
      },
      `Assign driver ${driver.name} to the trip.`,
    );
    await holdBooking(context, {
      tripRef,
      kind: 'driver',
      resourceRef: driver.ref,
      dateFrom: range.from,
      dateTo: range.to,
      qty: 1,
      partnerCostCents: 0,
      commissionCents: 0,
    });
    return succeed({
      kind,
      resourceRef: driver.ref,
      label: driver.name,
      stepRefs: targets.map((step) => step.ref),
      orders,
    });
  }

  const guide =
    input.resource_ref === undefined
      ? findFreeGuide({
          guides: catalogue.guides,
          bookings: catalogue.bookings,
          steps: catalogue.steps,
          dates: days,
          ownTripRef: tripRef,
        })
      : (catalogue.guides.find((row) => row.ref === input.resource_ref) ?? null);
  if (guide === null) return fail('unavailable', 'No free guide for this trip.', { dates: days });
  const available = await confirmFree(context, 'guide', guide.ref, days, tripRef);
  if (!available) return fail('conflict', `${guide.name} is already booked on those dates.`);
  const orders = await orderPatch(
    context,
    targets.map((step) => step.ref),
    {
      guide_ref: guide.ref,
    },
    `Assign guide ${guide.name} to the activity steps.`,
  );
  await holdBooking(context, {
    tripRef,
    kind: 'guide',
    resourceRef: guide.ref,
    dateFrom: range.from,
    dateTo: range.to,
    qty: 1,
    partnerCostCents: guide.daily_rate_usd,
    commissionCents: 0,
  });
  return succeed({
    kind,
    resourceRef: guide.ref,
    label: guide.name,
    stepRefs: targets.map((step) => step.ref),
    orders,
  });
}

/** Re-checks a specific resource against the live bookings, ignoring its own trip. */
async function confirmFree(
  context: AgentContext,
  kind: 'vehicle' | 'driver' | 'guide',
  resourceRef: string,
  days: readonly string[],
  ownTripRef: string,
): Promise<boolean> {
  const bookings = liveBookingsOf((await readTable(context.replica, 'bookings')).rows, kind)
    .filter((booking) => booking.resource_ref === resourceRef)
    .filter((booking) => booking.trip_ref !== ownTripRef);
  return bookings.every((booking) => days.every((date) => !coversDay(booking, date)));
}

/** One order per target step, all with the same patch. */
async function orderPatch(
  context: AgentContext,
  stepRefs: readonly string[],
  patch: Record<string, unknown>,
  reason: string,
) {
  const orders: { orderRef: string; targetRef: string }[] = [];
  for (const stepRef of stepRefs) {
    const order = await context.writer.appendOrder({
      runId: context.runId,
      agent: 'booker',
      op: 'update',
      tableAlias: 'trip_steps',
      targetRef: stepRef,
      patch,
      reason,
      risk: classifyRisk({ op: 'update', tableAlias: 'trip_steps', patch }),
    });
    orders.push({ orderRef: order.ref, targetRef: stepRef });
  }
  return orders;
}

async function tripPax(context: AgentContext, tripRef: string): Promise<number> {
  const bundle = await loadTrip(context, tripRef);
  return bundle?.trip.pax ?? 2;
}

async function releaseHoldHandler(
  input: { booking_ref: string; reason?: string | undefined },
  context: AgentContext,
) {
  const bookings = await readTable(context.replica, 'bookings', {
    filter: { ref: input.booking_ref },
  });
  const booking = bookings.rows[0];
  if (booking === undefined) return fail('not_found', `Unknown booking ${input.booking_ref}.`);
  if (booking.status === 'released') {
    return succeed({ bookingRef: booking.ref, status: 'released', deduplicated: true });
  }

  await context.writer.appendOrder({
    runId: context.runId,
    agent: 'booker',
    op: 'update',
    tableAlias: 'bookings',
    targetRef: booking.ref,
    patch: { status: 'released' },
    reason: input.reason ?? 'Hold released by the Booker.',
    risk: classifyRisk({ op: 'update', tableAlias: 'bookings', patch: { status: 'released' } }),
  });

  // A released permit frees its inventory slot, too.
  if (booking.kind === 'permit') {
    const catalogue = await loadCatalogue(context);
    const balance = catalogue.permitAvailability.find(
      (entry) => entry.permitTypeRef === booking.resource_ref && entry.date === booking.date_from,
    );
    if (balance !== undefined) {
      await context.writer.appendOrder({
        runId: context.runId,
        agent: 'booker',
        op: 'update',
        tableAlias: 'permit_inventory',
        targetRef: booking.resource_ref,
        patch: { held: Math.max(0, balance.held - booking.qty) },
        reason: `Release ${String(booking.qty)} permit(s) after a cancelled hold.`,
        risk: 'low',
      });
    }
  }

  return succeed({ bookingRef: booking.ref, status: 'released', deduplicated: false });
}

/** A fresh incident ref is never needed by the Booker; re-exported away to keep imports honest. */
void newIncidentRef;

/* ------------------------------------------------------------------------- */
/* The toolset                                                               */
/* ------------------------------------------------------------------------- */

async function getBookingPlanHandler(_input: Record<string, never>, context: AgentContext) {
  const fromFacts = bookingInventoryFromFacts(context.facts);
  const plan = fromFacts ?? (await buildBookingInventory(context));
  if (plan === null) {
    return fail(
      'invalid_state',
      `No booking plan: the trip needs a confirmed itinerary. Check run fact ${BOOKING_INVENTORY_FACT_KEY}.`,
    );
  }
  return succeed(plan);
}

export const bookerTools: readonly ToolSpec[] = [
  defineTool({
    name: 'get_booking_plan',
    description:
      'Lists every accommodation ref, permit and transfer resource this trip needs. Call this first; use only these refs in holds and assignments.',
    schema: getBookingPlanInput,
    handler: getBookingPlanHandler,
  }),
  defineTool({
    name: 'check_availability',
    description:
      'Checks rooms, permits, vehicles, drivers or guides for a date range before any hold. Always call it before holding or assigning.',
    schema: availabilityInput,
    handler: checkAvailabilityHandler,
  }),
  defineTool({
    name: 'hold_room',
    description:
      'Holds rooms at one hotel for a stay. Refuses when the hotel has fewer rooms left, and returns the existing hold instead of duplicating it.',
    schema: holdRoomInput,
    handler: holdRoomHandler,
  }),
  defineTool({
    name: 'hold_permit',
    description:
      'Holds RDB permits for a type on one date. Refuses when the daily quota is short, and asks the operator page to raise the inventory held count.',
    schema: holdPermitInput,
    handler: holdPermitHandler,
  }),
  defineTool({
    name: 'assign_vehicle',
    description:
      'Assigns a free vehicle to the trip transfer steps (as orders) and records the vehicle hold. Refuses a vehicle that is already booked.',
    schema: assignInput,
    handler: (input, context) => assignHandler(input, context, 'vehicle'),
  }),
  defineTool({
    name: 'assign_driver',
    description: 'Assigns a free driver to the trip steps (as orders) and records the driver hold.',
    schema: assignInput,
    handler: (input, context) => assignHandler(input, context, 'driver'),
  }),
  defineTool({
    name: 'assign_guide',
    description:
      'Assigns a free guide to the activity steps (as orders) and records the guide hold.',
    schema: assignInput,
    handler: (input, context) => assignHandler(input, context, 'guide'),
  }),
  defineTool({
    name: 'release_hold',
    description:
      'Releases a hold the trip no longer needs, and frees a permit inventory slot when relevant.',
    schema: releaseInput,
    handler: releaseHoldHandler,
  }),
];
