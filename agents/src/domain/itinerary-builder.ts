/**
 * Deterministic itinerary construction from a template (prompt.md R12, §9, §10.1).
 *
 * This is the code the Planner *always* ends up running — the LLM only chooses the template, the
 * tier and the options; the steps, the times, the rooms and the prices all come from here. That is
 * what makes "the LLM proposes, code validates" true rather than aspirational (R7).
 *
 * It is also the deterministic fallback: given a request it picks the best template, adapts the
 * dates and the pax, and returns an itinerary that `validateItinerary` can judge (prompt.md §10.1).
 *
 * Rules applied:
 *  - travel follows the template's transfers; each leg takes its `trajets` duration and ref, and
 *    an unpriced leg is kept in the itinerary **on purpose** so validation reports
 *    `route_not_offered` instead of silently inventing a price (R8);
 *  - nights come from the template's `(location, tier)` pairs, resolved to a real accommodation
 *    (cheapest match on the tier, then the closest tier upward, then downward);
 *  - activities are placed on the first day the tourist is actually in the activity's area, after
 *    the day's driving and with an hour of slack — the same shape the seed itineraries use;
 *  - rooms are `ceil(pax / 2)` unless the caller says otherwise (a family may want 2 rooms for 4).
 */
import {
  type AccommodationRow,
  type AccommodationTier,
  type ActivityRow,
  addDays,
  type BookingRow,
  type Cents,
  findTrajet,
  type Itinerary,
  type ItineraryActivityStep,
  type ItineraryDay,
  type ItineraryNightStep,
  type ItineraryStep,
  type ItineraryTransferStep,
  newItineraryStepId,
  type ParkRow,
  type PermitAvailability,
  type PermitTypeRow,
  type PlannerSettings,
  type PricingSettings,
  type PricingTrajet,
  type TrajetRow,
} from '@safarios/shared';
import { addMinutes, epochMs, isoFromMs, kigaliLocalToIso, kigaliTime } from '../time';
import type { AgentTemplate } from './templates';

/** Everything the builder needs; all of it comes from the replica. */
export interface BuildContext {
  readonly locations: readonly { readonly ref: string; readonly name: string }[];
  readonly trajets: readonly TrajetRow[];
  readonly accommodations: readonly AccommodationRow[];
  readonly activities: readonly ActivityRow[];
  readonly parks: readonly ParkRow[];
  readonly permitTypes: readonly PermitTypeRow[];
  readonly permitAvailability: readonly PermitAvailability[];
  readonly bookings: readonly BookingRow[];
  readonly settings: PlannerSettings & PricingSettings;
}
export interface BuildOptions {
  readonly template: AgentTemplate;
  /** First day of the trip, `YYYY-MM-DD`. */
  readonly startDate: string;
  readonly pax: number;
  /** When set, the itinerary is judged against it by `budget_exceeded`. */
  readonly budgetCents?: Cents | undefined;
  /** Force one comfort tier for every night (the Planner's lever to fit a budget). */
  readonly tier?: AccommodationTier | null;
  /**
   * One tier per **place**, from a comfort preference the tourist stated ("cheaper hotel in
   * Rubavu"). More specific than `tier`, so it wins for the places it names: a scoped change must
   * not move the nights of every other stop.
   */
  readonly tierByLocation?: Readonly<Record<string, AccommodationTier>> | null;
  /** Activities to leave out (a "cheaper" or "shorter" revision). */
  readonly dropActivityRefs?: readonly string[];
  /** Force the vehicle category; by default it follows the pax count. */
  readonly vehicleType?: '4x4' | 'minibus' | null;
  /** Rooms per night; defaults to `ceil(pax / 2)`. */
  readonly rooms?: number;
  /** Day-1 pickup datetime (the tourist's arrival); defaults to 08:00 Kigali. */
  readonly arrivalAt?: string | null;
  /** Step refs to reuse, in creation order, so a revision keeps stable ids where it can. */
  readonly stepIds?: readonly string[];
}

export interface UnpricedLeg {
  readonly from: string;
  readonly to: string;
  readonly vehicleType: '4x4' | 'minibus';
  readonly day: number;
}

export interface BuildResult {
  readonly itinerary: Itinerary;
  /** Activities the template wanted but that could not be placed (no matching day). */
  readonly unplacedActivityRefs: readonly string[];
  /** Transfers with no `trajets` row: validation will report `route_not_offered`. */
  readonly unpricedLegs: readonly UnpricedLeg[];
}

const TIER_ORDER: readonly AccommodationTier[] = ['budget', 'mid', 'luxury'];

/** `ceil(pax / 2)`, the default room count of a mixed-party trip. */
export function defaultRooms(pax: number): number {
  return Math.max(1, Math.ceil(pax / 2));
}

/** Vehicle category for a party: a 4x4 up to 6 travellers, a minibus above. */
export function defaultVehicleType(pax: number): '4x4' | 'minibus' {
  return pax <= 6 ? '4x4' : 'minibus';
}

/** Default departure clock time (Kigali) for a day, based on the driving ahead. */
export function departureTime(day: number, durationMinutes: number, hasArrival: boolean): string {
  if (day === 1 && hasArrival) return '09:00';
  if (durationMinutes >= 240) return '07:00';
  if (durationMinutes >= 150) return '07:30';
  return '08:30';
}

/** Rounds an `HH:MM` up to the next quarter hour (`10:07` → `10:15`). */
export function roundUpToQuarter(time: string): string {
  const [hoursRaw, minutesRaw] = time.split(':');
  const total = Number(hoursRaw) * 60 + Number(minutesRaw);
  const rounded = Math.ceil(total / 15) * 15;
  const hours = Math.floor(rounded / 60) % 24;
  return `${String(hours).padStart(2, '0')}:${String(rounded % 60).padStart(2, '0')}`;
}

/** The accommodation to use for one `(location, tier)` night; `null` when the area has none. */
export function pickAccommodation(
  accommodations: readonly AccommodationRow[],
  locationRef: string,
  tier: AccommodationTier,
): AccommodationRow | null {
  const inArea = accommodations.filter((row) => row.location_ref === locationRef);
  if (inArea.length === 0) return null;
  const wanted = TIER_ORDER.indexOf(tier);
  // Nearest tier by comfort rank, cheapest first inside the tier; deterministic on `ref`.
  const byDistance = [...inArea].sort((a, b) => {
    const distance =
      Math.abs(TIER_ORDER.indexOf(a.tier) - wanted) - Math.abs(TIER_ORDER.indexOf(b.tier) - wanted);
    if (distance !== 0) return distance;
    if (a.price_per_night_usd !== b.price_per_night_usd) {
      return a.price_per_night_usd - b.price_per_night_usd;
    }
    return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
  });
  return byDistance[0] ?? null;
}

/** Location an activity happens in (its park's location, else its own `location_ref`). */
export function activityLocationRef(
  activity: ActivityRow,
  parks: readonly ParkRow[],
): string | null {
  if (activity.park_ref !== null) {
    const park = parks.find((row) => row.ref === activity.park_ref);
    if (park !== undefined) return park.location_ref;
  }
  return activity.location_ref;
}

interface DayPlan {
  readonly day: number;
  readonly date: string;
  readonly transfers: readonly {
    readonly from: string;
    readonly to: string;
    readonly day: number;
  }[];
  readonly night: { readonly location_ref: string; readonly tier: AccommodationTier } | null;
}

/** Groups the template by day so each day can be built independently. */
function planDays(template: AgentTemplate, startDate: string): DayPlan[] {
  const days: DayPlan[] = [];
  for (let day = 1; day <= template.days; day += 1) {
    days.push({
      day,
      date: addDays(startDate, day - 1),
      transfers: template.transfers.filter((item) => item.day === day),
      night: template.nights.find((item) => item.day === day) ?? null,
    });
  }
  return days;
}

/**
 * Builds the itinerary of one template. Pure: same context + options → same days, apart from the
 * generated step ids.
 */
export function buildItinerary(context: BuildContext, options: BuildOptions): BuildResult {
  const { template } = options;
  const pax = Math.max(1, Math.trunc(options.pax));
  const rooms = options.rooms ?? defaultRooms(pax);
  const forcedTier = options.tier ?? null;
  const plan = planDays(template, options.startDate);
  const dropped = new Set(options.dropActivityRefs ?? []);
  const stepIds = [...(options.stepIds ?? [])];
  const nextStepId = (): string => stepIds.shift() ?? newItineraryStepId();

  const unpricedLegs: UnpricedLeg[] = [];
  const days: ItineraryDay[] = [];
  const pendingActivities = template.activity_refs
    .filter((ref) => !dropped.has(ref))
    .map((ref) => context.activities.find((row) => row.ref === ref))
    .filter((row): row is ActivityRow => row !== undefined);

  const placed = new Set<string>();

  for (const day of plan) {
    const steps: ItineraryStep[] = [];
    let cursorAt: string | null = null;
    let locationOnDay: string | null = day.night?.location_ref ?? null;

    for (const leg of day.transfers) {
      const preferred = options.vehicleType ?? defaultVehicleType(pax);
      const resolved = resolveLeg(context.trajets, leg.from, leg.to, preferred);
      const vehicleType = resolved?.type_vehicule ?? preferred;
      if (resolved === null)
        unpricedLegs.push({ from: leg.from, to: leg.to, vehicleType, day: day.day });

      const isFirstArrival = day.day === 1 && options.arrivalAt != null;
      const startAt =
        isFirstArrival && cursorAt === null
          ? (options.arrivalAt as string)
          : cursorAt !== null
            ? addMinutes(cursorAt, 45)
            : kigaliLocalToIso(
                day.date,
                departureTime(day.day, resolved?.duree_minutes ?? 180, options.arrivalAt != null),
              );
      const durationMinutes = resolved?.duree_minutes ?? 0;
      const transfer: ItineraryTransferStep = {
        kind: 'transfer',
        id: nextStepId(),
        from: leg.from,
        to: leg.to,
        vehicleType,
        startAt,
        durationMinutes,
        trajetRef: resolved?.ref ?? null,
      };
      steps.push(transfer);
      cursorAt = addMinutes(startAt, durationMinutes);
      locationOnDay = leg.to;
    }

    // Activities: the first pending activity of the template that fits the day.
    if (locationOnDay !== null) {
      for (const activity of pendingActivities) {
        if (placed.has(activity.ref)) continue;
        const area = activityLocationRef(activity, context.parks);
        if (area !== locationOnDay) continue;

        // Start at the activity's usual local time, but never before the day's transfer ends plus
        // an hour of slack (the transfer end is an ISO instant, the nominal time is Kigali local).
        const nominalStart = kigaliLocalToIso(day.date, activity.start_time);
        const earliestStart = cursorAt === null ? 0 : epochMs(addMinutes(cursorAt, 60));
        const startAt =
          cursorAt !== null && epochMs(nominalStart) < earliestStart
            ? isoFromMs(earliestStart)
            : nominalStart;

        // A dawn trek pushed hours later is not the activity the tourist booked (gorillas leave
        // Kinigi at 07:00 sharp), so an activity may only slide by a bounded amount. Beyond that the
        // day is not the right day: leave it for the next one in the same area.
        const shiftMinutes = Math.round((epochMs(startAt) - epochMs(nominalStart)) / 60_000);
        const maxShift = activity.start_time < '08:00' ? 90 : 180;
        if (shiftMinutes > maxShift) continue;

        const endAt = addMinutes(startAt, activity.duration_minutes);
        // A day ends at 20:00 Kigali: later than that is not a realistic programme.
        if (kigaliTime(endAt) > '20:00') continue;

        const step: ItineraryActivityStep = {
          kind: 'activity',
          id: nextStepId(),
          activityRef: activity.ref,
          startAt,
          endAt,
          pax,
        };
        steps.push(step);
        placed.add(activity.ref);
        break;
      }
    }

    if (day.night !== null) {
      // A per-place tier (a scoped "cheaper hotel in Rubavu") wins over the blanket `tier`, which
      // itself wins over the template's own comfort level. Nothing here computes a price: the tier
      // only selects a real `accommodations` row, and `computeQuote` prices it (R7).
      const tier = options.tierByLocation?.[day.night.location_ref] ?? forcedTier ?? day.night.tier;
      const accommodation = pickAccommodation(context.accommodations, day.night.location_ref, tier);
      if (accommodation !== null) {
        const night: ItineraryNightStep = {
          kind: 'night',
          id: nextStepId(),
          accommodationRef: accommodation.ref,
          rooms,
        };
        steps.push(night);
        locationOnDay = accommodation.location_ref;
      }
    }

    days.push({ day: day.day, date: day.date, steps });
  }

  const itinerary: Itinerary = {
    templateRef: template.ref,
    templateName: template.name,
    startDate: options.startDate,
    endDate: addDays(options.startDate, Math.max(template.days - 1, 0)),
    pax,
    ...(options.budgetCents === undefined ? {} : { budgetCents: options.budgetCents }),
    days,
  };

  return {
    itinerary,
    unplacedActivityRefs: pendingActivities
      .filter((row) => !placed.has(row.ref))
      .map((row) => row.ref),
    unpricedLegs,
  };
}

/**
 * The `trajets` row for a leg, in the preferred vehicle category when it exists. Falling back to
 * the other category keeps a minibus-only or 4x4-only route priceable — the price is still the
 * operator's, never ours.
 */
export function resolveLeg<T extends PricingTrajet>(
  trajets: readonly T[],
  from: string,
  to: string,
  preferred: '4x4' | 'minibus',
): T | null {
  const direct = findTrajet(trajets, from, to, preferred) as T | null;
  if (direct?.actif === true && !direct.sur_devis) return direct;
  const other = findTrajet(trajets, from, to, preferred === '4x4' ? 'minibus' : '4x4') as T | null;
  if (other?.actif === true && !other.sur_devis) return other;
  // Return whatever exists so the caller can report `route_not_offered` with the right reason.
  return direct ?? other ?? null;
}

/** Total driving minutes of one itinerary day (mirrors the validation rule). */
export function drivingMinutes(day: ItineraryDay): number {
  return day.steps.reduce(
    (sum, step) => (step.kind === 'transfer' ? sum + step.durationMinutes : sum),
    0,
  );
}

/** The first transfer of the itinerary whose start falls on `date` (Kigali), if any. */
export function findTransferOn(itinerary: Itinerary, date: string): ItineraryTransferStep | null {
  for (const day of itinerary.days) {
    if (day.date !== date) continue;
    const transfer = day.steps.find(
      (step): step is ItineraryTransferStep => step.kind === 'transfer',
    );
    if (transfer !== undefined) return transfer;
  }
  return null;
}

/** True when a transfer of the itinerary starts at `atIso` (used by the Trip Monitor fallback). */
export function transferStartsAt(transfer: ItineraryTransferStep, atIso: string): boolean {
  return epochMs(transfer.startAt) === epochMs(atIso);
}
