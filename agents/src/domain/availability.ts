/**
 * Availability rules shared by the Booker and the Trip Monitor (prompt.md §9 "Availability /
 * conflicts", §10).
 *
 * All of it is pure and takes rows in: the replica rows plus any holds the caller knows about.
 *
 * Two calendar conventions coexist in this codebase and both must be honoured:
 *  - a **multi-day hold** (`trips` → vehicle/driver/room) is `date_from` inclusive →
 *    `date_to` exclusive, the shape `shared/src/itinerary.ts` uses for occupancy;
 *  - a **single-day hold** (an RDB permit for the 7th, a guide day) is stored as a zero-length
 *    range `2026-12-07` → `2026-12-07`.
 * `coversDay` accepts both; `coversDate` (from `data/rows.ts`) implements the shared convention.
 */
import type {
  AccommodationRow,
  ActivityRow,
  BookingRow,
  DriverRow,
  GuideRow,
  ParkRow,
  PermitAvailability,
  PermitTypeRow,
  TripStepRow,
  VehicleRow,
} from '@safarios/shared';
import { coversDate, isLiveBooking } from '../data/rows';
import { addDays, addMinutes, epochMs, kigaliDate, overlaps } from '../time';

/* ------------------------------------------------------------------------- */
/* Days                                                                      */
/* ------------------------------------------------------------------------- */

/**
 * `true` when `date` falls inside a booking's calendar range.
 *
 * Bookings use two shapes in this codebase: a multi-day hold (`2026-12-05` → `2026-12-10`) and a
 * single-day hold stored as a zero-length range (`2026-12-07` → `2026-12-07`, used for permits and
 * guide days). Both must count, hence `date_to >= date` rather than `>`.
 */
export function coversDay(
  booking: Pick<BookingRow, 'date_from' | 'date_to'>,
  date: string,
): boolean {
  return booking.date_from <= date && booking.date_to >= date;
}

/** Days covered by a booking (empty for an inverted range). */
export function bookingDays(booking: Pick<BookingRow, 'date_from' | 'date_to'>): string[] {
  if (booking.date_from === booking.date_to) return [booking.date_from];
  return datesBetween(booking.date_from, addDays(booking.date_to, 1));
}

/** ISO dates strictly from `dateFrom` (inclusive) to `dateTo` (exclusive). */
export function datesBetween(startDate: string, endDateExclusive: string): string[] {
  const out: string[] = [];
  let cursor = Date.parse(`${startDate}T00:00:00.000Z`);
  const end = Date.parse(`${endDateExclusive}T00:00:00.000Z`);
  while (cursor < end) {
    out.push(new Date(cursor).toISOString().slice(0, 10));
    cursor += 86_400_000;
  }
  return out;
}

/** Live (non-released) bookings of one kind. */
export function liveBookingsOf(
  bookings: readonly BookingRow[],
  kind: BookingRow['kind'],
): BookingRow[] {
  return bookings.filter((booking) => booking.kind === kind && isLiveBooking(booking));
}

/* ------------------------------------------------------------------------- */
/* Permits                                                                   */
/* ------------------------------------------------------------------------- */

export interface PermitAvailabilityCheck {
  readonly permitTypeRef: string;
  readonly date: string;
  readonly requested: number;
  readonly total: number;
  readonly held: number;
  readonly sold: number;
  readonly available: number;
  readonly ok: boolean;
  /** Why it is not available, when the table has no row at all for that day. */
  readonly reason: 'no_inventory_row' | 'quota_exhausted' | null;
}

/** The shared permit-balance shape (`permit_inventory` projected to what validation needs). */
export type PermitInventoryLine = PermitAvailability;

/**
 * Permits left for one type on one day: `total - held - sold` from `permit_inventory`.
 * A missing inventory row means **zero** available: we never assume the partner releases quota.
 */
export function permitAvailability(
  inventory: readonly PermitInventoryLine[],
  permitTypeRef: string,
  date: string,
  requested: number,
): PermitAvailabilityCheck {
  const row = inventory.find((item) => item.permitTypeRef === permitTypeRef && item.date === date);
  if (row === undefined) {
    return {
      permitTypeRef,
      date,
      requested,
      total: 0,
      held: 0,
      sold: 0,
      available: 0,
      ok: false,
      reason: 'no_inventory_row',
    };
  }
  const available = Math.max(0, row.total - row.held - row.sold);
  return {
    permitTypeRef,
    date,
    requested,
    total: row.total,
    held: row.held,
    sold: row.sold,
    available,
    ok: requested <= available,
    reason: requested <= available ? null : 'quota_exhausted',
  };
}

/** Minimum-age check for a permit (gorillas: 15). `null` age → allowed. */
export function permitAgeOk(permitType: PermitTypeRow, minAgeInParty: number | null): boolean {
  if (minAgeInParty === null) return true;
  return minAgeInParty >= permitType.min_age;
}

/* ------------------------------------------------------------------------- */
/* Rooms                                                                     */
/* ------------------------------------------------------------------------- */

export interface RoomsAvailabilityCheck {
  readonly accommodationRef: string;
  readonly date: string;
  readonly requested: number;
  readonly roomsTotal: number;
  readonly alreadyHeld: number;
  readonly available: number;
  readonly ok: boolean;
}

/**
 * Rooms left at one hotel on one night, given the live bookings already known. `excludeTripRef`
 * lets a trip check its own hold without counting itself as competition.
 */
export function roomsAvailability(input: {
  readonly accommodation: AccommodationRow;
  readonly bookings: readonly BookingRow[];
  readonly date: string;
  readonly requested: number;
  readonly excludeTripRef?: string | null;
}): RoomsAvailabilityCheck {
  const alreadyHeld = input.bookings
    .filter((booking) => booking.kind === 'room' && isLiveBooking(booking))
    .filter((booking) => booking.resource_ref === input.accommodation.ref)
    .filter((booking) => input.excludeTripRef == null || booking.trip_ref !== input.excludeTripRef)
    .filter((booking) => coversDate(booking, input.date))
    .reduce((sum, booking) => sum + booking.qty, 0);
  const available = Math.max(0, input.accommodation.rooms_total - alreadyHeld);
  return {
    accommodationRef: input.accommodation.ref,
    date: input.date,
    requested: input.requested,
    roomsTotal: input.accommodation.rooms_total,
    alreadyHeld,
    available,
    ok: input.requested <= available,
  };
}

/**
 * Hotel with enough rooms for every night of the itinerary's range, preferring the cheapest that
 * fits the requested tier. Returns the first workable option, or `null`.
 */
export function pickAvailableAccommodation(input: {
  readonly candidates: readonly AccommodationRow[];
  readonly bookings: readonly BookingRow[];
  readonly nights: readonly string[];
  readonly rooms: number;
  readonly excludeTripRef?: string | null;
}): AccommodationRow | null {
  for (const candidate of input.candidates) {
    const fits = input.nights.every(
      (date) =>
        roomsAvailability({
          accommodation: candidate,
          bookings: input.bookings,
          date,
          requested: input.rooms,
          ...(input.excludeTripRef === undefined ? {} : { excludeTripRef: input.excludeTripRef }),
        }).ok,
    );
    if (fits) return candidate;
  }
  return null;
}

/* ------------------------------------------------------------------------- */
/* Vehicles, drivers, guides                                                 */
/* ------------------------------------------------------------------------- */

/** A resource's calendar: whole-day holds plus the exact windows of other trips' steps. */
export interface BusyWindow {
  readonly from: string;
  readonly to: string;
  /** `date` windows cover the whole day; `instant` windows are precise. */
  readonly kind: 'date' | 'instant';
  readonly tripRef: string;
}

/**
 * Every window in which a resource is busy, from two signals:
 *  - **bookings** (`held`/`confirmed`), which carry dates and therefore block whole days;
 *  - **trip steps of other trips**, which carry the exact `start_at`/`end_at` and are what makes a
 *    driver busy for a 13:00–19:00 transfer on an otherwise free day. The demo's first incident is
 *    exactly that case: the assigned driver takes a walk-in job after the original pickup time.
 *
 * `ownTripRef` is excluded throughout: a trip replanning itself must not see its own steps.
 */
export function busyWindowsFor(input: {
  readonly bookings: readonly BookingRow[];
  readonly steps: readonly TripStepRow[];
  readonly kind: 'vehicle' | 'driver' | 'guide';
  readonly resourceRef: string;
  readonly ownTripRef: string | null;
}): BusyWindow[] {
  const windows: BusyWindow[] = [];
  for (const booking of liveBookingsOf(input.bookings, input.kind)) {
    if (booking.resource_ref !== input.resourceRef) continue;
    if (input.ownTripRef !== null && booking.trip_ref === input.ownTripRef) continue;
    windows.push({
      from: booking.date_from,
      to: booking.date_to,
      kind: 'date',
      tripRef: booking.trip_ref,
    });
  }
  const column =
    input.kind === 'vehicle' ? 'vehicle_ref' : input.kind === 'driver' ? 'driver_ref' : 'guide_ref';
  for (const step of input.steps) {
    if (step[column] !== input.resourceRef) continue;
    if (step.start_at === null) continue;
    if (step.status === 'cancelled') continue;
    if (input.ownTripRef !== null && step.trip_ref === input.ownTripRef) continue;
    windows.push({
      from: step.start_at,
      to: step.end_at ?? addMinutes(step.start_at, 120),
      kind: 'instant',
      tripRef: step.trip_ref,
    });
  }
  return windows;
}

/**
 * `true` when a resource has no busy window clashing with the request.
 *
 * A request is a list of **days** plus an optional precise **window** (`from`/`to`, ISO). A whole-day
 * request clashes with any busy window on those days; a precise request only clashes with a busy
 * window that actually overlaps it — which is what lets "the driver is free at 15:20 after the delay"
 * be answerable.
 */
export function isResourceFree(input: {
  readonly windows: readonly BusyWindow[];
  readonly dates: readonly string[];
  readonly window?: { readonly from: string; readonly to: string } | undefined;
}): boolean {
  return input.windows.every((busy) => {
    if (input.window !== undefined) {
      if (busy.kind === 'date') {
        // A whole-day hold blocks any instant inside it (inclusive of the last day, as the
        // zero-length convention means "that day").
        const date = kigaliDate(input.window.from);
        return !(busy.from <= date && busy.to >= date);
      }
      return !overlaps(input.window.from, input.window.to, busy.from, busy.to);
    }
    // A whole-day request clashes with any busy window touching those days.
    return input.dates.every((date) => {
      if (busy.kind === 'date') return !(busy.from <= date && busy.to >= date);
      return kigaliDate(busy.from) !== date;
    });
  });
}

/** A vehicle that can take `pax` travellers and is free on every date of the range. */
export function findFreeVehicle(input: {
  readonly vehicles: readonly VehicleRow[];
  readonly bookings: readonly BookingRow[];
  readonly dates: readonly string[];
  readonly pax: number;
  readonly preferredType?: '4x4' | 'minibus' | null;
  readonly excludeRefs?: readonly string[];
  readonly ownTripRef?: string | null;
  /** Every trip step of the replica: a step of another trip makes its resource busy. */
  readonly steps?: readonly TripStepRow[];
  /** A precise window inside those dates (a pickup at 15:20), when the caller has one. */
  readonly window?: { readonly from: string; readonly to: string } | undefined;
}): VehicleRow | null {
  const excluded = new Set(input.excludeRefs ?? []);
  const eligible = input.vehicles
    .filter((vehicle) => vehicle.status === 'available')
    .filter((vehicle) => !excluded.has(vehicle.ref))
    .filter((vehicle) => vehicle.seats >= input.pax)
    .filter((vehicle) =>
      isResourceFree({
        windows: busyWindowsFor({
          bookings: input.bookings,
          steps: input.steps ?? [],
          kind: 'vehicle',
          resourceRef: vehicle.ref,
          ownTripRef: input.ownTripRef ?? null,
        }),
        dates: input.dates,
        ...(input.window === undefined ? {} : { window: input.window }),
      }),
    );
  // Prefer the requested category, then the smallest vehicle that seats the party (cheapest).
  const preferred = eligible.filter(
    (vehicle) => input.preferredType == null || vehicle.type === input.preferredType,
  );
  const pool = preferred.length > 0 ? preferred : eligible;
  return [...pool].sort((a, b) => a.seats - b.seats || (a.ref < b.ref ? -1 : 1))[0] ?? null;
}

/** A free driver, optionally preferring one whose `home_base` is the pickup location. */
export function findFreeDriver(input: {
  readonly drivers: readonly DriverRow[];
  readonly bookings: readonly BookingRow[];
  readonly dates: readonly string[];
  readonly nearLocationRef?: string | null;
  readonly excludeRefs?: readonly string[];
  readonly ownTripRef?: string | null;
  /** Every trip step of the replica: a step of another trip makes its driver busy. */
  readonly steps?: readonly TripStepRow[];
  /** A precise window inside those dates (a pickup at 15:20), when the caller has one. */
  readonly window?: { readonly from: string; readonly to: string } | undefined;
}): DriverRow | null {
  const excluded = new Set(input.excludeRefs ?? []);
  const eligible = input.drivers
    .filter((driver) => driver.status === 'available')
    .filter((driver) => !excluded.has(driver.ref))
    .filter((driver) =>
      isResourceFree({
        windows: busyWindowsFor({
          bookings: input.bookings,
          steps: input.steps ?? [],
          kind: 'driver',
          resourceRef: driver.ref,
          ownTripRef: input.ownTripRef ?? null,
        }),
        dates: input.dates,
        ...(input.window === undefined ? {} : { window: input.window }),
      }),
    );
  const local = eligible.filter(
    (driver) => input.nearLocationRef != null && driver.home_base === input.nearLocationRef,
  );
  const pool = local.length > 0 ? local : eligible;
  return [...pool].sort((a, b) => (a.ref < b.ref ? -1 : 1))[0] ?? null;
}

/** A free guide certified for `parkRef` (any park when `parkRef` is null). */
export function findFreeGuide(input: {
  readonly guides: readonly GuideRow[];
  readonly bookings: readonly BookingRow[];
  readonly dates: readonly string[];
  readonly parkRef?: string | null;
  readonly excludeRefs?: readonly string[];
  readonly ownTripRef?: string | null;
  readonly steps?: readonly TripStepRow[];
  readonly window?: { readonly from: string; readonly to: string } | undefined;
}): GuideRow | null {
  const excluded = new Set(input.excludeRefs ?? []);
  return (
    input.guides
      .filter((guide) => guide.status === 'available')
      .filter((guide) => !excluded.has(guide.ref))
      .filter(
        (guide) =>
          input.parkRef == null ||
          guide.parks_certified
            .split(',')
            .map((entry) => entry.trim())
            .includes(input.parkRef),
      )
      .filter((guide) =>
        isResourceFree({
          windows: busyWindowsFor({
            bookings: input.bookings,
            steps: input.steps ?? [],
            kind: 'guide',
            resourceRef: guide.ref,
            ownTripRef: input.ownTripRef ?? null,
          }),
          dates: input.dates,
          ...(input.window === undefined ? {} : { window: input.window }),
        }),
      )
      .sort((a, b) => a.daily_rate_usd - b.daily_rate_usd || (a.ref < b.ref ? -1 : 1))[0] ?? null
  );
}

/* ------------------------------------------------------------------------- */
/* Trip steps                                                                */
/* ------------------------------------------------------------------------- */

/** Steps of one trip, ordered by day then sequence. */
export function tripStepsOf(steps: readonly TripStepRow[], tripRef: string): TripStepRow[] {
  return steps
    .filter((step) => step.trip_ref === tripRef)
    .sort((a, b) => a.day - b.day || a.seq - b.seq);
}

/** The activity row of a step, when it is an activity step. */
export function activityOfStep(
  step: TripStepRow,
  activities: readonly ActivityRow[],
): ActivityRow | null {
  if (step.activity_ref === null) return null;
  return activities.find((row) => row.ref === step.activity_ref) ?? null;
}

/** The park of a step's activity, when it has one. */
export function parkOfStep(
  step: TripStepRow,
  activities: readonly ActivityRow[],
  parks: readonly ParkRow[],
): ParkRow | null {
  const activity = activityOfStep(step, activities);
  if (activity === null || activity.park_ref === null) return null;
  return parks.find((park) => park.ref === activity.park_ref) ?? null;
}

/** `true` when two datetime ranges of a trip overlap (used for double-booking checks). */
export function stepsOverlap(
  fromIso: string,
  toIso: string,
  otherFromIso: string,
  otherToIso: string,
): boolean {
  return overlaps(fromIso, toIso, otherFromIso, otherToIso);
}

/** `true` when `atIso` falls inside an ISO range (inclusive start, exclusive end). */
export function isWithin(atIso: string, fromIso: string, toIso: string): boolean {
  const at = epochMs(atIso);
  return at >= epochMs(fromIso) && at < epochMs(toIso);
}
