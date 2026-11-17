/**
 * Itinerary templates (prompt.md R12, §8): the Planner never invents an itinerary from scratch,
 * it adapts one of the four prepared templates and then lets `validateItinerary` decide.
 *
 * Templates are **not** a Workpeg table — `seed-data/data/templates.json` is the source and the
 * shape is documented there (and validated by `seed-data/src/validate.ts`). The agents therefore
 * receive them as data: `parseTemplates` validates the JSON once, and `AgentContext.templates`
 * carries the result. No file read happens in this package (it runs in a Worker).
 */
import type { ItineraryTemplate } from '@safarios/shared';
import { z } from 'zod';

/** `templates.json` row, exactly as `seed-data/src/validate.ts` declares it. */
export const agentTemplateSchema = z.strictObject({
  ref: z.string().min(1),
  name: z.string().min(1),
  days: z.number().int().min(1).max(30),
  summary: z.string().min(1),
  location_refs: z.array(z.string().min(1)).min(1),
  activity_refs: z.array(z.string().min(1)),
  nights: z.array(
    z.strictObject({
      day: z.number().int().min(1),
      location_ref: z.string().min(1),
      tier: z.enum(['budget', 'mid', 'luxury']),
    }),
  ),
  transfers: z.array(
    z.strictObject({
      day: z.number().int().min(1),
      from: z.string().min(1),
      to: z.string().min(1),
    }),
  ),
  notes: z.string().min(1),
});

export type AgentTemplate = z.infer<typeof agentTemplateSchema>;

/** Validates a whole `templates.json` payload. Throws a ZodError listing every bad row. */
export function parseTemplates(value: unknown): AgentTemplate[] {
  return z.array(agentTemplateSchema).parse(value);
}

/** The subset `validateItinerary` needs in its context. */
export function toItineraryTemplates(templates: readonly AgentTemplate[]): ItineraryTemplate[] {
  return templates.map((template) => ({
    ref: template.ref,
    name: template.name,
    days: template.days,
    locationRefs: template.location_refs,
  }));
}

/**
 * How close a template is to a request, 0 (unrelated) … 1 (exact).
 *
 * Deterministic on purpose: the *fallback* must pick the same template twice, and a test can
 * assert the ranking without an LLM. Signals, in decreasing weight:
 *  - day count within ±1 day of what the tourist asked (the strongest signal);
 *  - the requested activities/keywords the template offers (gorilla, kivu, akagera, nyungwe…);
 *  - the requested place names the template visits.
 */
export interface TemplateMatchRequest {
  readonly days: number | null;
  readonly pax: number;
  /** Free-text of the request, lower-cased inside. */
  readonly text: string;
  /** Location refs or names the tourist mentioned, when already resolved. */
  readonly locationRefs?: readonly string[];
}

/** Keyword → the text each template is scored against (its name + summary + notes). */
const TEMPLATE_KEYWORDS: readonly { readonly match: readonly string[]; readonly weight: number }[] =
  [
    { match: ['gorilla', 'gorille', 'volcano', 'volcans', 'musanze'], weight: 0.5 },
    { match: ['kivu', 'rubavu', 'gisenyi', 'karongi', 'kibuye', 'lake', 'lac'], weight: 0.4 },
    { match: ['akagera', 'safari', 'game drive', 'big five'], weight: 0.35 },
    { match: ['nyungwe', 'chimp', 'chimpanzee', 'canopy', 'forest', 'forêt'], weight: 0.35 },
    { match: ['complete', 'everything', 'tout', 'whole country', '10 days'], weight: 0.25 },
  ];

/** Keyword hit ratio between a request and a template's text. */
function keywordScore(request: string, template: AgentTemplate): number {
  const haystack = `${template.name} ${template.summary} ${template.notes}`.toLowerCase();
  let earned = 0;
  let available = 0;
  for (const group of TEMPLATE_KEYWORDS) {
    const requested = group.match.some((word) => request.includes(word));
    if (!requested) continue;
    available += group.weight;
    if (group.match.some((word) => haystack.includes(word))) earned += group.weight;
  }
  return available === 0 ? 0 : earned / available;
}

/** Scores one template against a request, in [0, 1]. */
export function scoreTemplate(template: AgentTemplate, request: TemplateMatchRequest): number {
  const daysScore =
    request.days === null
      ? 0.5
      : Math.max(0, 1 - Math.abs(template.days - request.days) / Math.max(4, template.days));

  const text = request.text.toLowerCase();
  const keyword = keywordScore(text, template);

  const mentioned = request.locationRefs ?? [];
  const placeScore =
    mentioned.length === 0
      ? 0
      : mentioned.filter((ref) => template.location_refs.includes(ref)).length / mentioned.length;

  return 0.5 * daysScore + 0.35 * keyword + 0.15 * placeScore;
}

/**
 * Templates ordered best-first. Ties keep the source order (a stable sort), so the choice is
 * reproducible across runs — which the demo and the tests both rely on.
 */
export function rankTemplates(
  templates: readonly AgentTemplate[],
  request: TemplateMatchRequest,
): AgentTemplate[] {
  return templates
    .map((template, index) => ({ template, index, score: scoreTemplate(template, request) }))
    .sort((a, b) => (b.score === a.score ? a.index - b.index : b.score - a.score))
    .map((entry) => entry.template);
}
