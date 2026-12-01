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
import type { ExtractedRequest } from './request';
import { type AgentTemplate, rankTemplates } from './templates';

/** Run fact: the validated trip the planner must amend (`trip.message`). */
export const REVISION_BASELINE_FACT_KEY = 'revision_baseline';

/** Defaults `validate_itinerary` / `revise_itinerary` inherit unless the model overrides them. */
export interface RevisionBaseline {
  readonly template_ref: string;
  readonly template_name: string | null;
  readonly start_date: string;
  readonly pax: number;
  readonly budget_cents: number | null;
  readonly drop_activity_refs: readonly string[];
  readonly tier_by_location: Record<string, AccommodationTier> | null;
  readonly vehicle_type: '4x4' | 'minibus' | null;
  /** Total the tourist was last quoted, in US cents; used to reject a “cheaper” revision that costs more. */
  readonly previous_total_cents: number | null;
}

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

/** Activity refs present on a built itinerary. */
export function activityRefsInItinerary(itinerary: Itinerary): ReadonlySet<string> {
  const refs = new Set<string>();
  for (const day of itinerary.days) {
    for (const step of day.steps) {
      if (step.kind === 'activity') refs.add(step.activityRef);
    }
  }
  return refs;
}

/**
 * Activities the template offers that the agreed itinerary no longer includes (e.g. gorillas
 * dropped to fit budget). A revision must keep that list — rebuilding with `[]` puts them back.
 */
export function dropActivityRefsCarried(
  previous: Itinerary,
  template: AgentTemplate,
): readonly string[] {
  const present = activityRefsInItinerary(previous);
  return template.activity_refs.filter((ref) => !present.has(ref));
}

export function revisionBaselineFromFacts(
  facts: Readonly<Record<string, unknown>> | undefined,
): RevisionBaseline | null {
  const raw = facts?.[REVISION_BASELINE_FACT_KEY];
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Partial<RevisionBaseline>;
  if (typeof candidate.template_ref !== 'string' || candidate.template_ref === '') return null;
  if (typeof candidate.start_date !== 'string' || candidate.start_date === '') return null;
  if (typeof candidate.pax !== 'number' || !Number.isFinite(candidate.pax)) return null;
  return {
    template_ref: candidate.template_ref,
    template_name: typeof candidate.template_name === 'string' ? candidate.template_name : null,
    start_date: candidate.start_date,
    pax: Math.trunc(candidate.pax),
    budget_cents:
      typeof candidate.budget_cents === 'number' && Number.isFinite(candidate.budget_cents)
        ? Math.trunc(candidate.budget_cents)
        : null,
    drop_activity_refs: Array.isArray(candidate.drop_activity_refs)
      ? candidate.drop_activity_refs.filter((ref): ref is string => typeof ref === 'string')
      : [],
    tier_by_location:
      typeof candidate.tier_by_location === 'object' && candidate.tier_by_location !== null
        ? (candidate.tier_by_location as Record<string, AccommodationTier>)
        : null,
    vehicle_type:
      candidate.vehicle_type === '4x4' || candidate.vehicle_type === 'minibus'
        ? candidate.vehicle_type
        : null,
    previous_total_cents:
      typeof candidate.previous_total_cents === 'number' &&
      Number.isFinite(candidate.previous_total_cents)
        ? Math.trunc(candidate.previous_total_cents)
        : null,
  };
}

export function buildRevisionBaseline(
  previous: Itinerary | null,
  request: ExtractedRequest,
  templates: readonly AgentTemplate[],
  accommodations: readonly AccommodationRow[],
  previousTotalCents: number | null,
): RevisionBaseline | null {
  if (previous === null || previous.templateRef === null) return null;
  const template = templates.find((row) => row.ref === previous.templateRef) ?? null;
  if (template === null) return null;
  const carried = carriedItinerary(previous, accommodations);
  return {
    template_ref: previous.templateRef,
    template_name: previous.templateName,
    start_date: previous.startDate,
    pax: previous.pax,
    budget_cents: request.budgetCents,
    drop_activity_refs: dropActivityRefsCarried(previous, template),
    tier_by_location: carried.tierByLocation,
    vehicle_type: carried.vehicleType,
    previous_total_cents: previousTotalCents,
  };
}

export type ValidateItineraryPartialInput = {
  readonly template_ref?: string | undefined;
  readonly start_date?: string | undefined;
  readonly pax?: number | undefined;
  readonly budget_cents?: number | undefined;
  readonly tier?: AccommodationTier | undefined;
  readonly drop_activity_refs?: string[] | undefined;
  readonly vehicle_type?: '4x4' | 'minibus' | undefined;
  readonly rooms?: number | undefined;
  readonly arrival_at?: string | undefined;
  readonly itinerary?: unknown;
};

export type ResolvedValidateItineraryInput = {
  readonly template_ref: string;
  readonly start_date: string;
  readonly pax: number;
  readonly budget_cents?: number | undefined;
  readonly tier?: AccommodationTier | undefined;
  readonly drop_activity_refs: string[];
  readonly vehicle_type?: '4x4' | 'minibus' | undefined;
  readonly rooms?: number | undefined;
  readonly arrival_at?: string | undefined;
  readonly itinerary?: unknown;
};

/**
 * Fills missing `validate_itinerary` fields from `revision_baseline` and the folded request.
 * Returns `null` and a list of missing fields when still incomplete.
 */
export function resolveValidateItineraryInput(
  partial: ValidateItineraryPartialInput,
  baseline: RevisionBaseline | null,
  request: ExtractedRequest | null,
  templates: readonly AgentTemplate[] = [],
):
  | { readonly ok: true; readonly input: ResolvedValidateItineraryInput }
  | { readonly ok: false; readonly missing: readonly string[] } {
  const missing: string[] = [];
  let templateRef = partial.template_ref ?? baseline?.template_ref;
  if ((templateRef === undefined || templateRef === '') && templates.length > 0) {
    const ranked = rankTemplates(templates, {
      days: request?.days ?? null,
      pax: request?.pax ?? 2,
      text: request?.text ?? '',
      locationRefs: request?.placeMentions ?? [],
    });
    templateRef = ranked[0]?.ref;
  }
  if (templateRef === undefined || templateRef === '') missing.push('template_ref');
  const startDate = partial.start_date ?? baseline?.start_date ?? request?.startDate ?? undefined;
  if (startDate === undefined || startDate === '') missing.push('start_date');
  const pax = partial.pax ?? baseline?.pax ?? request?.pax ?? undefined;
  if (pax === undefined || !Number.isFinite(pax)) missing.push('pax');
  if (missing.length > 0) return { ok: false, missing };
  const dropRefs =
    partial.drop_activity_refs !== undefined
      ? partial.drop_activity_refs
      : [...(baseline?.drop_activity_refs ?? [])];
  return {
    ok: true,
    input: {
      template_ref: templateRef as string,
      start_date: startDate as string,
      pax: Math.trunc(pax as number),
      ...(partial.budget_cents !== undefined
        ? { budget_cents: partial.budget_cents }
        : baseline?.budget_cents !== null && baseline?.budget_cents !== undefined
          ? { budget_cents: baseline.budget_cents }
          : request?.budgetCents !== null && request?.budgetCents !== undefined
            ? { budget_cents: request.budgetCents }
            : {}),
      ...(partial.tier !== undefined ? { tier: partial.tier } : {}),
      drop_activity_refs: dropRefs,
      ...(partial.vehicle_type !== undefined
        ? { vehicle_type: partial.vehicle_type }
        : baseline?.vehicle_type !== null && baseline?.vehicle_type !== undefined
          ? { vehicle_type: baseline.vehicle_type }
          : {}),
      ...(partial.rooms !== undefined ? { rooms: partial.rooms } : {}),
      ...(partial.arrival_at !== undefined ? { arrival_at: partial.arrival_at } : {}),
      ...(partial.itinerary !== undefined ? { itinerary: partial.itinerary } : {}),
    },
  };
}
