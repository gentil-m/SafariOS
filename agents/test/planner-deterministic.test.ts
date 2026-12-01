/**
 * The seed world must load, and the deterministic planner must produce an organised itinerary for
 * the demo request. This is the canary for the whole package: if `seed-data` drifts from `shared/`,
 * or the builder misreads the templates, this fails first and cheaply.
 */
import { describe, expect, it } from 'vitest';
import { classifyViolations, planDeterministically } from '../src/agents/planner';
import { createFixedClock } from './support/memory';
import { DEMO_NOW, loadSeedWorld, readSeed } from './support/seed';

const SARAH_REQUEST =
  'We are two, arriving in Kigali on 5 December, and the gorillas are the whole point of the trip. Six days, then Lake Kivu to relax before we fly home. Our budget was around $4,000 — tell us what is realistic.';

const DEMO_SCENARIO = readSeed<{
  tourist: { agreed_budget_usd: number; agreed_total_usd: number };
}>('demo-scenario');

describe('deterministic planner on the real seed', () => {
  it('loads every seed table the agents read', () => {
    const world = loadSeedWorld();
    expect(world.replica.tables['locations']?.length).toBe(10);
    expect(world.replica.tables['trajets']?.length).toBeGreaterThanOrEqual(20);
    expect(world.templates.length).toBe(4);
  });

  it('builds the Gorillas + Lake Kivu itinerary for 2 pax from 5 December', async () => {
    const world = loadSeedWorld();
    const planned = await planDeterministically({ text: SARAH_REQUEST }, world.context);

    expect(planned.output.blockedBecause).toBeNull();
    expect(planned.output.templateName).toBe('Lake Kivu');
    expect(
      planned.output.itinerary.days.some((day) =>
        day.steps.some(
          (step) => step.kind === 'activity' && step.activityRef === 'act_01M3TC5HZ80000000000000001',
        ),
      ),
    ).toBe(false);
    expect(planned.output.itinerary.startDate).toBe('2026-12-05');
    expect(planned.output.itinerary.endDate).toBe('2026-12-10');
    expect(planned.output.itinerary.days).toHaveLength(6);
    expect(planned.output.itinerary.pax).toBe(2);
    expect(planned.output.validation.totalCents).toBeLessThanOrEqual(400_000);
  });

  it('is organised: no blocking violation at all', async () => {
    const world = loadSeedWorld();
    const planned = await planDeterministically({ text: SARAH_REQUEST }, world.context);
    const { blocking } = classifyViolations(planned.output.validation);
    expect(blocking).toEqual([]);
  });

  it('never reports route_not_offered on the demo itinerary', async () => {
    const world = loadSeedWorld();
    const planned = await planDeterministically({ text: SARAH_REQUEST }, world.context);
    const codes = planned.output.validation.violations.map((violation) => violation.code);
    expect(codes).not.toContain('route_not_offered');
  });

  it('drops costly activities until the stated $4,000 budget fits', async () => {
    const world = loadSeedWorld();
    const planned = await planDeterministically({ text: SARAH_REQUEST }, world.context);
    expect(planned.output.totalCents).not.toBeNull();
    expect(planned.output.totalCents as number).toBeLessThanOrEqual(400_000);
    expect(planned.output.budgetOverrunCents).toBeNull();
    expect(planned.output.validation.valid).toBe(true);
  });

  it('is within budget once the tourist agrees to the realistic figure', async () => {
    const world = loadSeedWorld();
    const planned = await planDeterministically(
      {
        text: `We are two, 5 December, six days, gorillas and Lake Kivu. Our budget is $${String(
          DEMO_SCENARIO.tourist.agreed_budget_usd / 100,
        )}.`,
      },
      world.context,
    );
    expect(planned.output.totalCents).not.toBeNull();
    expect(planned.output.totalCents).toBeLessThanOrEqual(DEMO_SCENARIO.tourist.agreed_budget_usd);
    expect(planned.output.budgetOverrunCents).toBeNull();
    expect(classifyViolations(planned.output.validation).blocking).toEqual([]);
  });

  it('does not depend on the wall clock: two runs are identical apart from step ids', async () => {
    const a = await planDeterministically(
      { text: SARAH_REQUEST },
      { ...loadSeedWorld({ now: DEMO_NOW }).context, clock: createFixedClock(DEMO_NOW) },
    );
    const b = await planDeterministically(
      { text: SARAH_REQUEST },
      {
        ...loadSeedWorld({ now: '2027-03-01T07:00:00.000Z' }).context,
        clock: createFixedClock('2026-11-20T09:00:00.000Z'),
      },
    );
    const strip = (itinerary: typeof a.output.itinerary) =>
      itinerary.days.map((day) => ({
        date: day.date,
        steps: day.steps.map((step) => ({ ...step, id: 'id' })),
      }));
    expect(strip(a.output.itinerary)).toEqual(strip(b.output.itinerary));
  });
});
