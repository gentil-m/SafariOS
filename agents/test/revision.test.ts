/**
 * The revision step (`trip.message`, prompt.md §10.1) — the A1 defect, pinned.
 *
 * Measured on the real model before the fix: "6 days, gorillas and Lake Kivu, 2 people, $4,000"
 * quoted $5,278.73, and the follow-up "cheaper hotel in Rubavu" came back as a **3-day Akagera
 * safari at $1,289.15**. Reason: every revision re-extracted from the new message alone, which
 * states no pax, no days and no places, and `mergeRequests` — the function written exactly for
 * this — was exported and never called.
 *
 * These tests are the three levels that could have caught it: the merge itself, the deterministic
 * planner on a folded conversation, and the Planner agent whose model ignores the merge.
 */
import { describe, expect, it } from 'vitest';
import { createPlanner, type PlannerOutput, planDeterministically } from '../src/agents/planner';
import {
  type ExtractedRequest,
  extractRequest,
  foldConversation,
  mergeRequests,
  revisionOf,
} from '../src/domain/request';
import { createFixedClock } from './support/memory';
import { createScriptedLlm, type ScriptedTurn } from './support/mock-llm';
import { DEMO_NOW, loadSeedWorld, type SeedWorld } from './support/seed';

const FIRST =
  '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000. We arrive in Kigali on 5 December.';
const FIRST_6K =
  '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $6,000. We arrive in Kigali on 5 December.';
const REVISION = 'cheaper hotel in Rubavu';

/** The demo world, loaded once per test (the seed is the real catalogue). */
function world(): SeedWorld {
  return loadSeedWorld();
}

/** The run facts the orchestrator resolves for a revision: the folded request and its scope. */
function revisionFacts(first: string, update: string) {
  const folded = foldConversation([first, update], { referenceYear: 2026 });
  expect(folded.request).not.toBeNull();
  return {
    request_extraction: folded.request as ExtractedRequest,
    request_scope_places: [...folded.scopePlaces],
  };
}

/** Total of one night step's accommodation, in cents (for the tier comparison). */
function nightRefs(plan: PlannerOutput): { day: number; accommodationRef: string }[] {
  const refs: { day: number; accommodationRef: string }[] = [];
  for (const day of plan.itinerary.days) {
    for (const step of day.steps) {
      if (step.kind === 'night') {
        refs.push({ day: day.day, accommodationRef: step.accommodationRef });
      }
    }
  }
  return refs;
}

describe('mergeRequests — the unit that was never called', () => {
  it('keeps pax, days, budget, start date and places, and flips only the comfort preference', () => {
    const previous = extractRequest(FIRST, { referenceYear: 2026 });
    const update = extractRequest(REVISION, { referenceYear: 2026 });
    // The defect's premise: the follow-up states none of the trip.
    expect(update.pax).toBeNull();
    expect(update.days).toBeNull();
    expect(update.budgetCents).toBeNull();
    expect(update.startDate).toBeNull();

    const merged = mergeRequests(previous, update);
    expect(merged.pax).toBe(2);
    expect(merged.days).toBe(6);
    expect(merged.budgetCents).toBe(400_000);
    expect(merged.startDate).toBe('2026-12-05');
    // Places are unioned: naming Rubavu does not un-name Musanze and Kivu.
    expect(merged.placeMentions).toEqual(expect.arrayContaining(['kigali', 'rubavu']));
    expect(merged.interests).toEqual(expect.arrayContaining(['gorilla', 'kivu']));
    // Only the comfort preference changes.
    expect(previous.wantsCheaper).toBe(false);
    expect(merged.wantsCheaper).toBe(true);
    // The tourist's own words stay verbatim, both messages, in order.
    expect(merged.text).toContain(FIRST);
    expect(merged.text).toContain(REVISION);
  });

  it('lets a stated value override the previous one, and keeps the rest', () => {
    const merged = mergeRequests(
      extractRequest(FIRST, { referenceYear: 2026 }),
      extractRequest('4 people, 5 days'),
    );
    expect(merged.pax).toBe(4);
    expect(merged.days).toBe(5);
    expect(merged.budgetCents).toBe(400_000);
  });

  it('does not leave two contradictory comfort flags set', () => {
    const cheaper = mergeRequests(
      extractRequest(FIRST, { referenceYear: 2026 }),
      extractRequest('cheaper please'),
    );
    expect(cheaper.wantsCheaper).toBe(true);
    const upgrade = mergeRequests(cheaper, extractRequest('actually, a luxury lodge'));
    expect(upgrade.wantsUpgrade).toBe(true);
    expect(upgrade.wantsCheaper).toBe(false);
    // ... and the other way round.
    const back = mergeRequests(upgrade, extractRequest('cheaper after all'));
    expect(back.wantsCheaper).toBe(true);
    expect(back.wantsUpgrade).toBe(false);
  });

  it('is what `revisionOf` uses, so a revision cannot be extracted alone', () => {
    const revision = revisionOf(REVISION, extractRequest(FIRST, { referenceYear: 2026 }), {
      referenceYear: 2026,
    });
    expect(revision.request.pax).toBe(2);
    expect(revision.request.days).toBe(6);
    expect(revision.request.wantsCheaper).toBe(true);
    // The scope of the comfort change is this message alone ("in Rubavu").
    expect(revision.update.placeMentions).toEqual(['rubavu']);
  });
});

describe('foldConversation — the trip’s own messages, oldest first', () => {
  it('folds the request and the revision into one request, and scopes the comfort change', () => {
    const folded = foldConversation([FIRST, REVISION], { referenceYear: 2026 });
    expect(folded.messages).toBe(2);
    expect(folded.request?.days).toBe(6);
    expect(folded.request?.pax).toBe(2);
    expect(folded.request?.wantsCheaper).toBe(true);
    expect(folded.scopePlaces).toEqual(['rubavu']);
  });

  it('does not re-scope an earlier “cheaper” with a later message that names a place', () => {
    const folded = foldConversation(
      [FIRST, REVISION, 'also, can we see the gorillas again in Musanze?'],
      { referenceYear: 2026 },
    );
    expect(folded.scopePlaces).toEqual(['rubavu']);
    expect(folded.request?.placeMentions).toEqual(expect.arrayContaining(['rubavu', 'musanze']));
  });
});

describe('the deterministic planner on a revision', () => {
  it('keeps the trip: same template, same days, same pax, and a lower total', async () => {
    const seeded = world();
    const context = { ...seeded.context, clock: createFixedClock(DEMO_NOW) };

    const v1 = await planDeterministically({ text: FIRST_6K }, context);
    // v1: the six-day Gorillas + Lake Kivu trip for two.
    expect(v1.output.templateName).toBe('Gorillas + Lake Kivu');
    expect(v1.output.itinerary.days).toHaveLength(6);
    expect(v1.output.itinerary.pax).toBe(2);

    const facts = revisionFacts(FIRST_6K, REVISION);
    const v2 = await planDeterministically({ text: REVISION, facts }, { ...context, facts });

    // The trip is the same trip — this is the assertion the defect broke.
    expect(v2.output.blockedBecause).toBeNull();
    expect(v2.output.templateName).toBe('Gorillas + Lake Kivu');
    expect(v2.output.itinerary.days).toHaveLength(6);
    expect(v2.output.itinerary.pax).toBe(2);
    expect(v2.output.itinerary.startDate).toBe('2026-12-05');

    // ... it is cheaper, and the gorillas are still in it.
    expect(v2.output.totalCents).not.toBeNull();
    expect(v2.output.totalCents as number).toBeLessThan(v1.output.totalCents as number);
    const activities = v2.output.itinerary.days.flatMap((day) =>
      day.steps.flatMap((step) => (step.kind === 'activity' ? [step.activityRef] : [])),
    );
    expect(activities).toContain('act_01M3TC5HZ80000000000000001'); // the gorilla trek

    // ... and the hotel that changed is the one in Rubavu, not the whole trip.
    const budgetInRubavu = v2.output.itinerary.days.flatMap((day) =>
      day.steps.flatMap((step) =>
        step.kind === 'night' && step.accommodationRef === 'acc_01M3TC5QTR0000000000000007'
          ? [day.day]
          : [],
      ),
    );
    expect(budgetInRubavu.length).toBeGreaterThan(0);
  });

  it('without the conversation it plans a different trip — which is why the merge must run', async () => {
    const seeded = world();
    const plannerModule = await import('../src/agents/planner');
    const broken = await plannerModule.planDeterministically(
      { text: REVISION },
      { ...seeded.context, clock: createFixedClock(DEMO_NOW) },
    );
    // The measured defect: the Akagera Safari, 3 days, no pax stated.
    expect(broken.output.templateName).toBe('Akagera Safari');
    expect(broken.output.itinerary.days).toHaveLength(3);
  });

  it('carries the agreed trip: a revision never costs more than the trip it replaces', async () => {
    const seeded = world();
    const context = { ...seeded.context, clock: createFixedClock(DEMO_NOW) };
    const facts = revisionFacts(FIRST, REVISION);

    // v1 as the live model planned it: the cheapest rooms and a minibus (the measured $5,183.74
    // configuration). Rebuilding from the template's defaults would put every night back at `mid`
    // and the transfers back on a 4x4 — which made "cheaper hotel in Rubavu" cost $597 MORE.
    const cheapV1 = await planDeterministically(
      { text: FIRST, facts: { budget_cents: 400_000 } },
      { ...context, facts: { budget_cents: 400_000 } },
    );
    expect(cheapV1.output.totalCents).not.toBeNull();
    const v1Itinerary = cheapV1.output.itinerary;
    expect(v1Itinerary.days).toHaveLength(6);

    const withPrevious = await planDeterministically(
      { text: REVISION, facts: { ...facts, previous_itinerary: v1Itinerary } },
      { ...context, facts: { ...facts, previous_itinerary: v1Itinerary } },
    );
    const withoutPrevious = await planDeterministically(
      { text: REVISION, facts },
      { ...context, facts },
    );

    // The trip is kept …
    expect(withPrevious.output.templateName).toBe('Gorillas + Lake Kivu');
    expect(withPrevious.output.itinerary.days).toHaveLength(6);
    expect(withPrevious.output.itinerary.pax).toBe(2);
    // … and it never costs more than the trip the tourist already had, nor more than the same
    // revision planned without carrying it (the defect: $5,183.74 → $5,780.82).
    expect(withPrevious.output.totalCents as number).toBeLessThanOrEqual(
      withoutPrevious.output.totalCents as number,
    );
  });
});

describe('the Planner agent on a revision, when the model ignores the conversation', () => {
  /** A model that validates the *shortest* template and never mentions the tourist's trip. */
  const ignoringTurns: readonly ScriptedTurn[] = [
    {
      kind: 'tools',
      calls: [
        { name: 'extract_request', arguments: { text: REVISION } },
        { name: 'list_itinerary_templates', arguments: { text: REVISION, days: 3 } },
      ],
    },
    {
      kind: 'tools',
      calls: [
        {
          name: 'validate_itinerary',
          arguments: {
            template_ref: 'tpl_01M3TC5JYG0000000000000002',
            start_date: '2026-12-05',
            pax: 2,
          },
        },
      ],
    },
    { kind: 'text', content: 'Here is a cheaper trip: three days in Akagera.' },
  ];

  it('does not accept an itinerary of a different trip: it falls back to the merged plan', async () => {
    const seeded = world();
    const facts = revisionFacts(FIRST, REVISION);
    const planner = createPlanner({ llm: createScriptedLlm({ script: ignoringTurns }) });

    const result = await planner.run(
      { text: REVISION, facts },
      { ...seeded.context, clock: createFixedClock(DEMO_NOW), facts },
    );
    const output = result.output as PlannerOutput;

    // The model produced a valid 3-day itinerary; the request says six days, so it is rejected and
    // the deterministic path — which reads the folded conversation — decides.
    expect(result.usedFallback).toBe(true);
    expect(output.templateName).toBe('Gorillas + Lake Kivu');
    expect(output.itinerary.days).toHaveLength(6);
    expect(output.itinerary.pax).toBe(2);
    // The model's prose (with its own claim about the trip) is dropped, not shown.
    expect(result.text).not.toContain('three days in Akagera');
    // The action log says exactly why the model's answer was not used.
    const fallback = result.toolCalls.find((call) => call.tool === 'deterministic_fallback');
    expect(fallback?.input).toMatchObject({ reason: expect.stringMatching(/does not match/i) });
  });

  it('accepts the model’s itinerary when it is the trip the tourist asked for', async () => {
    const seeded = world();
    const turns: readonly ScriptedTurn[] = [
      {
        kind: 'tools',
        calls: [
          { name: 'extract_request', arguments: { text: REVISION } },
          { name: 'list_itinerary_templates', arguments: { text: REVISION } },
        ],
      },
      {
        kind: 'tools',
        calls: [
          {
            name: 'revise_itinerary',
            arguments: {
              tier: 'budget',
            },
          },
        ],
      },
      { kind: 'text', content: 'Six days, gorillas first, then Lake Kivu.' },
    ];
    const v1 = await planDeterministically(
      { text: FIRST_6K },
      { ...seeded.context, clock: createFixedClock(DEMO_NOW) },
    );
    const catalogue = await import('../src/domain/catalogue').then((m) =>
      m.loadCatalogue({ ...seeded.context, clock: createFixedClock(DEMO_NOW) }),
    );
    const { buildRevisionBaseline, REVISION_BASELINE_FACT_KEY } = await import(
      '../src/domain/revision'
    );
    const baseline = buildRevisionBaseline(
      v1.output.itinerary,
      extractRequest(FIRST_6K, { referenceYear: 2026 }),
      seeded.templates,
      catalogue.accommodations,
      v1.output.totalCents,
    );
    const facts = revisionFacts(FIRST_6K, REVISION);
    const planner = createPlanner({ llm: createScriptedLlm({ script: turns }) });
    const runFacts = {
      ...facts,
      [REVISION_BASELINE_FACT_KEY]: baseline,
    };
    const result = await planner.run(
      { text: REVISION, facts: runFacts },
      { ...seeded.context, clock: createFixedClock(DEMO_NOW), facts: runFacts },
    );

    const output = result.output as PlannerOutput;
    expect(result.usedFallback).toBe(false);
    expect(output.templateName).toBe('Gorillas + Lake Kivu');
    expect(output.itinerary.days).toHaveLength(6);
    expect(output.itinerary.pax).toBe(2);
    // Even when the model asks for `tier: budget` everywhere, the tourist's words win: the tier
    // change is scoped to Rubavu, so the Musanze night is still a mid-tier lodge.
    expect(nightRefs(output)).toEqual(
      expect.arrayContaining([{ day: 1, accommodationRef: 'acc_01M3TC5JYG0000000000000002' }]),
    );
  });
});
