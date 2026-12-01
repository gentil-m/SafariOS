import { describe, expect, it } from 'vitest';
import { plannerTools } from '../src/agents/planner/tools';
import { type ExtractedRequest, extractRequest } from '../src/domain/request';
import {
  buildRevisionBaseline,
  dropActivityRefsCarried,
  REVISION_BASELINE_FACT_KEY,
  type RevisionBaseline,
  resolveValidateItineraryInput,
} from '../src/domain/revision';
import type { ToolResult } from '../src/errors';
import type { AgentContext } from '../src/ports';
import type { ToolSpec } from '../src/tools/define';

async function call(
  tools: readonly ToolSpec[],
  name: string,
  args: unknown,
  context: AgentContext,
): Promise<ToolResult<unknown>> {
  const tool = tools.find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`No tool ${name}`);
  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) {
    return { ok: false, code: 'invalid_arguments', message: parsed.error.message };
  }
  return tool.handler(parsed.data as never, context);
}

function expectOk<T>(result: ToolResult<T>): T {
  if (result.ok === false) {
    throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  }
  return result.output;
}

import { planDeterministically } from '../src/agents/planner';
import { foldConversation } from '../src/domain/request';
import { createFixedClock } from './support/memory';
import { DEMO_NOW, loadSeedWorld } from './support/seed';

const FIRST =
  '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000. We arrive in Kigali on 5 December.';
const REVISION = 'cheaper hotel in Rubavu';
const GORILLA_ACT = 'act_01M3TC5HZ80000000000000001';
const GORILLAS_TPL = 'tpl_01M3TC5HZ80000000000000001';

function revisionFacts(first: string, update: string) {
  const folded = foldConversation([first, update], { referenceYear: 2026 });
  expect(folded.request).not.toBeNull();
  return {
    request_extraction: folded.request as ExtractedRequest,
    request_scope_places: [...folded.scopePlaces],
  };
}

describe('revision baseline', () => {
  it('buildRevisionBaseline carries drop_activity_refs after gorillas were dropped for budget', async () => {
    const world = loadSeedWorld();
    const context = { ...world.context, clock: createFixedClock(DEMO_NOW) };
    const withDrop = await planDeterministically(
      { text: FIRST, facts: { budget_cents: 400_000 } },
      {
        ...context,
        facts: { budget_cents: 400_000 },
      },
      { dropActivityRefs: [GORILLA_ACT] },
    );
    expect(withDrop.output.blockedBecause).toBeNull();
    const catalogue = await import('../src/domain/catalogue').then((m) => m.loadCatalogue(context));
    const baseline = buildRevisionBaseline(
      withDrop.output.itinerary,
      extractRequest(FIRST, { referenceYear: 2026 }),
      world.templates,
      catalogue.accommodations,
      withDrop.output.totalCents,
    );
    expect(baseline).not.toBeNull();
    expect(baseline?.drop_activity_refs).toContain(GORILLA_ACT);
    const template = world.templates.find((row) => row.ref === GORILLAS_TPL);
    expect(template).toBeDefined();
    expect(dropActivityRefsCarried(withDrop.output.itinerary, template!)).toContain(GORILLA_ACT);
  });

  it('resolveValidateItineraryInput fills missing fields from revision_baseline', () => {
    const baseline: RevisionBaseline = {
      template_ref: GORILLAS_TPL,
      template_name: 'Gorillas + Lake Kivu',
      start_date: '2026-12-05',
      pax: 2,
      budget_cents: 400_000,
      drop_activity_refs: [GORILLA_ACT],
      tier_by_location: null,
      vehicle_type: 'minibus',
      previous_total_cents: 181_838,
    };
    const resolved = resolveValidateItineraryInput({}, baseline, null);
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.input.template_ref).toBe(GORILLAS_TPL);
    expect(resolved.input.drop_activity_refs).toEqual([GORILLA_ACT]);
    expect(resolved.input.pax).toBe(2);
  });

  it('validate_itinerary rejects a cheaper revision that raises the total', async () => {
    const world = loadSeedWorld();
    const context = { ...world.context, clock: createFixedClock(DEMO_NOW) };
    const withDrop = await planDeterministically(
      { text: FIRST, facts: { budget_cents: 400_000 } },
      { ...context, facts: { budget_cents: 400_000 } },
      { dropActivityRefs: [GORILLA_ACT] },
    );
    const facts = revisionFacts(FIRST, REVISION);
    const catalogue = await import('../src/domain/catalogue').then((m) => m.loadCatalogue(context));
    const baseline = buildRevisionBaseline(
      withDrop.output.itinerary,
      facts.request_extraction,
      world.templates,
      catalogue.accommodations,
      withDrop.output.totalCents,
    );
    expect(baseline).not.toBeNull();
    const runContext = {
      ...context,
      facts: {
        ...facts,
        [REVISION_BASELINE_FACT_KEY]: baseline as RevisionBaseline,
      },
    };
    const bad = await call(
      plannerTools,
      'validate_itinerary',
      {
        template_ref: GORILLAS_TPL,
        start_date: '2026-12-05',
        pax: 2,
        drop_activity_refs: [],
        tier: 'budget',
      },
      runContext,
    );
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.code).toBe('revision_price_increase');

    const ok = await call(plannerTools, 'revise_itinerary', {}, runContext);
    const output = expectOk(ok) as { valid: boolean; totalCents: number | null };
    expect(output.valid).toBe(true);
    expect(output.totalCents).not.toBeNull();
    expect(output.totalCents as number).toBeLessThan(baseline?.previous_total_cents as number);
  });
});
