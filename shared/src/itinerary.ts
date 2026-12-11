/**
 * Itinerary types and deterministic validation (prompt.md section 9, rules R7 and R12).
 *
 * An itinerary is `trip → days → steps`, where a step is a `transfer`, an `activity` or a
 * `night`. The LLM (Planner) produces it from a template; **this file** is what decides
 * whether it is acceptable. Everything here is pure: no clock, no I/O, no randomness. All
 * catalogue data arrives in `ItineraryContext`.
 *
 * Rules implemented (one violation code each):
 *  - `max_driving_exceeded`      — driving minutes of a day above `settings.maxDrivingMinutesPerDay`;
 *  - `night_not_near_park`       — an activity starting before `settings.earlyTrekBefore` must be
 *                                  preceded by a night in the park's location (gorillas: Musanze);
 *  - `activity_overlaps_transfer`— an activity overlapping a transfer on the same day;
 *  - `permit_unavailable`        — permits needed for a date above what the partner releases;
 *  - `rooms_unavailable`         — rooms needed above what the hotel has (plus existing holds);
 *  - `dates_inconsistent`        — start/end/days that do not line up (with a `reason`);
 *  - `route_not_offered`         — a transfer with no active, priced `trajets` row;
 *  - `budget_exceeded`           — computed total above the tourist budget;
 *  - `unknown_reference`         — a step pointing at a catalogue row that is not in the context.
 *
 * Each violation carries a human message and machine-readable context so the Planner can
 * act without re-deriving anything (e.g. drop an activity, downgrade the hotel tier).
 */
import { z } from 'zod';
import { newRawRef } from './ids';
import { asCents, type Cents, formatUsd } from './money';
import { computeQuote, type PricingLineInput, type PricingTrajet } from './pricing';
import { isoDateSchema, isoDateTimeSchema, timeOfDaySchema } from './schema/common';
import type {
  AccommodationRow,
  ActivityRow,
  BookingRow,
  GuideRow,
  ParkRow,
  PermitTypeRow,
  TrajetRow,
} from './schema/tables';
import type { PlannerSettings, PricingSettings } from './settings';

/* ------------------------------------------------------------------------- */
/* Types                                                                     */
/* ------------------------------------------------------------------------- */

export const VEHICLE_TYPES = ['4x4', 'minibus'] as const;

/** One transfer step: moves the tourists from one place to another. */
export interface ItineraryTransferStep {
  readonly kind: 'transfer';
  readonly id: string;
  /** Departure location ref or name (matched against `trajets.depart`). */
  readonly from: string;
  /** Arrival location ref or name (matched against `trajets.arrivee`). */
  readonly to: string;
  readonly vehicleType: '4x4' | 'minibus';
  /** Departure datetime, ISO 8601 UTC. */
  readonly startAt: string;
  /** Planned driving minutes (from `trajets.duree_minutes`). */
  readonly durationMinutes: number;
  /** `trajets` row used, when the Planner already resolved it. */
  readonly trajetRef: string | null;
  /** Vehicles needed, 1 by default. */
  readonly vehicles?: number | undefined;
}

/** One activity step: a park entry, a trek, a boat trip, a city tour… */
export interface ItineraryActivityStep {
  readonly kind: 'activity';
  readonly id: string;
  /** `activities` row. */
  readonly activityRef: string;
  /** Start datetime, ISO 8601 UTC. */
  readonly startAt: string;
  /** End datetime, ISO 8601 UTC. */
  readonly endAt: string;
  /** Participants; defaults to the itinerary pax. */
  readonly pax?: number | undefined;
}

/** One night step: a room hold at a partner hotel. */
export interface ItineraryNightStep {
  readonly kind: 'night';
  readonly id: string;
  /** `accommodations` row. */
  readonly accommodationRef: string;
  /**
   * Rooms needed. Persisted as `trip_steps.rooms` and multiplied by `price_per_night_usd` when
   * quoting (section 9); it is deliberately not derived from `trips.pax` (a family of 4 may need
   * 2 rooms, a group of 4 singles needs 4).
   */
  readonly rooms: number;
}

export type ItineraryStep = ItineraryTransferStep | ItineraryActivityStep | ItineraryNightStep;

/** One day of the itinerary. `date` is the calendar day (Africa/Kigali). */
export interface ItineraryDay {
  /** 1-based day number. */
  readonly day: number;
  readonly date: string;
  readonly steps: readonly ItineraryStep[];
}

/** A whole itinerary. Stored stringified in `trips.itinerary_json`. */
export interface Itinerary {
  /** Template the Planner started from (R12). */ readonly templateRef: string | null;
  /** Template name, for display. */
  readonly templateName: string | null;
  readonly startDate: string;
  readonly endDate: string;
  /** Travellers. */
  readonly pax: number;
  /** Tourist budget in cents, when known. Used by the budget rule. */
  readonly budgetCents?: Cents | undefined;
  readonly days: readonly ItineraryDay[];
}

/** A prepared itinerary template (3–4 of them, section 8). */
export interface ItineraryTemplate {
  readonly ref: string;
  readonly name: string;
  /** Number of days the template covers. */
  readonly days: number;
  /** Location refs the template visits, in order. */
  readonly locationRefs: readonly string[];
}

/** Permits released for one permit type on one day. */
export interface PermitAvailability {
  readonly permitTypeRef: string;
  readonly date: string;
  readonly total: number;
  readonly held: number;
  readonly sold: number;
}

/** Existing room hold, so validation accounts for bookings already in the plan. */
export interface RoomOccupancy {
  readonly accommodationRef: string;
  /** `YYYY-MM-DD` of the night. */
  readonly date: string;
  readonly rooms: number;
}

/** Everything validation needs. No hidden defaults: the caller supplies the catalogue. */
export interface ItineraryContext {
  /** Driving budget, early-trek threshold and the pricing rates used for the budget rule. */
  readonly settings: PlannerSettings & PricingSettings;
  readonly trajets: readonly TrajetRow[];
  readonly activities: readonly ActivityRow[];
  readonly accommodations: readonly AccommodationRow[];
  readonly parks: readonly ParkRow[];
  readonly permitTypes?: readonly PermitTypeRow[];
  readonly permitAvailability: readonly PermitAvailability[];
  /** Rooms already held by other trips (optional). */
  readonly roomOccupancy?: readonly RoomOccupancy[];
  readonly templates?: readonly ItineraryTemplate[];
  /** Bookings already held (optional); used to derive `roomOccupancy` when given. */
  readonly bookings?: readonly BookingRow[];
}

/* ------------------------------------------------------------------------- */
/* Violations                                                                */
/* ------------------------------------------------------------------------- */

export type DatesInconsistencyReason =
  | 'end_before_start'
  | 'days_not_consecutive'
  | 'day_outside_trip'
  | 'day_count_mismatch'
  | 'template_day_mismatch';

interface ViolationBase {
  /** Human message, English, ready to be shown to the operator or rephrased to the tourist. */
  readonly message: string;
}

export interface MaxDrivingViolation extends ViolationBase {
  readonly code: 'max_driving_exceeded';
  readonly day: number;
  readonly date: string;
  readonly minutes: number;
  readonly maxMinutes: number;
}

export interface NightNotNearParkViolation extends ViolationBase {
  readonly code: 'night_not_near_park';
  readonly day: number;
  readonly activityStepId: string;
  readonly activityRef: string;
  readonly parkRef: string;
  /** Location the night must be in (the park's location, e.g. Musanze). */
  readonly requiredLocationRef: string;
  /** Location of the night the itinerary places before it (`null` when there is no night). */
  readonly nightLocationRef: string | null;
  readonly nightStepId: string | null;
}

export interface ActivityOverlapsTransferViolation extends ViolationBase {
  readonly code: 'activity_overlaps_transfer';
  readonly day: number;
  readonly activityStepId: string;
  readonly transferStepId: string;
  readonly overlapMinutes: number;
}

export interface PermitUnavailableViolation extends ViolationBase {
  readonly code: 'permit_unavailable';
  readonly day: number;
  readonly date: string;
  readonly permitTypeRef: string;
  readonly requested: number;
  readonly available: number;
}

export interface RoomsUnavailableViolation extends ViolationBase {
  readonly code: 'rooms_unavailable';
  readonly day: number;
  readonly date: string;
  readonly accommodationRef: string;
  readonly roomsRequested: number;
  readonly roomsAvailable: number;
}

export interface DatesInconsistentViolation extends ViolationBase {
  readonly code: 'dates_inconsistent';
  readonly reason: DatesInconsistencyReason;
  readonly startDate: string;
  readonly endDate: string;
  readonly dayCount: number;
  /** Expected value when the reason implies one (day count, template days). */
  readonly expected?: number;
}

export interface RouteNotOfferedViolation extends ViolationBase {
  readonly code: 'route_not_offered';
  readonly day: number | null;
  readonly from: string;
  readonly to: string;
  readonly vehicleType: '4x4' | 'minibus';
  readonly why: 'missing' | 'inactive' | 'on_quote';
}

export interface BudgetExceededViolation extends ViolationBase {
  readonly code: 'budget_exceeded';
  readonly totalCents: Cents;
  readonly budgetCents: Cents;
  readonly overByCents: Cents;
}

export interface UnknownReferenceViolation extends ViolationBase {
  readonly code: 'unknown_reference';
  readonly day: number;
  readonly stepId: string;
  /** Which catalogue the reference belongs to. */
  readonly table:
    | 'activities'
    | 'accommodations'
    | 'parks'
    | 'permit_types'
    | 'trajets'
    | 'templates';
  readonly ref: string;
}

/** Every violation the validator can report. Discriminated by `code`. */
export type ItineraryViolation =
  | MaxDrivingViolation
  | NightNotNearParkViolation
  | ActivityOverlapsTransferViolation
  | PermitUnavailableViolation
  | RoomsUnavailableViolation
  | DatesInconsistentViolation
  | RouteNotOfferedViolation
  | BudgetExceededViolation
  | UnknownReferenceViolation;

export type ItineraryViolationCode = ItineraryViolation['code'];

/** Validation report. `valid` is true only when there is no violation at all. */
export interface ItineraryValidation {
  readonly valid: boolean;
  readonly violations: readonly ItineraryViolation[];
  /** Total computed for the budget rule, `null` when it could not be computed. */
  readonly totalCents: Cents | null;
}

/* ------------------------------------------------------------------------- */
/* zod schema (used by API payloads and the trip row)                        */
/* ------------------------------------------------------------------------- */

const transferStepSchema = z.object({
  kind: z.literal('transfer'),
  id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  vehicleType: z.enum(VEHICLE_TYPES),
  startAt: isoDateTimeSchema,
  durationMinutes: z.number().int().min(0),
  trajetRef: z.string().nullable(),
  vehicles: z.number().int().min(1).optional(),
});

const activityStepSchema = z.object({
  kind: z.literal('activity'),
  id: z.string().min(1),
  activityRef: z.string().min(1),
  startAt: isoDateTimeSchema,
  endAt: isoDateTimeSchema,
  pax: z.number().int().min(1).optional(),
});

const nightStepSchema = z.object({
  kind: z.literal('night'),
  id: z.string().min(1),
  accommodationRef: z.string().min(1),
  rooms: z.number().int().min(1),
});

export const itineraryStepSchema = z.discriminatedUnion('kind', [
  transferStepSchema,
  activityStepSchema,
  nightStepSchema,
]);

export const itineraryDaySchema = z.object({
  day: z.number().int().min(1),
  date: isoDateSchema,
  steps: z.array(itineraryStepSchema),
});

export const itinerarySchema = z.object({
  templateRef: z.string().nullable(),
  templateName: z.string().nullable(),
  startDate: isoDateSchema,
  endDate: isoDateSchema,
  pax: z.number().int().min(1),
  budgetCents: z.number().int().min(0).optional(),
  days: z.array(itineraryDaySchema),
});

/** Parses an unknown payload into an Itinerary; throws a ZodError on bad input. */
export function parseItinerary(value: unknown): Itinerary {
  const parsed = itinerarySchema.parse(value);
  const { budgetCents, ...rest } = parsed;
  return {
    ...rest,
    ...(budgetCents === undefined ? {} : { budgetCents: asCents(budgetCents) }),
  };
}

/* ------------------------------------------------------------------------- */
/* Date helpers (pure, string based so no timezone can sneak in)             */
/* ------------------------------------------------------------------------- */

const MS_PER_DAY = 86_400_000;

/** `YYYY-MM-DD` → epoch day number (UTC midnight). */
export function dayNumber(date: string): number {
  const [year, month, day] = date.split('-').map(Number);
  if (year === undefined || month === undefined || day === undefined) {
    throw new RangeError(`Invalid ISO date: ${date}`);
  }
  return Date.UTC(year, month - 1, day) / MS_PER_DAY;
}

/** Epoch day number → `YYYY-MM-DD`. */
export function dateFromDayNumber(value: number): string {
  return new Date(value * MS_PER_DAY).toISOString().slice(0, 10);
}

/** Adds whole days to an ISO date. */
export function addDays(date: string, days: number): string {
  return dateFromDayNumber(dayNumber(date) + days);
}

/** Inclusive number of days between two ISO dates. */
export function inclusiveDayCount(startDate: string, endDate: string): number {
  return dayNumber(endDate) - dayNumber(startDate) + 1;
}

/** Parses an ISO datetime into epoch milliseconds. */
function epochMs(value: string): number {
  return Date.parse(value);
}

/** `HH:MM` of an ISO datetime in Africa/Kigali (UTC+2, no DST). */
export function kigaliTimeOfDay(isoDateTime: string): string {
  const shifted = new Date(epochMs(isoDateTime) + 2 * 3_600_000);
  return shifted.toISOString().slice(11, 16);
}

/** `YYYY-MM-DD` of an ISO datetime in Africa/Kigali (UTC+2, no DST). */
export function kigaliDate(isoDateTime: string): string {
  const shifted = new Date(epochMs(isoDateTime) + 2 * 3_600_000);
  return shifted.toISOString().slice(0, 10);
}

/* ------------------------------------------------------------------------- */
/* Context indexes                                                           */
/* ------------------------------------------------------------------------- */

interface Indexed {
  readonly activityByRef: ReadonlyMap<string, ActivityRow>;
  readonly accommodationByRef: ReadonlyMap<string, AccommodationRow>;
  readonly parkByRef: ReadonlyMap<string, ParkRow>;
  readonly permitTypeByRef: ReadonlyMap<string, PermitTypeRow>;
  readonly trajetByRef: ReadonlyMap<string, TrajetRow>;
  readonly templateByRef: ReadonlyMap<string, ItineraryTemplate>;
}

function indexContext(context: ItineraryContext): Indexed {
  const byRef = <T extends { ref: string }>(rows: readonly T[] | undefined): Map<string, T> => {
    const map = new Map<string, T>();
    for (const row of rows ?? []) map.set(row.ref, row);
    return map;
  };
  return {
    activityByRef: byRef(context.activities),
    accommodationByRef: byRef(context.accommodations),
    parkByRef: byRef(context.parks),
    permitTypeByRef: byRef(context.permitTypes),
    trajetByRef: byRef(context.trajets),
    templateByRef: byRef(context.templates),
  };
}

/** Room occupancy per `accommodationRef|date`, from bookings plus explicit occupancy. */
function occupancyMap(context: ItineraryContext): Map<string, number> {
  const map = new Map<string, number>();
  const add = (accommodationRef: string, date: string, rooms: number): void => {
    const key = `${accommodationRef}|${date}`;
    map.set(key, (map.get(key) ?? 0) + rooms);
  };
  for (const entry of context.roomOccupancy ?? []) {
    add(entry.accommodationRef, entry.date, entry.rooms);
  }
  for (const booking of context.bookings ?? []) {
    if (booking.kind !== 'room' || booking.status === 'released') continue;
    const from = dayNumber(booking.date_from);
    const to = dayNumber(booking.date_to);
    for (let cursor = from; cursor < to; cursor += 1) {
      add(booking.resource_ref, dateFromDayNumber(cursor), booking.qty);
    }
  }
  return map;
}

/** Permits still available per `permitTypeRef|date`. */
function permitBalance(context: ItineraryContext, permitTypeRef: string, date: string): number {
  const entry = context.permitAvailability.find(
    (item) => item.permitTypeRef === permitTypeRef && item.date === date,
  );
  if (entry === undefined) return 0;
  return Math.max(0, entry.total - entry.held - entry.sold);
}

/* ------------------------------------------------------------------------- */
/* Rules                                                                     */
/* ------------------------------------------------------------------------- */

function validateDates(itinerary: Itinerary): DatesInconsistentViolation[] {
  const violations: DatesInconsistentViolation[] = [];
  const start = dayNumber(itinerary.startDate);
  const end = dayNumber(itinerary.endDate);
  const dayCount = itinerary.days.length;

  if (end < start) {
    violations.push({
      code: 'dates_inconsistent',
      reason: 'end_before_start',
      message: `Trip ends (${itinerary.endDate}) before it starts (${itinerary.startDate}).`,
      startDate: itinerary.startDate,
      endDate: itinerary.endDate,
      dayCount,
    });
  }

  let previous = start - 1;
  let consecutive = true;
  for (const day of itinerary.days) {
    const value = dayNumber(day.date);
    if (value !== previous + 1) consecutive = false;
    if (value < start || value > end) {
      violations.push({
        code: 'dates_inconsistent',
        reason: 'day_outside_trip',
        message: `Day ${day.day} (${day.date}) is outside the trip (${itinerary.startDate} → ${itinerary.endDate}).`,
        startDate: itinerary.startDate,
        endDate: itinerary.endDate,
        dayCount,
      });
    }
    previous = value;
  }
  if (!consecutive) {
    violations.push({
      code: 'dates_inconsistent',
      reason: 'days_not_consecutive',
      message: 'Itinerary days are not consecutive from the trip start date.',
      startDate: itinerary.startDate,
      endDate: itinerary.endDate,
      dayCount,
    });
  }
  if (end >= start) {
    const expected = end - start + 1;
    if (dayCount !== expected) {
      violations.push({
        code: 'dates_inconsistent',
        reason: 'day_count_mismatch',
        message: `Itinerary has ${dayCount} day(s) but the trip covers ${expected}.`,
        startDate: itinerary.startDate,
        endDate: itinerary.endDate,
        dayCount,
        expected,
      });
    }
  }
  return violations;
}

function validateTemplate(itinerary: Itinerary, indexed: Indexed): ItineraryViolation[] {
  if (itinerary.templateRef === null) return [];
  const template = indexed.templateByRef.get(itinerary.templateRef);
  if (template === undefined) {
    return [
      {
        code: 'unknown_reference',
        day: itinerary.days[0]?.day ?? 1,
        stepId: itinerary.templateRef,
        table: 'templates',
        ref: itinerary.templateRef,
        message: `Unknown itinerary template ${itinerary.templateRef}.`,
      },
    ];
  }
  if (template.days !== itinerary.days.length) {
    return [
      {
        code: 'dates_inconsistent',
        reason: 'template_day_mismatch',
        message: `Template ${template.name} covers ${template.days} day(s) but the itinerary has ${itinerary.days.length}.`,
        startDate: itinerary.startDate,
        endDate: itinerary.endDate,
        dayCount: itinerary.days.length,
        expected: template.days,
      },
    ];
  }
  return [];
}

function transferRange(step: ItineraryTransferStep): { start: number; end: number } {
  const start = epochMs(step.startAt);
  return { start, end: start + step.durationMinutes * 60_000 };
}

function validateDayDriving(day: ItineraryDay, maxMinutes: number): MaxDrivingViolation | null {
  let minutes = 0;
  for (const step of day.steps) {
    if (step.kind === 'transfer') minutes += step.durationMinutes;
  }
  if (minutes <= maxMinutes) return null;
  return {
    code: 'max_driving_exceeded',
    day: day.day,
    date: day.date,
    minutes,
    maxMinutes,
    message: `Day ${day.day} plans ${minutes} min of driving, above the ${maxMinutes} min daily limit.`,
  };
}

function validateOverlaps(day: ItineraryDay): ActivityOverlapsTransferViolation[] {
  const transfers = day.steps.filter(
    (step): step is ItineraryTransferStep => step.kind === 'transfer',
  );
  const activities = day.steps.filter(
    (step): step is ItineraryActivityStep => step.kind === 'activity',
  );
  const violations: ActivityOverlapsTransferViolation[] = [];
  for (const activity of activities) {
    const activityStart = epochMs(activity.startAt);
    const activityEnd = epochMs(activity.endAt);
    for (const transfer of transfers) {
      const range = transferRange(transfer);
      const overlap = Math.min(activityEnd, range.end) - Math.max(activityStart, range.start);
      if (overlap > 0) {
        violations.push({
          code: 'activity_overlaps_transfer',
          day: day.day,
          activityStepId: activity.id,
          transferStepId: transfer.id,
          overlapMinutes: Math.round(overlap / 60_000),
          message: `Day ${day.day}: activity ${activity.id} overlaps transfer ${transfer.id} by ${Math.round(overlap / 60_000)} min.`,
        });
      }
    }
  }
  return violations;
}

function parkLocationFor(activity: ActivityRow, indexed: Indexed): string | null {
  if (activity.park_ref === null) return null;
  const park = indexed.parkByRef.get(activity.park_ref);
  return park?.location_ref ?? null;
}

/** The night step planned the day before `dayIndex`, with its accommodation (if any). */
function previousNight(
  itinerary: Itinerary,
  dayIndex: number,
  indexed: Indexed,
): { night: ItineraryNightStep | null; locationRef: string | null } {
  const previousDay = dayIndex === 0 ? undefined : itinerary.days[dayIndex - 1];
  const night =
    previousDay?.steps.find((step): step is ItineraryNightStep => step.kind === 'night') ?? null;
  if (night === null) return { night: null, locationRef: null };
  const accommodation = indexed.accommodationByRef.get(night.accommodationRef);
  return { night, locationRef: accommodation?.location_ref ?? null };
}

/** Builds the violation message for an early-trek night that is missing or misplaced. */
function earlyTrekMessage(
  dayNumberValue: number,
  activityName: string,
  requiredLocationRef: string,
  nightLocationRef: string | null,
): string {
  if (nightLocationRef === null) {
    return `Day ${dayNumberValue}: early activity ${activityName} needs a night in the park area (${requiredLocationRef}) but no night is planned the day before.`;
  }
  return `Day ${dayNumberValue}: early activity ${activityName} needs a night in ${requiredLocationRef}, but the previous night is in ${nightLocationRef}.`;
}

/**
 * Checks one activity against the early-trek rule. Returns `null` when the activity starts
 * after the threshold, needs no park, or the previous night is already in the right place.
 */
function earlyTrekViolation(
  itinerary: Itinerary,
  day: ItineraryDay,
  dayIndex: number,
  activity: ItineraryActivityStep,
  indexed: Indexed,
  threshold: string,
): NightNotNearParkViolation | null {
  const row = indexed.activityByRef.get(activity.activityRef);
  if (row === undefined || row.park_ref === null) return null;
  if (kigaliTimeOfDay(activity.startAt) >= threshold) return null;
  const requiredLocationRef = parkLocationFor(row, indexed);
  if (requiredLocationRef === null) return null;
  const { night, locationRef: nightLocationRef } = previousNight(itinerary, dayIndex, indexed);
  if (nightLocationRef === requiredLocationRef) return null;
  return {
    code: 'night_not_near_park',
    day: day.day,
    activityStepId: activity.id,
    activityRef: activity.activityRef,
    parkRef: row.park_ref,
    requiredLocationRef,
    nightLocationRef,
    nightStepId: night?.id ?? null,
    message: earlyTrekMessage(day.day, row.name, requiredLocationRef, nightLocationRef),
  };
}

/**
 * Early-trek rule: an activity starting before `earlyTrekBefore` (default 08:00 Kigali) in a
 * park requires a night in the park's location the evening before — gorilla treks start at
 * dawn in Kinigi, so the tourists must sleep in Musanze, not in Kigali.
 */
function validateEarlyTrekNights(
  itinerary: Itinerary,
  context: ItineraryContext,
  indexed: Indexed,
): NightNotNearParkViolation[] {
  const violations: NightNotNearParkViolation[] = [];
  const threshold = context.settings.earlyTrekBefore;
  for (const [index, day] of itinerary.days.entries()) {
    for (const step of day.steps) {
      if (step.kind !== 'activity') continue;
      const violation = earlyTrekViolation(itinerary, day, index, step, indexed, threshold);
      if (violation !== null) violations.push(violation);
    }
  }
  return violations;
}

/** Demand for one permit type on one date, accumulated across the itinerary's activities. */
interface PermitDemand {
  day: number;
  date: string;
  count: number;
}

/** Adds the permit demand of one day's activities to the accumulator. */
function accumulatePermitDemand(
  day: ItineraryDay,
  itinerary: Itinerary,
  indexed: Indexed,
  violations: ItineraryViolation[],
  requested: Map<string, PermitDemand>,
): void {
  for (const step of day.steps) {
    if (step.kind !== 'activity') continue;
    const activity = indexed.activityByRef.get(step.activityRef);
    if (activity === undefined) {
      violations.push({
        code: 'unknown_reference',
        day: day.day,
        stepId: step.id,
        table: 'activities',
        ref: step.activityRef,
        message: `Day ${day.day}: unknown activity ${step.activityRef}.`,
      });
      continue;
    }
    if (activity.permit_type_ref === null) continue;
    const key = `${activity.permit_type_ref}|${day.date}`;
    const pax = step.pax ?? itinerary.pax;
    const current = requested.get(key);
    if (current === undefined) {
      requested.set(key, { day: day.day, date: day.date, count: pax });
    } else {
      current.count += pax;
    }
  }
}

function validatePermits(
  itinerary: Itinerary,
  context: ItineraryContext,
  indexed: Indexed,
): ItineraryViolation[] {
  const violations: ItineraryViolation[] = [];
  const requested = new Map<string, PermitDemand>();
  for (const day of itinerary.days) {
    accumulatePermitDemand(day, itinerary, indexed, violations, requested);
  }

  for (const [key, need] of requested) {
    const [permitTypeRef = '', date = ''] = key.split('|');
    const available = permitBalance(context, permitTypeRef, date);
    if (need.count <= available) continue;
    violations.push({
      code: 'permit_unavailable',
      day: need.day,
      date,
      permitTypeRef,
      requested: need.count,
      available,
      message: `${date}: ${need.count} permit(s) needed from ${permitTypeRef} but only ${available} available.`,
    });
  }
  return violations;
}

/** Demand for rooms at one hotel on one date, accumulated across the itinerary's nights. */
interface RoomDemand {
  day: number;
  rooms: number;
}

/** Adds the room demand of one day's nights to the accumulator, flagging unknown hotels. */
function accumulateRoomDemand(
  day: ItineraryDay,
  indexed: Indexed,
  violations: ItineraryViolation[],
  requested: Map<string, RoomDemand>,
): void {
  for (const step of day.steps) {
    if (step.kind !== 'night') continue;
    const accommodation = indexed.accommodationByRef.get(step.accommodationRef);
    if (accommodation === undefined) {
      violations.push({
        code: 'unknown_reference',
        day: day.day,
        stepId: step.id,
        table: 'accommodations',
        ref: step.accommodationRef,
        message: `Day ${day.day}: unknown accommodation ${step.accommodationRef}.`,
      });
      continue;
    }
    const key = `${step.accommodationRef}|${day.date}`;
    const current = requested.get(key);
    if (current === undefined) {
      requested.set(key, { day: day.day, rooms: step.rooms });
    } else {
      current.rooms += step.rooms;
    }
  }
}

function validateRooms(
  itinerary: Itinerary,
  context: ItineraryContext,
  indexed: Indexed,
): ItineraryViolation[] {
  const violations: ItineraryViolation[] = [];
  const occupancy = occupancyMap(context);
  const requested = new Map<string, RoomDemand>();
  for (const day of itinerary.days) {
    accumulateRoomDemand(day, indexed, violations, requested);
  }

  for (const [key, need] of requested) {
    const separator = key.lastIndexOf('|');
    const accommodationRef = key.slice(0, separator);
    const date = key.slice(separator + 1);
    const accommodation = indexed.accommodationByRef.get(accommodationRef);
    if (accommodation === undefined) continue;
    const alreadyHeld = occupancy.get(key) ?? 0;
    const available = Math.max(0, accommodation.rooms_total - alreadyHeld);
    if (need.rooms <= available) continue;
    violations.push({
      code: 'rooms_unavailable',
      day: need.day,
      date,
      accommodationRef,
      roomsRequested: need.rooms,
      roomsAvailable: available,
      message: `${date}: ${need.rooms} room(s) needed at ${accommodation.name} but only ${available} available.`,
    });
  }
  return violations;
}

/** Optional catalogue extras so `itineraryPricingLines` can include permits, park entries, and guide rates. */
export interface ItineraryPricingExtras {
  readonly permitTypes?: ReadonlyMap<string, PermitTypeRow>;
  readonly parks?: ReadonlyMap<string, ParkRow>;
  readonly guides?: ReadonlyMap<string, GuideRow>;
  readonly guideRef?: string | null;
}

/** Pricing lines contributed by one step (`null` when the referenced row is unknown). */
function pricingLinesForStep(
  step: ItineraryStep,
  day: number,
  pax: number,
  indexedActivities: ReadonlyMap<string, ActivityRow>,
  indexedAccommodations: ReadonlyMap<string, AccommodationRow>,
  extras?: ItineraryPricingExtras,
  seenParkRefs?: Set<string>,
): PricingLineInput[] {
  switch (step.kind) {
    case 'transfer':
      return [
        {
          kind: 'transfer',
          label: `${step.from} → ${step.to}`,
          from: step.from,
          to: step.to,
          vehicleType: step.vehicleType,
          ...(step.vehicles === undefined ? {} : { vehicles: step.vehicles }),
          day,
        },
      ];
    case 'activity': {
      const activity = indexedActivities.get(step.activityRef);
      if (activity === undefined) return [];
      const activityPax = step.pax ?? pax;
      const out: PricingLineInput[] = [
        {
          kind: 'activity',
          label: activity.name,
          activityRef: activity.ref,
          pax: activityPax,
          pricePerPersonCents: activity.price_usd_per_person,
          day,
        },
      ];
      if (activity.permit_type_ref !== null && extras?.permitTypes) {
        const permit = extras.permitTypes.get(activity.permit_type_ref);
        if (permit !== undefined) {
          out.push({
            kind: 'permit',
            label: `${permit.name} permit`,
            permitTypeRef: permit.ref,
            pax: activityPax,
            pricePerPermitCents: permit.price_usd_foreign,
            day,
          });
        }
      }
      if (activity.park_ref !== null && extras?.parks && seenParkRefs) {
        const park = extras.parks.get(activity.park_ref);
        if (park !== undefined && park.entry_fee_usd > 0 && !seenParkRefs.has(park.ref)) {
          seenParkRefs.add(park.ref);
          out.push({
            kind: 'park_entry',
            label: `${park.name} entry`,
            parkRef: park.ref,
            pax: activityPax,
            entryFeeCents: park.entry_fee_usd,
            day,
          });
        }
      }
      return out;
    }
    case 'night': {
      const accommodation = indexedAccommodations.get(step.accommodationRef);
      if (accommodation === undefined) return [];
      return [
        {
          kind: 'night',
          label: accommodation.name,
          accommodationRef: accommodation.ref,
          nights: 1,
          rooms: step.rooms,
          pricePerNightCents: accommodation.price_per_night_usd,
          commissionPct: accommodation.commission_pct,
          supplierName: accommodation.name,
          day,
        },
      ];
    }
  }
}

/** Builds the pricing lines of an itinerary, in day order, for quoting and the budget rule. */
export function itineraryPricingLines(
  itinerary: Itinerary,
  indexedActivities: ReadonlyMap<string, ActivityRow>,
  indexedAccommodations: ReadonlyMap<string, AccommodationRow>,
  extras?: ItineraryPricingExtras,
): PricingLineInput[] {
  const lines: PricingLineInput[] = [];
  const seenParkRefs = new Set<string>();
  for (const day of itinerary.days) {
    for (const step of day.steps) {
      lines.push(
        ...pricingLinesForStep(
          step,
          day.day,
          itinerary.pax,
          indexedActivities,
          indexedAccommodations,
          extras,
          seenParkRefs,
        ),
      );
    }
  }
  if (extras?.guides && extras.guideRef && itinerary.days.length > 0) {
    const guide = extras.guides.get(extras.guideRef);
    if (guide !== undefined && guide.daily_rate_usd > 0) {
      lines.push({
        kind: 'guide',
        label: `Guide: ${guide.name}`,
        guideRef: guide.ref,
        days: itinerary.days.length,
        dailyRateCents: guide.daily_rate_usd,
        supplierName: guide.name,
      });
    }
  }
  return lines;
}

/** Locates the day number of a transfer, for a `route_not_offered` violation. */
function dayOfRoute(itinerary: Itinerary, from: string, to: string): number | null {
  for (const day of itinerary.days) {
    for (const step of day.steps) {
      if (step.kind === 'transfer' && step.from === from && step.to === to) return day.day;
    }
  }
  return null;
}

/**
 * Runs pricing over the itinerary and turns the result into violations:
 * `budget_exceeded` when the total is over the tourist budget, `route_not_offered` for every
 * transfer the operator does not price. Returns the computed total when there is one.
 */
function validatePricing(
  itinerary: Itinerary,
  context: ItineraryContext,
  indexed: Indexed,
  violations: ItineraryViolation[],
): Cents | null {
  const lines = itineraryPricingLines(itinerary, indexed.activityByRef, indexed.accommodationByRef);
  const quote = computeQuote(
    {
      lines,
      settings: {
        marginPct: context.settings.marginPct,
        taxPct: context.settings.taxPct,
        depositPct: context.settings.depositPct,
      },
      ...(itinerary.budgetCents === undefined ? {} : { budgetCents: itinerary.budgetCents }),
    },
    { trajets: context.trajets as readonly PricingTrajet[] },
  );

  if (!quote.ok) {
    for (const route of quote.routes) {
      violations.push({
        code: 'route_not_offered',
        day: dayOfRoute(itinerary, route.from, route.to),
        from: route.from,
        to: route.to,
        vehicleType: route.vehicleType,
        why: route.why,
        message:
          route.why === 'on_quote'
            ? `Route ${route.from} → ${route.to} is only priced on request (sur devis) and cannot be quoted automatically.`
            : `Route ${route.from} → ${route.to} is not offered (no active price in trajets).`,
      });
    }
    return null;
  }

  const totalCents = quote.quote.totalCents;
  const budgetCents = itinerary.budgetCents;
  if (budgetCents !== undefined && totalCents > budgetCents) {
    const overByCents = asCents(totalCents - budgetCents);
    violations.push({
      code: 'budget_exceeded',
      totalCents,
      budgetCents,
      overByCents,
      message: `Quote totals ${formatUsd(totalCents)}, over the ${formatUsd(budgetCents)} budget by ${formatUsd(overByCents)}.`,
    });
  }
  return totalCents;
}

/**
 * Validates an itinerary against the context. Deterministic and pure: the violation list is
 * ordered (days in order, then global rules) so callers can snapshot it in tests.
 */
export function validateItinerary(
  itinerary: Itinerary,
  context: ItineraryContext,
): ItineraryValidation {
  const indexed = indexContext(context);
  const violations: ItineraryViolation[] = [];

  violations.push(...validateDates(itinerary));
  violations.push(...validateTemplate(itinerary, indexed));

  for (const day of itinerary.days) {
    const driving = validateDayDriving(day, context.settings.maxDrivingMinutesPerDay);
    if (driving !== null) violations.push(driving);
    violations.push(...validateOverlaps(day));
  }

  violations.push(...validateEarlyTrekNights(itinerary, context, indexed));
  violations.push(...validatePermits(itinerary, context, indexed));
  violations.push(...validateRooms(itinerary, context, indexed));

  const totalCents = validatePricing(itinerary, context, indexed, violations);

  return {
    valid: violations.length === 0,
    violations,
    totalCents,
  };
}

/** Convenience: the codes present in a validation report, de-duplicated, in order. */
export function violationCodes(report: ItineraryValidation): ItineraryViolationCode[] {
  const codes: ItineraryViolationCode[] = [];
  for (const violation of report.violations) {
    if (!codes.includes(violation.code)) codes.push(violation.code);
  }
  return codes;
}

/** An empty itinerary skeleton for a trip, used by templates and tests. */
export function emptyItinerary(options: {
  startDate: string;
  days: number;
  pax: number;
  templateRef?: string | null;
  templateName?: string | null;
  budgetCents?: Cents;
}): Itinerary {
  const days: ItineraryDay[] = [];
  for (let index = 0; index < options.days; index += 1) {
    days.push({ day: index + 1, date: addDays(options.startDate, index), steps: [] });
  }
  return {
    templateRef: options.templateRef ?? null,
    templateName: options.templateName ?? null,
    startDate: options.startDate,
    endDate: addDays(options.startDate, Math.max(options.days - 1, 0)),
    pax: options.pax,
    ...(options.budgetCents === undefined ? {} : { budgetCents: options.budgetCents }),
    days,
  };
}

/** Fresh step id, e.g. `stp_01J...` — steps in an itinerary are ordinary step refs. */
export function newItineraryStepId(): string {
  return newRawRef('stp');
}

/** Re-exported so callers can validate a time string without importing common.ts. */
export const itineraryTimeSchema = timeOfDaySchema;
