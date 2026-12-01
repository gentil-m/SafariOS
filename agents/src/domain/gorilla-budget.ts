import type { Itinerary } from '@safarios/shared';

export const GORILLA_ACTIVITY_REF = 'act_01M3TC5HZ80000000000000001';

export function itineraryIncludesActivity(itinerary: Itinerary, activityRef: string): boolean {
  return itinerary.days.some((day) =>
    day.steps.some((step) => step.kind === 'activity' && step.activityRef === activityRef),
  );
}

export function droppedGorillaForBudget(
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

export function honestItineraryTemplateName(
  itinerary: Itinerary,
  dropRefs: readonly string[],
  budgetCents: number | null | undefined,
): Itinerary {
  if (!droppedGorillaForBudget(itinerary, dropRefs, budgetCents)) return itinerary;
  const templateName = templateNameWithoutDroppedGorillas(itinerary.templateName);
  if (templateName === itinerary.templateName) return itinerary;
  return { ...itinerary, templateName };
}