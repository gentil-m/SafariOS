/**
 * Planner tools (prompt.md §10, agent 1).
 *
 * Every handler is deterministic TypeScript over the ports; the LLM only chooses *which* to call
 * and *with what*. Two handlers are the load-bearing ones for R7/R8:
 *  - `get_trajet` reports a leg the operator does not sell (Kigali → Goma) as `offered: false`
 *    with `reason: "not_offered"`, and never a price;
 *  - `validate_itinerary` builds from a template and runs the real `validateItinerary`, so
 *    `route_not_offered`, `budget_exceeded` and `permit_unavailable` come from the contract,
 *    not from the model.
 */
import {
  type AccommodationTier,
  type ActivityRow,
  asCents,
  type Itinerary,
  type ItineraryValidation,
  isoDateSchema,
  parseItinerary,
  validateItinerary,
} from '@safarios/shared';
import { z } from 'zod';
import { resolveLocation } from '../../data/rows';
import { permitAvailability, roomsAvailability } from '../../domain/availability';
import { type Catalogue, itineraryContext, loadCatalogue } from '../../domain/catalogue';
import { honestItineraryTemplateName } from '../../domain/gorilla-budget';
import { comfortPlan, tierByLocationOf } from '../../domain/comfort';
import {
  activityLocationRef,
  buildItinerary,
  pickAccommodation,
} from '../../domain/itinerary-builder';
import {
  type ExtractedRequest,
  extractedRequestFromFacts,
  extractRequest,
  parseItineraryValue,
  previousItineraryFromFacts,
  requestScopeOf,
} from '../../domain/request';
import {
  buildRevisionBaseline,
  carriedItinerary,
  REVISION_BASELINE_FACT_KEY,
  type ResolvedValidateItineraryInput,
  type RevisionBaseline,
  resolveValidateItineraryInput,
  revisionBaselineFromFacts,
} from '../../domain/revision';
import { type AgentTemplate, rankTemplates, scoreTemplate } from '../../domain/templates';
import { fail, succeed } from '../../errors';
import type { AgentContext } from '../../ports';
import { defineTool, type ToolSpec } from '../../tools/define';
import { searchRouteServicesTool } from '../route-services-tool';

/* ------------------------------------------------------------------------- */
/* Schemas                                                                   */
/* ------------------------------------------------------------------------- */

const tierSchema = z.enum(['budget', 'mid', 'luxury']);
const vehicleTypeSchema = z.enum(['4x4', 'minibus']);

const extractRequestInput = z
  .object({
    text: z.string().min(1).max(4000).describe('The tourist message, verbatim.'),
  })
  .strict();

const listTemplatesInput = z
  .object({
    text: z
      .string()
      .max(4000)
      .optional()
      .describe(
        'The tourist request, used to rank the templates. Omit to list them in file order.',
      ),
    days: z.number().int().min(1).max(30).optional().describe('Trip length in days, if stated.'),
    location_refs: z
      .array(z.string().min(1))
      .max(12)
      .optional()
      .describe('Location refs or names the tourist mentioned.'),
  })
  .strict();

const searchLocationsInput = z
  .object({
    query: z
      .string()
      .max(120)
      .optional()
      .describe('Free text to match against the place name or region. Omit to list every place.'),
    kind: z
      .enum(['city', 'park', 'lake', 'border'])
      .optional()
      .describe('Restrict to one kind of place.'),
  })
  .strict();

const searchActivitiesInput = z
  .object({
    location: z
      .string()
      .min(1)
      .optional()
      .describe('Location ref or name; matches the activity area.'),
    park_ref: z.string().min(1).optional().describe('Park ref, when known.'),
  })
  .strict();

const searchAccommodationsInput = z
  .object({
    location: z.string().min(1).describe('Location ref or name of the area.'),
    tier: tierSchema.optional().describe('Comfort tier the tourist wants.'),
    dates: z
      .array(isoDateSchema)
      .max(60)
      .optional()
      .describe('Nights to check availability for. Omit to skip the availability check.'),
    rooms: z.number().int().min(1).max(20).optional().describe('Rooms needed per night.'),
  })
  .strict();

const getTrajetInput = z
  .object({
    from: z.string().min(1).describe('Departure location ref or name.'),
    to: z.string().min(1).describe('Arrival location ref or name.'),
    vehicle_type: vehicleTypeSchema
      .optional()
      .describe('Vehicle category; the tool reports both when omitted.'),
  })
  .strict();

const checkPermitInput = z
  .object({
    permit_type: z
      .string()
      .min(1)
      .describe('Permit type name or ref, e.g. "gorilla" or pmt_01....'),
    date: isoDateSchema.describe('Trek day, YYYY-MM-DD.'),
    qty: z.number().int().min(1).max(30).describe('Number of permits needed.'),
  })
  .strict();

const validateItineraryInput = z
  .object({
    template_ref: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Ref of the template to build from (R12). On a revision omit it: `revision_baseline` supplies the agreed template.',
      ),
    start_date: isoDateSchema
      .optional()
      .describe('First day of the trip, YYYY-MM-DD. On a revision omit to keep the agreed date.'),
    pax: z
      .number()
      .int()
      .min(1)
      .max(30)
      .optional()
      .describe('Travellers. On a revision omit to keep the agreed party.'),
    budget_cents: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Tourist budget in US cents (integer). Omit when the tourist gave none.'),
    tier: tierSchema
      .optional()
      .describe('Force one comfort tier for every night — the lever to fit a budget.'),
    drop_activity_refs: z
      .array(z.string().min(1))
      .max(12)
      .optional()
      .describe(
        'Activity refs to leave out. On a revision omit to keep the same drops as the agreed trip (e.g. gorillas removed for budget).',
      ),
    vehicle_type: vehicleTypeSchema.optional(),
    rooms: z.number().int().min(1).max(20).optional().describe('Rooms per night.'),
    arrival_at: z
      .string()
      .min(1)
      .optional()
      .describe('Day-1 pickup datetime, ISO 8601 UTC (the tourist arrival).'),
    itinerary: z
      .unknown()
      .optional()
      .describe('An itinerary to validate as-is instead of building one from the template.'),
  })
  .strict();

/* ------------------------------------------------------------------------- */
/* Output types                                                              */
/* ------------------------------------------------------------------------- */

export interface ExtractedRequestOutput extends ExtractedRequest {
  /** Places resolved to catalogue refs. */
  readonly resolvedPlaces: readonly { readonly ref: string; readonly name: string }[];
  /** Same budget in dollars, for display only — the agents never compute with it. */
  readonly budgetUsd: number | null;
  /**
   * `true` when the values come from the **conversation** rather than from the message alone
   * (`trip.message`: the orchestrator folded every message of the trip). A revision says
   * "cheaper hotel in Rubavu" and states no pax, no days and no places; answering that with the
   * message alone is how a six-day trip became a three-day one.
   */
  readonly fromConversation: boolean;
  /** Present on `trip.message` when the trip already has a validated itinerary to amend. */
  readonly revisionBaseline: RevisionBaseline | null;
}

export interface ItineraryTemplateSummary {
  readonly ref: string;
  readonly name: string;
  readonly days: number;
  readonly score: number;
  readonly summary: string;
  readonly locationRefs: readonly string[];
  readonly notes: string;
}

export interface TrajetOption {
  readonly vehicleType: '4x4' | 'minibus';
  readonly offered: boolean;
  readonly reason: 'not_offered' | null;
  readonly why: 'missing' | 'inactive' | 'on_quote' | null;
  readonly durationMinutes: number | null;
  readonly pricePerVehicleCents: number | null;
  readonly notes: string | null;
  readonly ref: string | null;
}

export interface GetTrajetOutput {
  readonly from: { readonly ref: string; readonly name: string };
  readonly to: { readonly ref: string; readonly name: string };
  readonly offered: boolean;
  readonly options: readonly TrajetOption[];
  /** Ready-to-repeat sentence when the route is not sold (R8); `null` otherwise. */
  readonly message: string | null;
}

export interface ValidateItineraryOutput {
  readonly valid: boolean;
  readonly templateRef: string | null;
  readonly templateName: string | null;
  readonly startDate: string;
  readonly endDate: string;
  readonly pax: number;
  readonly totalCents: number | null;
  readonly violations: ItineraryValidation['violations'];
  readonly unpricedLegs: readonly {
    readonly from: string;
    readonly to: string;
    readonly day: number;
  }[];
  readonly itinerary: Itinerary;
  readonly plannerHints?: Readonly<Record<string, unknown>>;
}

/* ------------------------------------------------------------------------- */
/* Handlers                                                                  */
/* ------------------------------------------------------------------------- */

/** Templates of this run. Supplied by the caller: they are data, not a Workpeg table. */
export function templatesOf(context: AgentContext): readonly AgentTemplate[] {
  return context.templates ?? [];
}

async function extractRequestHandler(
  input: { text: string },
  context: AgentContext,
): Promise<{ ok: true; output: ExtractedRequestOutput }> {
  // The conversation of the trip, when the orchestrator resolved one: a revision states only what
  // it changes, and the pax/days/places the tourist already agreed to live in the earlier messages.
  const conversation = extractedRequestFromFacts(context.facts);
  const extracted = conversation ?? extractRequest(input.text);
  const catalogue = await loadCatalogue(context);
  const resolved = extracted.placeMentions
    .map((mention) => resolveLocation(catalogue.locations, mention))
    .filter((row): row is NonNullable<typeof row> => row !== null)
    .map((row) => ({ ref: row.ref, name: row.name }));

  return succeed({
    ...extracted,
    resolvedPlaces: resolved,
    budgetUsd: extracted.budgetCents === null ? null : extracted.budgetCents / 100,
    fromConversation: conversation !== null,
    revisionBaseline: revisionBaselineFromFacts(context.facts),
  });
}

async function listTemplatesHandler(
  input: {
    text?: string | undefined;
    days?: number | undefined;
    location_refs?: string[] | undefined;
  },
  context: AgentContext,
): Promise<{ ok: true; output: ItineraryTemplateSummary[] }> {
  const templates = templatesOf(context);
  const catalogue = await loadCatalogue(context);
  // The conversation of the trip wins over the message: a revision ("cheaper hotel in Rubavu")
  // names no days and no places, so ranking the templates against it alone would offer a short
  // safari for a six-day gorillas request (the A1 defect).
  const conversation = extractedRequestFromFacts(context.facts);
  const resolvedRefs = (input.location_refs ?? []).map(
    (entry) => resolveLocation(catalogue.locations, entry)?.ref ?? entry,
  );

  const text = conversation?.text ?? input.text;
  const days = conversation?.days ?? input.days ?? null;
  const request = {
    days,
    pax: conversation?.pax ?? 2,
    text: text ?? '',
    locationRefs: resolvedRefs,
  };
  // Ranking needs a request; without one the file order is the honest answer.
  const ranked =
    text === undefined && input.days === undefined ? templates : rankTemplates(templates, request);

  return succeed(
    ranked.map((template) => ({
      ref: template.ref,
      name: template.name,
      days: template.days,
      score: Number(scoreTemplate(template, request).toFixed(3)),
      summary: template.summary,
      locationRefs: template.location_refs,
      notes: template.notes,
    })),
  );
}

async function searchLocationsHandler(
  input: { query?: string | undefined; kind?: 'city' | 'park' | 'lake' | 'border' | undefined },
  context: AgentContext,
) {
  const catalogue = await loadCatalogue(context);
  const needle = input.query?.trim().toLowerCase() ?? '';
  const rows = catalogue.locations
    .filter((row) => input.kind === undefined || row.kind === input.kind)
    .filter(
      (row) =>
        needle === '' ||
        row.name.toLowerCase().includes(needle) ||
        row.region.toLowerCase().includes(needle),
    );
  return succeed({ locations: rows, count: rows.length });
}

async function searchActivitiesHandler(
  input: { location?: string | undefined; park_ref?: string | undefined },
  context: AgentContext,
) {
  const catalogue = await loadCatalogue(context);
  const location =
    input.location === undefined ? null : resolveLocation(catalogue.locations, input.location);
  if (input.location !== undefined && location === null) {
    return fail('not_found', `Unknown location "${input.location}".`, {
      known: catalogue.locations.map((row) => row.name),
    });
  }

  const matchArea = (activity: ActivityRow): boolean => {
    if (input.park_ref !== undefined) return activity.park_ref === input.park_ref;
    if (location === null) return true;
    return activityLocationRef(activity, catalogue.parks) === location.ref;
  };

  const rows = catalogue.activities.filter(matchArea);
  return succeed({
    activities: rows.map((activity) => ({
      ref: activity.ref,
      name: activity.name,
      parkRef: activity.park_ref,
      locationRef: activity.location_ref,
      startTime: activity.start_time,
      durationMinutes: activity.duration_minutes,
      pricePerPersonCents: activity.price_usd_per_person,
      permitTypeRef: activity.permit_type_ref,
      requiresGuide: activity.requires_guide,
    })),
    count: rows.length,
  });
}

async function searchAccommodationsHandler(
  input: {
    location: string;
    tier?: AccommodationTier | undefined;
    dates?: string[] | undefined;
    rooms?: number | undefined;
  },
  context: AgentContext,
) {
  const catalogue = await loadCatalogue(context);
  const location = resolveLocation(catalogue.locations, input.location);
  if (location === null) {
    return fail('not_found', `Unknown location "${input.location}".`, {
      known: catalogue.locations.map((row) => row.name),
    });
  }

  const candidates = catalogue.accommodations
    .filter((row) => row.location_ref === location.ref)
    .filter((row) => input.tier === undefined || row.tier === input.tier)
    .sort((a, b) => a.price_per_night_usd - b.price_per_night_usd || (a.ref < b.ref ? -1 : 1));

  const rooms = input.rooms ?? 1;
  const dates = input.dates ?? [];

  const results = candidates.map((accommodation) => {
    const checks = dates.map((date) =>
      roomsAvailability({
        accommodation,
        bookings: catalogue.bookings,
        date,
        requested: rooms,
        excludeTripRef: context.tripRef,
      }),
    );
    const availableRooms = checks.reduce<number | null>(
      (min, check) => (min === null ? check.available : Math.min(min, check.available)),
      null,
    );
    return {
      ref: accommodation.ref,
      name: accommodation.name,
      tier: accommodation.tier,
      pricePerNightCents: accommodation.price_per_night_usd,
      roomsTotal: accommodation.rooms_total,
      commissionPct: accommodation.commission_pct,
      available: checks.every((check) => check.ok),
      availableRooms,
    };
  });

  return succeed({
    location: { ref: location.ref, name: location.name },
    roomsRequested: rooms,
    datesChecked: dates,
    accommodations: results,
  });
}

async function getTrajetHandler(
  input: { from: string; to: string; vehicle_type?: '4x4' | 'minibus' | undefined },
  context: AgentContext,
): Promise<{ ok: true; output: GetTrajetOutput } | ReturnType<typeof fail>> {
  const catalogue = await loadCatalogue(context);
  const from = resolveLocation(catalogue.locations, input.from);
  const to = resolveLocation(catalogue.locations, input.to);
  if (from === null || to === null) {
    return fail(
      'not_found',
      `Unknown location: ${from === null ? `"${input.from}"` : `"${input.to}"`}.`,
      { known: catalogue.locations.map((row) => row.name) },
    );
  }
  if (from.ref === to.ref) {
    return fail('invalid_arguments', 'The departure and the arrival are the same place.');
  }

  const wanted: readonly ('4x4' | 'minibus')[] =
    input.vehicle_type === undefined ? ['4x4', 'minibus'] : [input.vehicle_type];

  const options: TrajetOption[] = wanted.map((vehicleType) => {
    const row = catalogue.trajets.find(
      (trajet) =>
        trajet.depart === from.ref &&
        trajet.arrivee === to.ref &&
        trajet.type_vehicule === vehicleType,
    );
    if (row === undefined) {
      return {
        vehicleType,
        offered: false,
        reason: 'not_offered',
        why: 'missing',
        durationMinutes: null,
        pricePerVehicleCents: null,
        notes: null,
        ref: null,
      };
    }
    const offered = row.actif && !row.sur_devis;
    return {
      vehicleType,
      offered,
      reason: offered ? null : 'not_offered',
      why: offered ? null : row.sur_devis ? 'on_quote' : 'inactive',
      durationMinutes: row.duree_minutes,
      pricePerVehicleCents: offered ? row.prix_usd : null,
      notes: row.notes_touriste,
      ref: row.ref,
    };
  });

  const anyOffered = options.some((option) => option.offered);
  return succeed({
    from: { ref: from.ref, name: from.name },
    to: { ref: to.ref, name: to.name },
    offered: anyOffered,
    options,
    message: anyOffered
      ? null
      : `The route ${from.name} → ${to.name} is not offered yet. Contact the operator to discuss it; there is no price for it.`,
  });
}

async function checkPermitHandler(
  input: { permit_type: string; date: string; qty: number },
  context: AgentContext,
) {
  const catalogue = await loadCatalogue(context);
  const needle = input.permit_type.trim().toLowerCase();
  const permitType =
    catalogue.permitTypes.find((row) => row.ref === input.permit_type) ??
    catalogue.permitTypes.find((row) => row.name.toLowerCase().includes(needle)) ??
    null;
  if (permitType === null) {
    return fail('not_found', `Unknown permit type "${input.permit_type}".`, {
      known: catalogue.permitTypes.map((row) => row.name),
    });
  }
  const check = permitAvailability(
    catalogue.permitAvailability,
    permitType.ref,
    input.date,
    input.qty,
  );
  return succeed({
    permitType: { ref: permitType.ref, name: permitType.name, minAge: permitType.min_age },
    date: input.date,
    requested: input.qty,
    available: check.available,
    ok: check.ok,
    reason: check.reason,
    pricePerPermitCents: permitType.price_usd_foreign,
    notes: permitType.notes,
  });
}

/**
 * Builds an itinerary from a template and validates it with the contract.
 *
 * When `itinerary` is supplied it is validated as-is (the model may have adapted one), otherwise
 * the deterministic builder produces it — which is also the fallback path, so both go through the
 * exact same validation.
 *
 * **A comfort preference the tourist stated is not the model's to drop.** "Cheaper hotel in
 * Rubavu" is in the request (`wantsCheaper` + the place), so the tier it asks for is applied to the
 * nights it names whatever `tier` argument the model passes — a revision that comes back at the
 * same price is not the revision the tourist asked for (the A1 defect). The model may still ask for
 * an *upgrade* tier and gets it; it cannot quietly plan a cheaper trip as a luxury one.
 */
const reviseItineraryFields = z
  .object({
    tier: tierSchema
      .optional()
      .describe(
        'Override comfort tier for nights the tourist did not name in their message (rare). Prefer omitting: scoped cheaper/upgrade is applied automatically.',
      ),
    location_ref: z
      .string()
      .min(1)
      .optional()
      .describe('When set with `tier`, retier only this place; otherwise inherit the agreed trip.'),
    drop_activity_refs: z.array(z.string().min(1)).optional(),
    drop_activity_ref: z.string().min(1).optional(),
  })
  .strict();

const reviseItineraryInput = z.preprocess((raw) => {
  if (typeof raw !== 'object' || raw === null) return raw;
  const input = raw as Record<string, unknown>;
  const plural = input['drop_activity_refs'];
  const single = input['drop_activity_ref'];
  if (plural !== undefined) return input;
  if (typeof single === 'string') {
    const { drop_activity_ref: _drop, ...rest } = input;
    return { ...rest, drop_activity_refs: [single] };
  }
  return input;
}, reviseItineraryFields);

async function validateItineraryHandler(
  input: z.infer<typeof validateItineraryInput>,
  context: AgentContext,
) {
  const templates = templatesOf(context);
  const baseline = revisionBaselineFromFacts(context.facts);
  const conversation = extractedRequestFromFacts(context.facts);
  const resolved = resolveValidateItineraryInput(input, baseline, conversation, templates);
  if (!resolved.ok) {
    return fail(
      'invalid_arguments',
      `Champ(s) manquant(s) : ${resolved.missing.join(', ')}. Sur une révision, appelez revise_itinerary ou validate_itinerary sans repartir d'un nouveau template — les valeurs de revision_baseline (${REVISION_BASELINE_FACT_KEY}) complètent les champs absents.`,
      { missing: resolved.missing, revision_baseline: baseline },
    );
  }
  return runValidateItinerary(resolved.input, context, baseline, conversation);
}

async function reviseItineraryHandler(
  input: z.infer<typeof reviseItineraryInput>,
  context: AgentContext,
) {
  const baseline = revisionBaselineFromFacts(context.facts);
  if (baseline === null) {
    return fail(
      'invalid_arguments',
      'revise_itinerary is only for trip revisions. Use validate_itinerary with template_ref, start_date and pax for a new request.',
    );
  }
  const extraDrops = input.drop_activity_refs ?? [];
  const partial: z.infer<typeof validateItineraryInput> = {
    template_ref: baseline.template_ref,
    start_date: baseline.start_date,
    pax: baseline.pax,
    drop_activity_refs: [...new Set([...baseline.drop_activity_refs, ...extraDrops])],
    ...(input.tier !== undefined ? { tier: input.tier } : {}),
  };
  const conversation = extractedRequestFromFacts(context.facts);
  const templates = templatesOf(context);
  const resolved = resolveValidateItineraryInput(partial, baseline, conversation, templates);
  if (!resolved.ok) {
    return fail('invalid_arguments', `Champ(s) manquant(s) : ${resolved.missing.join(', ')}.`, {
      missing: resolved.missing,
    });
  }
  return runValidateItinerary(resolved.input, context, baseline, conversation);
}

function suggestDropActivities(
  itinerary: Itinerary,
  activities: readonly ActivityRow[],
  alreadyDropped: readonly string[],
): readonly {
  readonly ref: string;
  readonly name: string;
  readonly pricePerPersonCents: number;
}[] {
  const inTrip = new Set<string>();
  for (const day of itinerary.days) {
    for (const step of day.steps) {
      if (step.kind === 'activity') inTrip.add(step.activityRef);
    }
  }
  return activities
    .filter((row) => inTrip.has(row.ref) && !alreadyDropped.includes(row.ref))
    .sort((left, right) => {
      const leftOptional = left.permit_type_ref === null ? 1 : 0;
      const rightOptional = right.permit_type_ref === null ? 1 : 0;
      if (leftOptional !== rightOptional) return rightOptional - leftOptional;
      return right.price_usd_per_person - left.price_usd_per_person;
    })
    .map((row) => ({
      ref: row.ref,
      name: row.name,
      pricePerPersonCents: row.price_usd_per_person,
    }))
    .slice(0, 6);
}

function buildPlannerHints(
  itinerary: Itinerary,
  validation: ItineraryValidation,
  input: ResolvedValidateItineraryInput,
  activities: readonly ActivityRow[],
): Record<string, unknown> {
  const hints: Record<string, unknown> = {};
  const budget = validation.violations.find((violation) => violation.code === 'budget_exceeded');
  if (budget !== undefined && 'overByCents' in budget) {
    hints['budget_over_by_cents'] = budget.overByCents;
    hints['budget_cents'] = budget.budgetCents;
    hints['suggested_drop_activity_refs'] = suggestDropActivities(
      itinerary,
      activities,
      input.drop_activity_refs,
    );
    hints['next_steps'] = [
      'Add optional activities to drop_activity_refs (start with suggested_drop_activity_refs).',
      'Or lower tier for one location, then call validate_itinerary again.',
    ];
  }
  if (!validation.valid) {
    hints['violation_codes'] = validation.violations.map((violation) => violation.code);
  }
  return hints;
}

async function runValidateItinerary(
  input: ResolvedValidateItineraryInput,
  context: AgentContext,
  baseline: ReturnType<typeof revisionBaselineFromFacts>,
  conversation: ReturnType<typeof extractedRequestFromFacts>,
) {
  const catalogue = await loadCatalogue(context);
  const templates = templatesOf(context);
  const template = templates.find((row) => row.ref === input.template_ref);
  if (template === undefined) {
    return fail('not_found', `Unknown template "${input.template_ref}".`, {
      known: templates.map((row) => ({ ref: row.ref, name: row.name })),
    });
  }

  // The tourist's own comfort preference: the folded conversation when the orchestrator resolved
  // one, otherwise there is none to enforce and the `tier` argument stands alone.
  const comfort = comfortForTemplate(context, catalogue.locations, template.nights);
  // A revision amends the trip the tourist already has: its comfort tiers and its vehicle category
  // are carried over, so "cheaper hotel in Rubavu" cannot come back $597 more expensive because the
  // rest of the plan was silently rebuilt from the template's defaults.
  const carried = carriedItinerary(
    parseItineraryValue(previousItineraryFromFacts(context.facts)),
    catalogue.accommodations,
  );
  const carriedTiers: Record<string, AccommodationTier> =
    carried.tierByLocation === null ? {} : { ...carried.tierByLocation };
  // The model's `tier` decides the nights the tourist did not speak about — and it decides **none**
  // of them when the tourist did speak: "cheaper hotel in Rubavu" is a scope, so a blanket
  // `tier: budget` from the model must not quietly lower Musanze as well.
  if (input.tier !== undefined && comfort.tierByLocation === null) {
    for (const night of template.nights) carriedTiers[night.location_ref] = input.tier;
  }
  const tierByLocation = { ...carriedTiers, ...(comfort.tierByLocation ?? {}) };
  const appliedTiers = Object.keys(tierByLocation).length === 0 ? null : tierByLocation;

  const built = buildItinerary(
    {
      locations: catalogue.locations,
      trajets: catalogue.trajets,
      accommodations: catalogue.accommodations,
      activities: catalogue.activities,
      parks: catalogue.parks,
      permitTypes: catalogue.permitTypes,
      permitAvailability: catalogue.permitAvailability,
      bookings: catalogue.bookings,
      settings: {
        maxDrivingMinutesPerDay: catalogue.settings.maxDrivingMinutesPerDay,
        earlyTrekBefore: catalogue.settings.earlyTrekBefore,
        marginPct: catalogue.pricing.marginPct,
        taxPct: catalogue.pricing.taxPct,
        depositPct: catalogue.pricing.depositPct,
      },
    },
    {
      template,
      startDate: input.start_date,
      pax: input.pax,
      budgetCents: input.budget_cents === undefined ? undefined : asCents(input.budget_cents),
      // A stated cheaper/upgrade preference decides the tier of the nights it names; the model's
      // `tier` decides the others (it is otherwise just a way to fit a budget); and the carried
      // itinerary decides every night the revision did not touch.
      tier: appliedTiers === null ? (input.tier ?? null) : null,
      ...(appliedTiers === null ? {} : { tierByLocation: appliedTiers }),
      vehicleType: carried.vehicleType ?? input.vehicle_type ?? null,
      dropActivityRefs: input.drop_activity_refs ?? [],
      ...(input.rooms === undefined ? {} : { rooms: input.rooms }),
      arrivalAt: input.arrival_at ?? null,
    },
  );

  let itinerary: Itinerary;
  if (input.itinerary === undefined) {
    itinerary = built.itinerary;
  } else {
    const supplied = parseSuppliedItinerary(input.itinerary);
    if (!supplied.ok) return fail('invalid_arguments', supplied.message);
    itinerary = supplied.itinerary;
  }

  const dropRefs = input.drop_activity_refs ?? [];
  itinerary = honestItineraryTemplateName(
    itinerary,
    dropRefs,
    input.budget_cents === undefined ? undefined : asCents(input.budget_cents),
  );
  const validation = validateWithContext(itinerary, catalogue, templates);
  if (
    conversation?.wantsCheaper === true &&
    baseline?.previous_total_cents !== null &&
    baseline?.previous_total_cents !== undefined &&
    validation.totalCents !== null &&
    validation.totalCents > baseline.previous_total_cents
  ) {
    return fail(
      'revision_price_increase',
      `This revision would cost more than the trip the tourist already has (${String(baseline.previous_total_cents)} → ${String(validation.totalCents)} cents). Keep template_ref ${baseline.template_ref}, drop_activity_refs ${JSON.stringify([...baseline.drop_activity_refs])}, and only lower the hotel tier for the place they named — do not re-add dropped activities or rebuild from the template defaults.`,
      {
        previous_total_cents: baseline.previous_total_cents,
        attempted_total_cents: validation.totalCents,
        revision_baseline: baseline,
      },
    );
  }
  const plannerHints = buildPlannerHints(itinerary, validation, input, catalogue.activities);
  const output: ValidateItineraryOutput = {
    valid: validation.valid,
    templateRef: itinerary.templateRef,
    templateName: itinerary.templateName,
    startDate: itinerary.startDate,
    endDate: itinerary.endDate,
    pax: itinerary.pax,
    totalCents: validation.totalCents,
    violations: validation.violations,
    unpricedLegs: built.unpricedLegs.map((leg) => ({
      from: leg.from,
      to: leg.to,
      day: leg.day,
    })),
    itinerary,
    plannerHints,
  };
  return succeed(output);
}

/**
 * The comfort the planner should apply for one template: whether the tourist stated a preference,
 * and the tier of each night that answers it.
 *
 * `stated: false` means the run has no folded conversation (a single-message run, the smoke script,
 * a unit test) or the tourist said nothing about comfort — there is then nothing to enforce, and
 * the Planner tool's `tier` argument stands alone. When a preference *is* stated, the model's
 * `tier` cannot override the nights it names: "cheaper hotel in Rubavu" lowers Rubavu, and a
 * pricier tier for the rest is still the tourist's call only if they asked for it (the A1 defect:
 * a revision that came back at the same price is not the revision they asked for).
 */
function comfortForTemplate(
  context: AgentContext,
  locations: readonly { readonly ref: string; readonly name: string }[],
  nights: readonly { readonly location_ref: string }[],
): { readonly stated: boolean; readonly tierByLocation: Record<string, AccommodationTier> | null } {
  const conversation = extractedRequestFromFacts(context.facts);
  if (conversation === null) return { stated: false, tierByLocation: null };
  const scope =
    context.facts?.['request_scope_places'] === undefined
      ? conversation.placeMentions
      : requestScopeOf(context.facts);
  const plan = comfortPlan(conversation, scope, locations);
  if (plan.tier === null) return { stated: false, tierByLocation: null };
  return { stated: true, tierByLocation: tierByLocationOf(plan, nights) };
}

/** Parses an itinerary the model supplied; a typed failure instead of a thrown zod error. */
function parseSuppliedItinerary(
  value: unknown,
):
  | { readonly ok: true; readonly itinerary: Itinerary }
  | { readonly ok: false; readonly message: string } {
  try {
    return { ok: true, itinerary: parseItinerary(value) };
  } catch (error) {
    return {
      ok: false,
      message: `The itinerary you supplied is not a valid Itinerary object: ${
        error instanceof Error ? error.message : String(error)
      }`,
    };
  }
}

/** Runs `validateItinerary` with the context assembled from a catalogue. */ export function validateWithContext(
  itinerary: Itinerary,
  catalogue: Catalogue,
  templates: readonly AgentTemplate[],
): ItineraryValidation {
  return validateItinerary(itinerary, itineraryContext(catalogue, templates));
}

/* ------------------------------------------------------------------------- */
/* The toolset                                                               */
/* ------------------------------------------------------------------------- */

export const plannerTools: readonly ToolSpec[] = [
  defineTool({
    name: 'extract_request',
    description:
      'Parses the tourist message into pax, days, budget (integer US cents), start date, places and interests, and resolves the places against the catalogue. Call this first; never guess these values.',
    schema: extractRequestInput,
    handler: extractRequestHandler,
  }),
  defineTool({
    name: 'list_itinerary_templates',
    description:
      'The prepared itinerary templates (3-10 days), ranked against the request. Pick the first one that matches; never build an itinerary from scratch.',
    schema: listTemplatesInput,
    handler: listTemplatesHandler,
  }),
  defineTool({
    name: 'search_locations',
    description: 'Places the operator sells: cities, parks, lakes and borders.',
    schema: searchLocationsInput,
    handler: searchLocationsHandler,
  }),
  defineTool({
    name: 'search_activities',
    description:
      'Activities available in an area, with their duration, price per person and required permit.',
    schema: searchActivitiesInput,
    handler: searchActivitiesHandler,
  }),
  defineTool({
    name: 'search_accommodations',
    description:
      'Hotels in an area, by comfort tier, with room availability for the given nights. Prices are the partner cost per room per night in US cents. These are the hotels an itinerary may reference.',
    schema: searchAccommodationsInput,
    handler: searchAccommodationsHandler,
  }),
  searchRouteServicesTool,
  defineTool({
    name: 'get_trajet',
    description:
      'The operator fixed price and drive time for one leg. Returns offered=false when the route is not sold: then say the route is not offered yet and invite the tourist to contact the operator. Never estimate a price.',
    schema: getTrajetInput,
    handler: getTrajetHandler,
  }),
  defineTool({
    name: 'check_permit_availability',
    description:
      'Permits left for a permit type on one date. A missing inventory row means zero available.',
    schema: checkPermitInput,
    handler: checkPermitHandler,
  }),
  defineTool({
    name: 'revise_itinerary',
    description:
      'On a trip revision (`revision_baseline` in run facts), rebuilds the **agreed** itinerary and applies only the tourist’s change (e.g. a cheaper hotel in one city). Call this instead of picking a new template. Inherits template, dates, pax, dropped activities and vehicle from the baseline.',
    schema: reviseItineraryInput,
    handler: reviseItineraryHandler,
  }),
  defineTool({
    name: 'validate_itinerary',
    description:
      'Builds the itinerary of a template for the dates and pax, then validates it with the operator rules (driving time, early trek, permits, rooms, priced routes, budget). On a revision omit template_ref, start_date and pax to inherit revision_baseline, or call revise_itinerary. Returns the violations to fix and the computed total. Nothing you write is accepted unless this returns valid=true.',
    schema: validateItineraryInput,
    handler: validateItineraryHandler,
  }),
];

/** Exported for the tests: the accommodation used for a `(location, tier)` night. */
export {
  buildRevisionBaseline,
  pickAccommodation,
  REVISION_BASELINE_FACT_KEY,
  revisionBaselineFromFacts,
};
