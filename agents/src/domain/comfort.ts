/**
 * Comfort changes in a revision ("cheaper hotel in Rubavu", `trip.message`; prompt.md §10.1).
 *
 * This is the *deterministic* half of a comfort request: the tourist's words become a tier per
 * place, and the itinerary builder applies it to the nights it builds. The model may ask for a
 * tier too (the `tier` argument of `validate_itinerary`), but it does not have to — the request
 * already states the preference, and a revision that leaves the price unchanged is not the
 * revision the tourist asked for (the A1 defect: "cheaper hotel in Rubavu" returned a different,
 * 3-day trip because nothing carried the preference to the tier choice).
 *
 * Two rules keep it honest:
 *  - **Scoped, not global.** A place named in the message limits the change to the nights in that
 *    place; naming nowhere lowers (or raises) the comfort everywhere, which is what a bare
 *    "make it cheaper" means.
 *  - **One tier, from the catalogue.** The mapping is `budget` for cheaper and `luxury` for an
 *    upgrade — the two tiers the operator's `accommodations` table uses. No price is computed
 *    here: the builder picks a real hotel of that tier and `computeQuote` prices it.
 */

import type { AccommodationTier } from '@safarios/shared';
import { resolveLocation } from '../data/rows';
import type { ExtractedRequest } from './request';

/** The tier a comfort preference asks for; `null` when it asks for nothing. */
export function tierForPreference(request: {
  readonly wantsCheaper: boolean;
  readonly wantsUpgrade: boolean;
}): AccommodationTier | null {
  if (request.wantsCheaper) return 'budget';
  if (request.wantsUpgrade) return 'luxury';
  return null;
}

/** A place the preference applies to, as the tourist wrote it and as the catalogue knows it. */
export interface ComfortLocation {
  readonly ref: string;
  readonly name: string;
}

export interface ComfortPlan {
  /** The tier the preference asks for; `null` when there is no comfort preference. */
  readonly tier: AccommodationTier | null;
  /** Places the change is limited to; empty means "every night of the trip". */
  readonly locations: readonly ComfortLocation[];
  /**
   * The per-location tier map `buildItinerary` takes. `everywhere` is used when the message named
   * no place (the change applies to every night).
   */
  readonly everyLocation: boolean;
}

/**
 * Turns a comfort preference into a plan for the builder.
 *
 * `places` are the mentions of the message that stated the preference (not of the whole
 * conversation): "cheaper hotel in Rubavu" then "and add a gorilla trek" must not move the
 * Musanze nights to the budget tier because the second message mentions Musanze.
 */
export function comfortPlan(
  request: Pick<ExtractedRequest, 'wantsCheaper' | 'wantsUpgrade'>,
  places: readonly string[],
  locations: readonly { readonly ref: string; readonly name: string }[],
): ComfortPlan {
  const tier = tierForPreference(request);
  if (tier === null) return { tier: null, locations: [], everyLocation: false };

  const resolved: ComfortLocation[] = [];
  for (const mention of places) {
    const row = resolveLocation(locations, mention);
    if (row === null) continue;
    if (resolved.some((entry) => entry.ref === row.ref)) continue;
    resolved.push({ ref: row.ref, name: row.name });
  }
  return { tier, locations: resolved, everyLocation: resolved.length === 0 };
}

/**
 * The `tierByLocation` map for `buildItinerary` from a plan.
 *
 * `null` when the plan changes nothing, so a caller can pass it straight through the optional
 * `BuildOptions.tierByLocation` without inventing an empty object.
 */
export function tierByLocationOf(
  plan: ComfortPlan,
  templateNights: readonly { readonly location_ref: string }[],
): Record<string, AccommodationTier> | null {
  if (plan.tier === null) return null;
  const tier = plan.tier;
  if (plan.everyLocation) {
    const map: Record<string, AccommodationTier> = {};
    for (const night of templateNights) map[night.location_ref] = tier;
    return Object.keys(map).length === 0 ? null : map;
  }
  const map: Record<string, AccommodationTier> = {};
  for (const night of templateNights) {
    if (plan.locations.some((entry) => entry.ref === night.location_ref)) {
      map[night.location_ref] = tier;
    }
  }
  return Object.keys(map).length === 0 ? null : map;
}

/** Comfort rank of a tier, cheapest first (`budget` < `mid` < `luxury`). */
export function tierRank(tier: AccommodationTier): number {
  return tier === 'budget' ? 0 : tier === 'mid' ? 1 : 2;
}

/**
 * The tiers a stated comfort preference may be built at, most faithful first.
 *
 * "Cheaper" means `budget` and nothing else: it must never return the tier the tourist asked to
 * leave. An upgrade may degrade when the requested tier cannot be organised (a lodge closed, a
 * room short), and `mid` is tried before `budget` because it is still the closest comfort.
 */
export function comfortTiers(preferred: AccommodationTier): readonly AccommodationTier[] {
  const rank = tierRank(preferred);
  return (['luxury', 'mid', 'budget'] as const).filter((tier) => tierRank(tier) <= rank);
}
