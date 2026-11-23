/**
 * Carrying the agreed trip into a revision (`trip.message`, prompt.md §10.1).
 *
 * A revision changes *one thing* about a trip the tourist already has. Merging the request keeps
 * the pax, the days and the places (`mergeRequests`), but that is only half of it: the itinerary
 * itself carries choices the words do not — the comfort tier each night was booked at, the vehicle
 * category. Re-planning from the template's defaults silently re-decides all of them, and the
 * measured consequence was a "cheaper hotel in Rubavu" revision whose total went **up** $597,
 * because the model's v1 had chosen the budget tier and a minibus while the rebuilt plan went back
 * to the template's mid tier and a 4x4.
 *
 * So a revision starts from the trip's own itinerary: every night keeps the tier it had, every
 * transfer keeps its vehicle category, and only the comfort change the tourist asked for moves
 * anything. Nothing here computes a price — the tiers select real `accommodations` rows, and
 * `computeQuote` prices them (R7).
 */
import type { AccommodationRow, AccommodationTier, Itinerary } from '@safarios/shared';
import type { ComfortPlan } from './comfort';
import { tierByLocationOf } from './comfort';

/** What a revision inherits from the trip it revises. */
export interface CarriedItinerary {
  /**
   * The tier of every night, keyed by the location of the accommodation that night uses.
   * `null` when the previous itinerary says nothing usable (no night, or unknown hotels).
   */
  readonly tierByLocation: Record<string, AccommodationTier> | null;
  /** The vehicle category the trip was planned with; `null` when it had no transfer. */
  readonly vehicleType: '4x4' | 'minibus' | null;
}

/**
 * Reads the choices of an itinerary the tourist already has.
 *
 * The tier of a night is a property of the hotel, not of the itinerary: the step carries an
 * `accommodationRef`, so the catalogue says which tier that was. A ref the catalogue no longer
 * knows is skipped rather than guessed.
 */
export function carriedItinerary(
  previous: Itinerary | null,
  accommodations: readonly AccommodationRow[],
): CarriedItinerary {
  if (previous === null) return { tierByLocation: null, vehicleType: null };
  const byRef = new Map(accommodations.map((row) => [row.ref, row]));
  const tiers: Record<string, AccommodationTier> = {};
  let vehicleType: '4x4' | 'minibus' | null = null;
  for (const day of previous.days) {
    for (const step of day.steps) {
      if (step.kind === 'night') {
        const hotel = byRef.get(step.accommodationRef);
        if (hotel !== undefined) tiers[hotel.location_ref] = hotel.tier;
      }
      if (step.kind === 'transfer' && vehicleType === null) vehicleType = step.vehicleType;
    }
  }
  return {
    tierByLocation: Object.keys(tiers).length === 0 ? null : tiers,
    vehicleType,
  };
}

/**
 * The tiers a revision should build at: the carried itinerary, with the tourist's comfort change
 * applied on top of it (scoped to the places their message named, or to every night).
 *
 * `null` means "nothing to carry" — either there is no previous itinerary, or neither it nor the
 * request says anything about comfort, in which case the builder's own default stands.
 */
export function revisedTiers(
  carried: CarriedItinerary,
  comfort: ComfortPlan,
  templateNights: readonly { readonly location_ref: string }[],
): Record<string, AccommodationTier> | null {
  const scoped = comfort.tier === null ? null : tierByLocationOf(comfort, templateNights);
  if (carried.tierByLocation === null) return scoped;
  const map: Record<string, AccommodationTier> = { ...carried.tierByLocation };
  if (scoped !== null) Object.assign(map, scoped);
  return Object.keys(map).length === 0 ? null : map;
}
