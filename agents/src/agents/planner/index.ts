/**
 * Planner agent entry point (prompt.md §10, agent 1; §10.1 deterministic fallback).
 *
 * Two things happen here:
 *  1. the LLM is asked to pick a template and iterate with the tools;
 *  2. the **structured output is never taken from the model's prose** — it is taken from the
 *     `validate_itinerary` tool result, i.e. from an itinerary that `shared/itinerary.ts` accepted.
 *
 * If the model fails, times out or produces nothing usable, `planDeterministically` runs: the
 * closest template, adapted to the dates and pax, validated; if it does not validate, the next
 * template; if it is over budget, a lower tier; then optional activities are dropped. That is the
 * same code the smoke script and the demo rely on, so the demo cannot be blocked by the LLM.
 */

import type { AccommodationTier, Itinerary, ItineraryValidation } from '@safarios/shared';
import { type Cents, formatUsd } from '@safarios/shared';
import { resolveLocation } from '../../data/rows';
import { type Catalogue, loadCatalogue } from '../../domain/catalogue';
import { type ComfortPlan, comfortPlan, comfortTiers } from '../../domain/comfort';
import { buildItinerary } from '../../domain/itinerary-builder';
import type { ExtractedRequest } from '../../domain/request';
import {
  parseItineraryValue,
  previousItineraryFromFacts,
  requestOfRun,
  requestScopeOf,
} from '../../domain/request';
import { carriedItinerary, revisedTiers, revisionBaselineFromFacts } from '../../domain/revision';
import type { AgentTemplate } from '../../domain/templates';
import { rankTemplates } from '../../domain/templates';
import type { ToolCallRecord } from '../../llm/openrouter';
import type { AgentContext } from '../../ports';
import {
  type AgentDefinition,
  type AgentRunInput,
  type AgentRunResult,
  type BoundAgent,
  createAgent,
  type LlmRunner,
} from '../harness';
import { promptSource } from './prompt.generated';
import type { ValidateItineraryOutput } from './tools';
import { plannerTools, templatesOf, validateWithContext } from './tools';

/** What the Planner hands to Finance. */
export interface PlannerOutput {
  readonly itinerary: Itinerary;
  readonly validation: ItineraryValidation;
  /** Total computed by validation, in cents; `null` when a route was not priced. */
  readonly totalCents: number | null;
  readonly templateRef: string | null;
  readonly templateName: string | null;
  readonly language: string;
  /** Why the planner could not produce an acceptable itinerary, when it could not. */
  readonly blockedBecause: string | null;
  /** The budget the tourist stated, when the itinerary was judged against it. */
  readonly budgetNoteCents: number | null;
  /**
   * How far over the stated budget the quote is, in cents; `null` when within budget or unknown.
   * Displayed to the tourist — never acted on by inventing a cheaper price.
   */
  readonly budgetOverrunCents: number | null;
}

/** Reads the accepted itinerary out of the tool log — the only trustworthy source. */
export function plannerOutputFromToolCalls(
  toolCalls: readonly ToolCallRecord[],
  request: ExtractedRequest,
): PlannerOutput | null {
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const record = toolCalls[index];
    if (
      record === undefined ||
      (record.tool !== 'validate_itinerary' && record.tool !== 'revise_itinerary') ||
      record.status !== 'ok'
    ) {
      continue;
    }
    const output = record.output as { ok?: boolean; output?: ValidateItineraryOutput } | null;
    if (output?.ok !== true || output.output === undefined) continue;
    const validated = output.output;
    if (
      !validated.valid ||
      !itineraryAcceptable(
        {
          valid: validated.valid,
          violations: validated.violations,
          totalCents: validated.totalCents === null ? null : (validated.totalCents as Cents),
        },
        request.budgetCents,
      )
    ) {
      continue;
    }
    const overrun = validated.violations.find((violation) => violation.code === 'budget_exceeded');
    const dropRefs = dropActivityRefsFromToolInput(record.input);
    const budgetNote =
      request.budgetCents ??
      (overrun !== undefined && 'budgetCents' in overrun ? overrun.budgetCents : null);
    const gorillaDropped = droppedGorillaForBudget(validated.itinerary, dropRefs, budgetNote);
    const templateName = gorillaDropped
      ? templateNameWithoutDroppedGorillas(validated.templateName)
      : validated.templateName;
    const itinerary = gorillaDropped
      ? { ...validated.itinerary, templateName }
      : validated.itinerary;
    return {
      itinerary,
      validation: {
        valid: validated.valid,
        violations: validated.violations,
        totalCents: validated.totalCents === null ? null : (validated.totalCents as Cents),
      },
      totalCents: validated.totalCents,
      templateRef: validated.templateRef,
      templateName,
      language: request.language,
      blockedBecause:
        classifyViolations({
          valid: validated.valid,
          violations: validated.violations,
          totalCents: validated.totalCents === null ? null : (validated.totalCents as Cents),
        }).blocking.length === 0
          ? null
          : `the itinerary cannot be organised: ${validated.violations
              .map((violation) => violation.code)
              .join(', ')}`,
      budgetNoteCents: budgetNote,
      budgetOverrunCents:
        overrun !== undefined && 'overByCents' in overrun ? overrun.overByCents : null,
    };
  }
  return null;
}

/* ------------------------------------------------------------------------- */
/* Deterministic path (also the fallback)                                    */
/* ------------------------------------------------------------------------- */

export interface PlanOptions {
  /** Template to start from; by default the best-ranked one. */
  readonly templateRef?: string | null;
  readonly minTier?: AccommodationTier | null;
  /** Extra activity refs to drop before validating. */
  readonly dropActivityRefs?: readonly string[];
  /** Day-1 pickup datetime, ISO 8601 UTC (the tourist's arrival). */
  readonly arrivalAt?: string | null;
}

/** The tiers a "cheaper" request may be built at, in decreasing comfort. */
const TIER_LADDER: readonly AccommodationTier[] = ['mid', 'budget', 'luxury'];

/**
 * The request a plan must satisfy.
 *
 * When the orchestrator resolved the **conversation** of the trip (its messages folded with
 * `mergeRequests`, §10.1) that is the authoritative request: a revision says "cheaper hotel in
 * Rubavu" and states neither the pax nor the six days, so extracting the message alone would plan
 * a different trip (the A1 defect). Without that fact — a single-message run, the smoke script, a
 * unit test — the message itself is all there is, and it is extracted as before.
 */
export function planningRequest(
  input: AgentRunInput,
  context: AgentContext,
  referenceYear: number,
): ExtractedRequest {
  return requestOfRun(input.text, context.facts, { referenceYear });
}

/** Places a comfort preference is limited to (empty = every night). */
export function comfortScopeOf(
  request: ExtractedRequest,
  facts: Readonly<Record<string, unknown>> | undefined,
): readonly string[] {
  if (facts !== undefined && Object.hasOwn(facts, 'request_scope_places')) {
    return requestScopeOf(facts);
  }
  return request.wantsCheaper || request.wantsUpgrade ? request.placeMentions : [];
}

/** Violations that make an itinerary unusable regardless of money. */
const HARD_VIOLATIONS: ReadonlySet<string> = new Set([
  'max_driving_exceeded',
  'night_not_near_park',
  'activity_overlaps_transfer',
  'permit_unavailable',
  'rooms_unavailable',
  'dates_inconsistent',
  'route_not_offered',
  'unknown_reference',
]);

/**
 * Splits a validation report into blocking violations and the budget note.
 *
 * `budget_exceeded` is deliberately **not** blocking: a trip can be perfectly organised and still
 * cost more than the tourist hoped (the demo's gorilla permits do exactly that). The correct answer
 * is to show the itinerary and explain the exact overrun — not to refuse the trip or, worse, to
 * invent a cheaper price (R7).
 */
export function classifyViolations(validation: ItineraryValidation): {
  readonly blocking: readonly ItineraryValidation['violations'][number][];
  readonly budgetNote: ItineraryValidation['violations'][number] | null;
} {
  const blocking = validation.violations.filter((violation) => HARD_VIOLATIONS.has(violation.code));
  const budgetNote =
    validation.violations.find((violation) => violation.code === 'budget_exceeded') ?? null;
  return { blocking, budgetNote };
}

/** Whether an itinerary may be quoted — never when `valid` is false or a stated budget is exceeded. */
export function itineraryAcceptable(
  validation: ItineraryValidation,
  budgetCents: number | null | undefined,
): boolean {
  if (!validation.valid) return false;
  const { blocking, budgetNote } = classifyViolations(validation);
  if (blocking.length > 0) return false;
  if (budgetCents !== null && budgetCents !== undefined && budgetNote !== null) return false;
  return true;
}

function dropCandidatesForTemplate(
  catalogue: Catalogue,
  template: AgentTemplate,
): readonly string[] {
  const byRef = new Map(catalogue.activities.map((row) => [row.ref, row]));
  return [...template.activity_refs]
    .map((ref) => byRef.get(ref))
    .filter((row): row is Catalogue['activities'][number] => row !== undefined)
    .sort((left, right) => {
      const leftOptional = left.permit_type_ref === null ? 1 : 0;
      const rightOptional = right.permit_type_ref === null ? 1 : 0;
      if (leftOptional !== rightOptional) return rightOptional - leftOptional;
      return right.price_usd_per_person - left.price_usd_per_person;
    })
    .map((row) => row.ref);
}

/**
 * The places a request names that the operator cannot serve (R8).
 *
 * A place is served when a prepared template visits it (then the itinerary is built from that
 * template) or when an active, priced `trajets` row touches it. Anything else is a route we do not
 * sell: Kigali → Goma is the demo's case, and the honest answer names it instead of quietly
 * building a different trip.
 */
function unservedPlaces(
  resolvedRefs: readonly string[],
  templates: readonly AgentTemplate[],
  trajets: readonly {
    readonly depart: string;
    readonly arrivee: string;
    readonly actif: boolean;
    readonly sur_devis: boolean;
  }[],
): string[] {
  return resolvedRefs.filter((ref) => {
    if (templates.some((template) => template.location_refs.includes(ref))) return false;
    return !trajets.some(
      (trajet) =>
        trajet.actif && !trajet.sur_devis && (trajet.depart === ref || trajet.arrivee === ref),
    );
  });
}

/** One line for the log: what comfort change was understood, or `null` when none was asked. */
function describeComfort(comfort: ComfortPlan): string | null {
  if (comfort.tier === null) return null;
  if (comfort.everyLocation) {
    return `the tourist asked for ${comfort.tier} comfort throughout: that tier decides the nights`;
  }
  const places = comfort.locations.map((entry) => entry.name).join(', ');
  return `the tourist asked for ${comfort.tier} comfort in ${places}: only those nights change tier`;
}

/**
 * The tiers to try, most faithful to the request first.
 *
 * A stated comfort preference constrains the ladder to the direction the tourist asked for
 * (`comfortTiers`); a forced `minTier` (a test, the demo's "cheapest that works") replaces it
 * entirely; otherwise the default tier comes first and the ladder follows, which is the
 * long-standing behaviour of a request that expressed no comfort at all.
 */
function tiersToTry(
  forced: AccommodationTier | null,
  statedComfort: AccommodationTier | null,
): readonly (AccommodationTier | null)[] {
  if (forced !== null) return [forced];
  if (statedComfort !== null) return comfortTiers(statedComfort);
  return [null, ...TIER_LADDER];
}

/**
 * Plans without an LLM. Deterministic, and the same function the fallback uses, which is why the
 * fallback cannot behave differently from the happy path.
 */
export async function planDeterministically(
  input: AgentRunInput,
  context: AgentContext,
  options: PlanOptions = {},
): Promise<{ output: PlannerOutput; log: string[] }> {
  const log: string[] = [];
  const today = context.clock.todayKigali();
  const request = planningRequest(input, context, Number(today.slice(0, 4)));
  const catalogue = await loadCatalogue(context);
  const templates = templatesOf(context);

  if (templates.length === 0) {
    return {
      output: blockedOutput(request, 'no itinerary template is configured for this operator'),
      log: ['no template available: the planner cannot build anything'],
    };
  }

  const resolvedRefs = request.placeMentions
    .map((mention) => resolveLocation(catalogue.locations, mention)?.ref)
    .filter((ref): ref is string => ref !== undefined);

  // A place the tourist named that no template visits **and** that no active route reaches is a
  // route we do not sell (R8: Kigali → Goma). Say so; do not quietly build a different trip.
  const unserved = unservedPlaces(resolvedRefs, templates, catalogue.trajets);
  if (unserved.length > 0) {
    const names = unserved.map(
      (ref) => catalogue.locations.find((row) => row.ref === ref)?.name ?? ref,
    );
    const why = `the route to ${names.join(', ')} is not offered yet`;
    return {
      output: blockedOutput(request, why),
      log: [
        ...log,
        `place(s) not served by any template or active route: ${names.join(', ')}`,
        'cannot build: the route is not offered (R8)',
      ],
    };
  }

  // The comfort preference the tourist stated ("cheaper hotel in Rubavu"), as a tier per place.
  const comfort = comfortPlan(request, comfortScopeOf(request, context.facts), catalogue.locations);
  const comfortNote = describeComfort(comfort);
  if (comfortNote !== null) log.push(comfortNote);

  const baseline = revisionBaselineFromFacts(context.facts);
  const forcedTemplateRef = options.templateRef ?? baseline?.template_ref ?? null;
  const carriedDropRefs =
    options.dropActivityRefs !== undefined && options.dropActivityRefs.length > 0
      ? options.dropActivityRefs
      : (baseline?.drop_activity_refs ?? []);

  const ranked =
    forcedTemplateRef == null
      ? rankTemplates(templates, {
          days: request.days,
          pax: request.pax ?? 2,
          // The whole conversation, not just the last message: a revision is ranked against what
          // the tourist asked for from the start (gorillas and Lake Kivu included).
          text: request.text,
          locationRefs: resolvedRefs,
        })
      : [...templates].sort((a, b) =>
          a.ref === forcedTemplateRef ? -1 : b.ref === forcedTemplateRef ? 1 : 0,
        );

  // A request with no date gets a stable default, not "today": the demo must not shift with the
  // wall clock. The first day of next month is explainable and reproducible.
  const startDate = request.startDate ?? nextMonthStart(today);
  const pax = request.pax ?? 2;
  const budgetCents = request.budgetCents === null ? undefined : (request.budgetCents as Cents);
  const wantedTiers = tiersToTry(options.minTier ?? null, comfort.tier);

  // What the trip already has: a revision amends it instead of re-deciding its comfort and its
  // vehicle. Without this a "cheaper hotel" revision was measured $597 *more* expensive, because
  // the model's v1 had chosen budget rooms and a minibus and the rebuilt plan went back to the
  // template's mid tier and a 4x4.
  const carried = carriedItinerary(
    parseItineraryValue(previousItineraryFromFacts(context.facts)),
    catalogue.accommodations,
  );

  const build = (
    template: AgentTemplate,
    tier: AccommodationTier | null,
    dropRefs: readonly string[],
  ) => {
    // The tiers of this attempt: the carried itinerary with the tourist's change applied on top,
    // or — with nothing carried — the comfort preference alone, or the tier this attempt tries.
    const appliedTiers = revisedTiers(
      carried,
      comfort.tier === null ? comfort : { ...comfort, tier: tier ?? comfort.tier },
      template.nights,
    );
    return buildItinerary(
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
        startDate,
        pax,
        ...(budgetCents === undefined ? {} : { budgetCents }),
        tier: appliedTiers === null ? tier : null,
        ...(appliedTiers === null ? {} : { tierByLocation: appliedTiers }),
        vehicleType: carried.vehicleType,
        dropActivityRefs: [...dropRefs],
        arrivalAt: options.arrivalAt ?? null,
      },
    );
  };
  const dropCandidates = (template: AgentTemplate) =>
    dropCandidatesForTemplate(catalogue, template);
  /** Best organised-but-blocked attempt seen so far, so a total failure can still explain itself. */
  let best: {
    template: AgentTemplate;
    validation: ItineraryValidation;
    itinerary: Itinerary;
  } | null = null;

  for (const template of ranked) {
    // Within one template: the first tier that is organised AND fits the budget wins. If every
    // tier is over budget, the *default* tier attempt is kept — an over-budget trip is still a
    // perfectly good trip, and the honest answer is to explain the overrun (R7).
    let organised: {
      validation: ItineraryValidation;
      itinerary: Itinerary;
      tier: AccommodationTier | null;
    } | null = null;
    let firstBlocked: { validation: ItineraryValidation; itinerary: Itinerary } | null = null;

    const candidates = dropCandidates(template);
    for (const tier of wantedTiers) {
      let dropRefs = [...carriedDropRefs];
      const label = `"${template.name}"${tier === null ? '' : ` at ${tier} tier`}`;

      for (let dropAttempt = 0; dropAttempt <= candidates.length; dropAttempt += 1) {
        const built = build(template, tier, dropRefs);
        const validation = validateWithContext(built.itinerary, catalogue, templates);
        const { blocking, budgetNote } = classifyViolations(validation);

        if (blocking.length > 0) {
          if (dropAttempt === 0) {
            log.push(
              `${label} rejected: ${blocking.map((violation) => violation.code).join(', ')}`,
            );
            firstBlocked ??= { validation, itinerary: built.itinerary };
          }
          break;
        }

        const statedBudget = budgetCents !== undefined ? budgetCents : null;
        if (itineraryAcceptable(validation, statedBudget)) {
          if (dropRefs.length > carriedDropRefs.length) {
            log.push(
              `dropped activities to fit budget: ${dropRefs
                .filter((ref) => !carriedDropRefs.includes(ref))
                .join(', ')}`,
            );
          }
          log.push(
            `adapted template ${label} (${String(template.days)} days) from ${startDate} for ${String(pax)} traveller(s)`,
            tier === null ? 'kept the template comfort tiers' : `used the ${tier} tier`,
            `validated: total ${String(validation.totalCents ?? 0)} cents${statedBudget === null ? '' : ', within stated budget'}`,
          );
          return {
            output: finished(
              template,
              built.itinerary,
              validation,
              request.language,
              dropRefs,
              statedBudget,
            ),
            log,
          };
        }

        if (statedBudget === null && budgetNote !== null) {
          log.push(
            `${label} is organised but above an optional budget note by ${String(
              'overByCents' in budgetNote ? budgetNote.overByCents : 0,
            )} cents; trying a lower comfort tier`,
          );
          if (organised === null || tier === null) {
            organised = { validation, itinerary: built.itinerary, tier };
          }
          break;
        }

        const nextDrop = candidates.find((ref) => !dropRefs.includes(ref));
        if (nextDrop === undefined) break;
        dropRefs = [...dropRefs, nextDrop];
        log.push(`try dropping ${nextDrop} to fit the ${String(statedBudget)} cent budget`);
      }
    }

    if (organised !== null && budgetCents === undefined) {
      log.push(
        `kept template "${template.name}"${organised.tier === null ? '' : ` at ${organised.tier} tier`}: organised trip, budget is advisory only`,
      );
      return {
        output: finished(
          template,
          organised.itinerary,
          organised.validation,
          request.language,
          carriedDropRefs,
          statedBudget,
        ),
        log,
      };
    }

    if (firstBlocked !== null && best === null) {
      best = { template, validation: firstBlocked.validation, itinerary: firstBlocked.itinerary };
    }
  }

  // Nothing validated. Report the closest attempt with its blocking violations — never a made-up
  // itinerary, and never a price for a route we do not sell (R8).
  if (best === null) {
    return {
      output: blockedOutput(request, 'no template could be adapted to this request'),
      log: [...log, 'no template could be adapted to this request'],
    };
  }
  const blocking = best.validation.violations.map((violation) => violation.code);
  log.push(`cannot build a valid itinerary: ${blocking.join(', ')}`);
  return {
    output: {
      itinerary: best.itinerary,
      validation: best.validation,
      totalCents: best.validation.totalCents,
      templateRef: best.template.ref,
      templateName: best.template.name,
      language: request.language,
      blockedBecause:
        blocking[0] === 'route_not_offered'
          ? 'a leg of this itinerary is not offered yet'
          : `the itinerary cannot be organised: ${blocking.join(', ')}`,
      budgetNoteCents: null,
      budgetOverrunCents: null,
    },
    log,
  };
}

/** Builds the successful output, carrying the budget note when the quote is over budget. */
function finished(
  template: AgentTemplate,
  itinerary: Itinerary,
  validation: ItineraryValidation,
  language: string,
  dropRefs: readonly string[] = [],
  statedBudgetCents: number | null = null,
): PlannerOutput {
  const overrun =
    validation.violations.find((violation) => violation.code === 'budget_exceeded') ?? null;
  const budgetNote =
    statedBudgetCents ?? (overrun !== null && 'budgetCents' in overrun ? overrun.budgetCents : null);
  const gorillaDropped = droppedGorillaForBudget(itinerary, dropRefs, budgetNote);
  const templateName = gorillaDropped
    ? templateNameWithoutDroppedGorillas(template.name)
    : template.name;
  const itineraryOut =
    gorillaDropped && itinerary.templateName !== null
      ? { ...itinerary, templateName }
      : gorillaDropped
        ? { ...itinerary, templateName }
        : itinerary;
  return {
    itinerary: itineraryOut,
    validation,
    totalCents: validation.totalCents,
    templateRef: template.ref,
    templateName,
    language,
    blockedBecause: null,
    budgetNoteCents: budgetNote,
    budgetOverrunCents: overrun !== null && 'overByCents' in overrun ? overrun.overByCents : null,
  };
}

/** First day of the month after `today` — a stable default start date. */
export function nextMonthStart(today: string): string {
  const [yearRaw, monthRaw] = today.split('-');
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  return month === 12
    ? `${String(year + 1)}-01-01`
    : `${String(year)}-${String(month + 1).padStart(2, '0')}-01`;
}

function blockedOutput(request: ExtractedRequest, why: string): PlannerOutput {
  return {
    itinerary: {
      templateRef: null,
      templateName: null,
      startDate: request.startDate ?? '',
      endDate: request.startDate ?? '',
      pax: request.pax ?? 1,
      days: [],
    },
    validation: { valid: false, violations: [], totalCents: null },
    totalCents: null,
    templateRef: null,
    templateName: null,
    language: request.language,
    blockedBecause: why,
    budgetNoteCents: null,
    budgetOverrunCents: null,
  };
}

/**
 * Reads a "this route is not offered" answer out of the tool log.
 *
 * `get_trajet` returns `offered: false` as a *successful* call (a business answer the model must be
 * able to read, R8), so it never shows up as a failing tool. This is what turns it into the Planner's
 * structured refusal.
 */
export function plannerRefusalFromToolCalls(toolCalls: readonly ToolCallRecord[]): string | null {
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const record = toolCalls[index];
    if (record === undefined || record.tool !== 'get_trajet' || record.status !== 'ok') continue;
    const envelope = record.output as {
      ok?: boolean;
      output?: { offered?: boolean; message?: string | null };
    } | null;
    if (envelope?.ok !== true || envelope.output === undefined) continue;
    if (envelope.output.offered === false) {
      return envelope.output.message ?? 'a route of this request is not offered yet';
    }
  }
  return null;
}

/** An empty itinerary for a request that cannot be built (never a made-up one). */
function emptyItineraryFor(request: ExtractedRequest): Itinerary {
  return {
    templateRef: null,
    templateName: null,
    startDate: request.startDate ?? '',
    endDate: request.startDate ?? '',
    pax: request.pax ?? 1,
    days: [],
  };
}

const GORILLA_ACTIVITY_REF = 'act_01M3TC5HZ80000000000000001';
const GORILLA_PERMIT_USD_FOR_TWO = 3_000;

function itineraryIncludesActivity(itinerary: Itinerary, activityRef: string): boolean {
  return itinerary.days.some((day) =>
    day.steps.some((step) => step.kind === 'activity' && step.activityRef === activityRef),
  );
}

function droppedGorillaForBudget(
  itinerary: Itinerary,
  dropRefs: readonly string[],
  budgetCents: number | null | undefined,
): boolean {
  if (budgetCents === null || budgetCents === undefined) return false;
  if (!dropRefs.includes(GORILLA_ACTIVITY_REF)) return false;
  return !itineraryIncludesActivity(itinerary, GORILLA_ACTIVITY_REF);
}

/** Display title when optional gorilla trek was dropped to honour a stated budget. */
export function templateNameWithoutDroppedGorillas(name: string | null): string | null {
  if (name === null) return null;
  const stripped = name
    .replace(/^\s*gorillas?\s*\+\s*/i, '')
    .replace(/^\s*gorillas?\s*,\s*/i, '')
    .replace(/\s+and\s+gorillas?\b/gi, '')
    .replace(/\s*,\s*gorillas?\b/gi, '')
    .replace(/\s+gorillas?\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped === '' ? name : stripped;
}

function dropActivityRefsFromToolInput(input: unknown): string[] {
  if (typeof input !== 'object' || input === null) return [];
  const raw = input as { drop_activity_refs?: unknown; drop_activity_ref?: unknown };
  if (Array.isArray(raw.drop_activity_refs)) {
    return raw.drop_activity_refs.filter((ref): ref is string => typeof ref === 'string');
  }
  if (typeof raw.drop_activity_ref === 'string') return [raw.drop_activity_ref];
  return [];
}

/** Best-effort drop list when only structured output is available (no tool input). */
function lastDropRefsFromValidation(output: PlannerOutput): string[] {
  if (
    output.budgetNoteCents !== null &&
    !itineraryIncludesActivity(output.itinerary, GORILLA_ACTIVITY_REF)
  ) {
    return [GORILLA_ACTIVITY_REF];
  }
  return [];
}

export function gorillaBudgetHonestyNote(
  output: Pick<PlannerOutput, 'itinerary' | 'budgetNoteCents'>,
  dropRefs: readonly string[],
): string | null {
  if (!droppedGorillaForBudget(output.itinerary, dropRefs, output.budgetNoteCents)) return null;
  const budget = output.budgetNoteCents ?? 0;
  return `The gorilla trek was removed to stay within your ${formatUsd(budget as Cents)} budget: permits alone are about $${String(GORILLA_PERMIT_USD_FOR_TWO)} for two travellers. With roughly ${formatUsd((budget + GORILLA_PERMIT_USD_FOR_TWO * 100) as Cents)} we can include the trek.`;
}

/** Plain-language day lines from the **validated** itinerary (catalogue names, only included activities). */
export function describeItineraryProse(output: PlannerOutput, catalogue: Catalogue): string {
  if (output.blockedBecause !== null) {
    return `I cannot build this itinerary automatically: ${output.blockedBecause}. Please contact the operator so they can arrange it with you.`;
  }
  const byActivity = new Map(catalogue.activities.map((row) => [row.ref, row.name]));
  const byHotel = new Map(catalogue.accommodations.map((row) => [row.ref, row.name]));
  const byPlace = new Map(catalogue.locations.map((row) => [row.ref, row.name]));
  const dropRefs = lastDropRefsFromValidation(output);
  const honesty = gorillaBudgetHonestyNote(output, dropRefs);
  const lines: string[] = [
    `${output.templateName ?? 'Your itinerary'}, ${output.itinerary.startDate} → ${output.itinerary.endDate}, ${String(output.itinerary.pax)} traveller(s):`,
  ];
  if (honesty !== null) lines.push(honesty);
  for (const day of output.itinerary.days) {
    const parts: string[] = [];
    for (const step of day.steps) {
      if (step.kind === 'transfer') {
        const from = byPlace.get(step.from) ?? step.from;
        const to = byPlace.get(step.to) ?? step.to;
        parts.push(`transfer ${from} → ${to} (${String(step.durationMinutes)} min)`);
      } else if (step.kind === 'activity') {
        parts.push(byActivity.get(step.activityRef) ?? step.activityRef);
      } else {
        parts.push(`night at ${byHotel.get(step.accommodationRef) ?? step.accommodationRef}`);
      }
    }
    lines.push(
      `Day ${String(day.day)} (${day.date}): ${parts.length === 0 ? 'free day' : parts.join(', ')}`,
    );
  }
  return lines.join('\n');
}

/** The human text of the deterministic plan. Only states what the tools returned. */
export function describePlan(output: PlannerOutput): string {
  if (output.blockedBecause !== null) {
    return `I cannot build this itinerary automatically: ${output.blockedBecause}. Please contact the operator so they can arrange it with you.`;
  }
  const lines: string[] = [
    `${output.templateName ?? 'Your itinerary'}, ${output.itinerary.startDate} → ${output.itinerary.endDate}, ${String(output.itinerary.pax)} traveller(s):`,
  ];
  for (const day of output.itinerary.days) {
    const parts: string[] = [];
    for (const step of day.steps) {
      if (step.kind === 'transfer') {
        parts.push(`transfer ${step.from} → ${step.to} (${String(step.durationMinutes)} min)`);
      } else if (step.kind === 'activity') {
        parts.push(`activity ${step.activityRef}`);
      } else {
        parts.push(`night ${step.accommodationRef}`);
      }
    }
    lines.push(
      `Day ${String(day.day)} (${day.date}): ${parts.length === 0 ? 'free day' : parts.join(', ')}`,
    );
  }
  if (output.totalCents !== null) {
    lines.push(`Total: ${formatUsd(output.totalCents as Cents)}.`);
  }
  const dropRefs = lastDropRefsFromValidation(output);
  const honesty = gorillaBudgetHonestyNote(output, dropRefs);
  if (honesty !== null) lines.push(honesty);
  if (output.budgetOverrunCents !== null && output.budgetNoteCents !== null) {
    const hasGorilla = output.itinerary.days.some((day) =>
      day.steps.some(
        (step) => step.kind === 'activity' && step.activityRef === GORILLA_ACTIVITY_REF,
      ),
    );
    const overrunNote = hasGorilla
      ? `That is ${formatUsd(output.budgetOverrunCents as Cents)} above the ${formatUsd(
          output.budgetNoteCents as Cents,
        )} you mentioned: the gorilla permits alone are $3,000 for two. You can keep this programme or we can look at a shorter one.`
      : `That is ${formatUsd(output.budgetOverrunCents as Cents)} above the ${formatUsd(
          output.budgetNoteCents as Cents,
        )} you mentioned. You can keep this programme or we can adjust nights or optional extras.`;
    lines.push(overrunNote);
  }
  return lines.join('\n');
}

/* ------------------------------------------------------------------------- */
/* The agent                                                                 */
/* ------------------------------------------------------------------------- */

export interface PlannerAgent extends BoundAgent<PlannerOutput> {
  /** Runs the deterministic planner — used by the demo, the smoke script and tests. */
  plan(
    input: AgentRunInput,
    context: AgentContext,
    options?: PlanOptions,
  ): Promise<{ output: PlannerOutput; log: string[] }>;
}

function plannerValidatePayload(record: ToolCallRecord): ValidateItineraryOutput | null {
  if (record.status !== 'ok') return null;
  const envelope = record.output as { ok?: boolean; output?: ValidateItineraryOutput } | null;
  if (envelope?.ok !== true || envelope.output === undefined) return null;
  return envelope.output;
}

/** Ends the tool phase on a valid itinerary or a definitive route refusal (R8). */
export function plannerToolPhaseComplete(toolCalls: readonly ToolCallRecord[]): boolean {
  if (plannerRefusalFromToolCalls(toolCalls) !== null) return true;
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const record = toolCalls[index];
    if (
      record === undefined ||
      (record.tool !== 'validate_itinerary' && record.tool !== 'revise_itinerary')
    ) {
      continue;
    }
    const payload = plannerValidatePayload(record);
    if (payload?.valid === true) return true;
  }
  return false;
}

/** Nudge when the model stops after a failed validation or over-budget attempt. */
export function plannerIdleNudge(toolCalls: readonly ToolCallRecord[]): string | null {
  if (plannerToolPhaseComplete(toolCalls)) return null;
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const record = toolCalls[index];
    if (
      record === undefined ||
      (record.tool !== 'validate_itinerary' && record.tool !== 'revise_itinerary')
    ) {
      continue;
    }
    const payload = plannerValidatePayload(record);
    if (payload === null) continue;
    if (payload.valid === true) return null;
    const hints =
      payload.plannerHints !== undefined && typeof payload.plannerHints === 'object'
        ? (payload.plannerHints as Record<string, unknown>)
        : null;
    const suggested = hints?.['suggested_drop_activity_refs'];
    const dropRefs = Array.isArray(suggested)
      ? suggested.filter((ref): ref is string => typeof ref === 'string')
      : [];
    if (dropRefs.length > 0) {
      return `The itinerary is not valid yet (budget or rules). Call validate_itinerary or revise_itinerary again with drop_activity_refs: ${JSON.stringify(dropRefs)}. Do not summarise in prose yet.`;
    }
    const codes = payload.violations.map((violation) => violation.code).join(', ');
    return `The itinerary is not valid yet (${codes || 'see violations'}). Call validate_itinerary or revise_itinerary again with the fixes from plannerHints. Do not summarise in prose yet.`;
  }
  return 'Call validate_itinerary or revise_itinerary next. Do not answer in prose until valid=true.';
}

export function createPlanner(options: { llm: LlmRunner }): PlannerAgent {
  const definition: AgentDefinition<PlannerOutput> = {
    name: 'planner',
    promptSource,
    tools: plannerTools,
    toolLoop: {
      isPhaseComplete: (records) => plannerToolPhaseComplete(records),
      idleNudge: (records) => plannerIdleNudge(records),
    },
    fallback: async (input, context) => {
      const planned = await planDeterministically(input, context);
      return { output: planned.output, log: planned.log, text: describePlan(planned.output) };
    },
  };

  const agent = createAgent({ definition, llm: options.llm });

  return {
    ...agent,
    plan: planDeterministically,
    async run(input, context): Promise<AgentRunResult<PlannerOutput>> {
      const result = await agent.run(input, context);

      const today = context.clock.todayKigali();
      const request = requestOfRun(input.text, context.facts, {
        referenceYear: Number(today.slice(0, 4)),
      });
      const fromTools = plannerOutputFromToolCalls(result.toolCalls, request);
      if (
        fromTools !== null &&
        fromTools.blockedBecause === null &&
        itineraryAcceptable(fromTools.validation, request.budgetCents)
      ) {
        // The model answered in prose AND its last `validate_itinerary` call produced a valid
        // itinerary: the run is a normal success, not a fallback — provided the itinerary is the
        // trip the tourist asked for. A revision that silently becomes another trip is exactly the
        // defect this guard exists to stop, whatever the model says.
        if (itineraryMatchesRequest(fromTools, request)) {
          const catalogue = await loadCatalogue(context);
          return {
            ...result,
            output: fromTools,
            text: describeItineraryProse(fromTools, catalogue),
            usedFallback: false,
            fallbackTrigger: null,
          };
        }
        return await deterministicInstead(
          result,
          input,
          context,
          'the itinerary the model validated does not match the request (days or travellers)',
        );
      }

      // A refusal the model established with `get_trajet` is a real answer, not a failure: the
      // route is not offered and there is nothing to validate (R8). Keep its text, add the refusal
      // to the structured output so the orchestrator halts before Finance.
      const refusal = plannerRefusalFromToolCalls(result.toolCalls);
      if (refusal !== null) {
        return {
          ...result,
          output: {
            itinerary: emptyItineraryFor(request),
            validation: { valid: false, violations: [], totalCents: null },
            totalCents: null,
            templateRef: null,
            templateName: null,
            language: request.language,
            blockedBecause: refusal,
            budgetNoteCents: null,
            budgetOverrunCents: null,
          },
        };
      }

      // The model answered in prose but never produced a valid itinerary: that is not an
      // acceptable plan, so the deterministic path decides and the log says why (§10.1).
      return await deterministicInstead(
        result,
        input,
        context,
        'the model did not return a validated itinerary',
      );
    },
  };
}

/**
 * `true` when a validated itinerary is the trip the request describes.
 *
 * Only the two facts a revision must never lose are checked — the number of days and the party
 * size — because those are what "cheaper hotel in Rubavu" kept losing (a 6-day 2-person trip came
 * back as a 3-day one). The template, the tier and the price are legitimately the model's choice.
 */
export function itineraryMatchesRequest(
  output: Pick<PlannerOutput, 'itinerary'>,
  request: ExtractedRequest,
): boolean {
  if (request.days !== null && output.itinerary.days.length !== request.days) return false;
  if (request.pax !== null && output.itinerary.pax !== request.pax) return false;
  return true;
}

/**
 * The deterministic plan, reported as a fallback with its reason in the action log (§10.1).
 *
 * Shared by the two ways the model's answer can be unusable: no valid itinerary, or a valid
 * itinerary of a different trip. The model's prose is **dropped**, not appended: it may contain a
 * price it invented, and showing it next to a real quote is exactly the failure R7 exists to
 * prevent.
 */
async function deterministicInstead(
  result: AgentRunResult<PlannerOutput>,
  input: AgentRunInput,
  context: AgentContext,
  reason: string,
): Promise<AgentRunResult<PlannerOutput>> {
  const planned = await planDeterministically(input, context);
  return {
    ...result,
    text: describePlan(planned.output),
    output: planned.output,
    usedFallback: true,
    fallbackTrigger: result.fallbackTrigger ?? 'invalid_final_output',
    toolCalls: [
      ...result.toolCalls,
      {
        run_id: context.runId,
        agent: 'planner',
        tool: 'deterministic_fallback',
        input: { reason },
        output: { steps: planned.log },
        status: 'ok',
        duration_ms: 0,
        ts: context.clock.nowIso(),
      },
    ],
  };
}
