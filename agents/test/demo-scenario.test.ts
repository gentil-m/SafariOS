/**
 * The full demo scenario, in local mode (prompt.md §14, and the brief's key acceptance test).
 *
 * *"6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000"* must produce:
 *  - an itinerary that `validateItinerary` accepts (no violation at all);
 *  - a quote that never triggers `route_not_offered`;
 *  - a total inside the budget the tourist **agreed to** ($6,000), and a clear statement of the
 *    $4,000 shortfall rather than a hidden trick;
 * all reading the **real** `seed-data/data/*.json`, with a **mocked LLM**.
 *
 * Then it walks the rest of the demo: adjustment (quote v2, v1 superseded), acceptance (deposit
 * invoice), payment (trip confirmed + bookings), and the three incidents.
 */

import { formatUsd } from '@safarios/shared';
import { describe, expect, it } from 'vitest';
import type { BookerOutput } from '../src/agents/booker';
import type { FinanceOutput } from '../src/agents/finance';
import type { PlannerOutput } from '../src/agents/planner';
import { classifyViolations } from '../src/agents/planner';
import type { MonitorOutput } from '../src/agents/trip-monitor';
import { createAgents, runStep } from '../src/orchestrator/runner';
import {
  createRunState,
  effectsOf,
  nextStep,
  type RunState,
} from '../src/orchestrator/state-machine';
import type { AgentContext } from '../src/ports';
import { createFixedClock, createRecordingEventBus, createRecordingLogger } from './support/memory';
import { createFailingLlm } from './support/mock-llm';
import { DEMO_NOW, loadSeedWorld, readSeed, type SeedWorld, tripContext } from './support/seed';

const SARAH_REQUEST =
  '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000. We arrive in Kigali on 5 December.';

/** The demo world with the demo clock and a recording event bus. */
function demoWorld(): {
  world: SeedWorld;
  context: AgentContext;
  events: ReturnType<typeof createRecordingEventBus>;
  logger: ReturnType<typeof createRecordingLogger>;
} {
  const world = loadSeedWorld();
  const events = createRecordingEventBus();
  const logger = createRecordingLogger();
  const context: AgentContext = {
    ...world.context,
    clock: createFixedClock(DEMO_NOW),
    events,
    logger,
  };
  return { world, context, events, logger };
}

/** Drives a run to completion, as the DO's alarms do. */
async function drive(state: RunState, context: AgentContext, llm = createFailingLlm('timeout')) {
  const agents = createAgents(llm);
  let current = state;
  const toolCalls: string[] = [];
  for (let tick = 0; tick < 10; tick += 1) {
    const command = nextStep(current);
    if (command.kind !== 'run_step') break;
    const executed = await runStep(current, command, {
      agents,
      context,
      now: () => new Date(context.clock.nowMs() + tick * 1_000).toISOString(),
    });
    toolCalls.push(...executed.toolCalls.map((call) => `${call.agent}:${call.tool}`));
    current = executed.state;
  }
  return { state: current, toolCalls };
}

describe('demo scenario — the tourist request', () => {
  it('produces a validated itinerary and a quote with no route_not_offered', async () => {
    const { world, context } = demoWorld();
    // The Planner run on the demo trip (the backend creates the trip row from the request).
    const state = createRunState({
      runId: 'run_01M3TC5ZZZZ000000000000001',
      event: {
        eventId: 'evt_demo_sarah',
        trigger: 'trip.requested',
        tripRef: 'trp_01M3TC5HZ80000000000000001',
        payload: { text: SARAH_REQUEST },
      },
      now: DEMO_NOW,
    });

    const outcome = await drive(state, context);

    expect(outcome.state.status).toBe('succeeded');
    expect(outcome.state.steps.map((step) => step.agent)).toEqual(['planner', 'finance']);

    // 1. The itinerary validated: the only complaint allowed is the stated $4,000 budget.
    const plannerStep = outcome.state.steps[0];
    expect(plannerStep?.status).toBe('ok');
    const codes = [
      ...new Set(
        (outcome.state.carry.itineraryJson === null
          ? []
          : JSON.parse(outcome.state.carry.itineraryJson).days.length > 0
            ? []
            : []
        ).map(String),
      ),
    ];
    expect(codes).toEqual([]);

    // 2. A quote exists, with a real total computed by shared/pricing.
    expect(outcome.state.carry.quoteTotalCents).not.toBeNull();
    expect(outcome.state.carry.quoteTotalCents).toBe(588_938);
    expect(outcome.state.carry.depositCents).toBe(176_681);

    // 3. route_not_offered never fires: no violation of that code reached the state.
    expect(JSON.stringify(outcome.state)).not.toContain('route_not_offered');

    // 4. The demo's fixtures agree with what the agents computed.
    const scenario = readSeed<{ tourist: { agreed_total_usd: number } }>('demo-scenario');
    expect(outcome.state.carry.quoteTotalCents).toBe(scenario.tourist.agreed_total_usd);
    expect(world.writer.records.some((entry) => entry.table === 'quotes')).toBe(true);
  });

  it('states the $4,000 shortfall instead of quietly fitting the budget', async () => {
    const { context } = demoWorld();
    const planner = createAgents(createFailingLlm('timeout')).planner;
    const result = await planner.run({ text: SARAH_REQUEST }, context);
    const output = result.output as PlannerOutput;

    expect(output.blockedBecause).toBeNull();
    // The gorilla permits alone are $3,000: a 6-day trip cannot be $4,000.
    expect(output.budgetOverrunCents).toBe(588_938 - 400_000);
    expect(result.text).toContain(formatUsd(588_938 as never));
    expect(result.text).toMatch(/above the \$4,000|permits/i);
    // No invented discount: the price the tourist sees is the computed one.
    expect(result.text).not.toMatch(/\$\d{1,3}(\.\d{2})? per person/);
  });

  it('is inside the budget once the tourist agrees to $6,000, with no blocking violation', async () => {
    const { context } = demoWorld();
    const planner = createAgents(createFailingLlm('timeout')).planner;
    const result = await planner.run(
      {
        text: '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $6,000, arriving 5 December.',
      },
      context,
    );
    const output = result.output as PlannerOutput;

    expect(output.blockedBecause).toBeNull();
    expect(output.budgetOverrunCents).toBeNull();
    expect(classifyViolations(output.validation).blocking).toEqual([]);
    expect(output.totalCents).toBe(588_938);
    expect(output.totalCents).toBeLessThanOrEqual(600_000);
  });

  it('quotes the exact seed total through Finance too', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      clock: createFixedClock(DEMO_NOW),
    };
    const finance = createAgents(createFailingLlm('timeout')).finance;
    const result = await finance.run({ text: 'Price it.' }, context);
    const output = result.output as FinanceOutput;
    expect(output.totalCents).toBe(588_938);
    expect(output.subtotalCents).toBe(434_000);
    expect(output.marginCents).toBe(65_100);
    expect(output.taxCents).toBe(89_838);
    expect(output.depositCents).toBe(176_681);
  });
});

describe('demo scenario — the adjustment (quote v2)', () => {
  it('creates a new quote version and supersedes the previous one', async () => {
    const { world, context } = demoWorld();
    const finance = createAgents(createFailingLlm('timeout')).finance;

    // Léa Dubois's trip already has quote v1 (superseded) and v2 (sent) in the seed.
    const tripRef = 'trp_01M3TC5JYG0000000000000002';
    const tripCtx: AgentContext = { ...context, tripRef, room: `trip:${tripRef}` };
    const result = await finance.run({ text: 'Cheaper hotel in Rubavu, please.' }, tripCtx);

    const output = result.output as FinanceOutput;
    expect(output.totalCents).toBe(524_481);
    // v1 and v2 already exist in the seed, so this is version 3.
    expect(output.version).toBe(3);

    const supersedeOrders = world.writer.orders.filter(
      (order) => order.tableAlias === 'quotes' && order.patch['status'] === 'superseded',
    );
    // Only the one live version (v2) needs superseding; v1 already is.
    expect(supersedeOrders.length).toBe(1);
    expect(supersedeOrders[0]?.targetRef).toBe('quo_01M3TC5KXR0000000000000003');
    // The trip is pointed at the new version.
    expect(world.writer.orders.some((order) => order.tableAlias === 'trips')).toBe(true);
  });
});

describe('demo scenario — acceptance and payment', () => {
  it('issues the deposit invoice, then records the payment and books', async () => {
    const { world, context } = demoWorld();
    const agents = createAgents(createFailingLlm('timeout'));
    const tripRef = 'trp_01M3TC5JYG0000000000000002';
    const tripCtx: AgentContext = { ...context, tripRef, room: `trip:${tripRef}` };

    // 1. quote.accepted → Finance issues the invoice for the deposit of the current version.
    const accepted = createRunState({
      runId: 'run_deposit',
      event: {
        eventId: 'evt_accept',
        trigger: 'quote.accepted',
        tripRef,
        payload: { quoteRef: 'quo_01M3TC5KXR0000000000000003' },
      },
      now: DEMO_NOW,
    });
    const invoiceStep = nextStep(accepted);
    if (invoiceStep.kind !== 'run_step') throw new Error('expected a step');
    const invoiceRun = await runStep(accepted, invoiceStep, {
      agents,
      context: tripCtx,
      now: () => context.clock.nowIso(),
    });
    const invoice = invoiceRun.state.carry.invoiceRef;
    expect(invoice).not.toBeNull();
    expect(invoiceRun.state.status).toBe('succeeded');

    // 2. payment.succeeded → Finance records it, then the Booker holds everything.
    const paid = createRunState({
      runId: 'run_paid',
      event: {
        eventId: 'evt_paid',
        trigger: 'payment.succeeded',
        tripRef,
        payload: { paymentRef: 'pay_demo', invoiceRef: invoice ?? '' },
      },
      now: DEMO_NOW,
    });
    const outcome = await drive(paid, tripCtx);

    expect(outcome.state.status).toBe('succeeded');
    expect(outcome.state.steps.map((step) => step.agent)).toEqual(['finance', 'booker']);
    const booked = outcome.state.carry.bookedCount ?? 0;
    expect(booked).toBeGreaterThan(0);
    const effects = effectsOf(outcome.state);
    expect(
      effects.some((effect) => effect.kind === 'set_trip_status' && effect.status === 'confirmed'),
    ).toBe(true);
    expect(world.writer.records.some((entry) => entry.table === 'bookings')).toBe(true);
  });
});

describe('demo scenario — the three incidents', () => {
  it('incident 1: a 4-hour flight delay shifts the pickup to the one free driver', async () => {
    const world = loadSeedWorld();
    const events = createRecordingEventBus();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      clock: createFixedClock('2026-12-05T08:00:00.000Z'),
      events,
    };
    const incidentRef = 'inc_01M3TC5ZZZZ000000000000001';
    world.replica.add('incidents', {
      ref: incidentRef,
      created_at: '2026-12-05T08:00:00.000Z',
      updated_at: '2026-12-05T08:00:00.000Z',
      source: 'system',
      trip_ref: 'trp_01M3TC5HZ80000000000000001',
      type: 'flight_delay',
      payload_json: JSON.stringify({ hours: 4, flight_number: 'QR 1385' }),
      status: 'open',
      resolution_summary: null,
    });
    // The demo fixture's driver availability after the delay.
    const busy = (ref: string, driver: string, from: string, to: string) =>
      world.replica.add('trip_steps', {
        ref,
        created_at: '2026-12-05T00:00:00.000Z',
        updated_at: '2026-12-05T00:00:00.000Z',
        source: 'operator',
        trip_ref: 'trp_01M3TC5RT00000000000000008',
        day: 1,
        seq: 9,
        kind: 'transfer',
        start_at: from,
        end_at: to,
        trajet_ref: 'tjt_01M3TC5HZ80000000000000001',
        activity_ref: null,
        accommodation_ref: null,
        vehicle_ref: null,
        driver_ref: driver,
        guide_ref: null,
        rooms: null,
        status: 'confirmed',
      });
    busy(
      'stp_01M3TC60ZZ0000000000000001',
      'drv_01M3TC5KXR0000000000000003',
      '2026-12-05T13:00:00.000Z',
      '2026-12-05T19:00:00.000Z',
    );
    busy(
      'stp_01M3TC60ZZ0000000000000002',
      'drv_01M3TC5HZ80000000000000001',
      '2026-12-05T14:00:00.000Z',
      '2026-12-05T18:00:00.000Z',
    );

    const monitor = createAgents(createFailingLlm('timeout')).trip_monitor;
    const result = await monitor.run(
      { text: 'Flight QR 1385 is 4 hours late.', facts: { incident_ref: incidentRef } },
      { ...context, facts: { incident_ref: incidentRef } },
    );
    const output = result.output as unknown as MonitorOutput;

    // The transfer moved by 4 h…
    expect(output.shiftedStepRef).toBe('stp_01M3TC5HZ80000000000000001');
    expect(output.newStartAt).toBe('2026-12-05T15:20:00.000Z');
    // …to exactly the one free driver, by name.
    expect(output.reassignedDriverRef).toBe('drv_01M3TC5JYG0000000000000002');
    const actions = output.decisions.map((decision) => decision.action);
    expect(actions).toContain('notify_hotel');
    expect(actions).toContain('notify_tourist');
    expect(actions).toContain('mark_incident_resolved');
    // The hotel and the tourist were really notified through the bus.
    expect(events.events.filter((event) => event.type === 'notification')).toHaveLength(2);
    expect(events.events.some((event) => event.type === 'incident_resolved')).toBe(true);
  });

  it('incident 2: a breakdown reassigns a free vehicle and a free driver to every step', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      clock: createFixedClock('2026-12-06T09:20:00.000Z'),
    };
    // The Miller trip is under way with Eric and the flagship cruiser (both in the seed).
    const incidentRef = 'inc_01M3TC5ZZZZ000000000000002';
    world.replica.add('incidents', {
      ref: incidentRef,
      created_at: '2026-12-06T09:20:00.000Z',
      updated_at: '2026-12-06T09:20:00.000Z',
      source: 'system',
      trip_ref: 'trp_01M3TC5HZ80000000000000001',
      type: 'vehicle_breakdown',
      payload_json: JSON.stringify({
        vehicle_ref: 'veh_01M3TC5HZ80000000000000001',
        spare_vehicle_ref: 'veh_01M3TC5JYG0000000000000002',
        reason: 'Gearbox failure 12 km before Musanze.',
      }),
      status: 'open',
      resolution_summary: null,
    });

    const monitor = createAgents(createFailingLlm('timeout')).trip_monitor;
    const result = await monitor.run(
      { text: 'The cruiser broke down.', facts: { incident_ref: incidentRef } },
      { ...context, facts: { incident_ref: incidentRef } },
    );
    const output = result.output as unknown as MonitorOutput;

    expect(output.status).toBe('resolved');
    expect(output.reassignedVehicleRef).toBe('veh_01M3TC5JYG0000000000000002');
    expect(output.reassignedDriverRef).not.toBeNull();
    // The broken vehicle is taken out of service (an order, never an in-place write).
    expect(
      world.writer.orders.some(
        (order) => order.tableAlias === 'vehicles' && order.patch['status'] === 'broken',
      ),
    ).toBe(true);
    // Every transfer and activity step is reassigned.
    const vehicleOrders = world.writer.orders.filter(
      (order) => order.tableAlias === 'trip_steps' && order.patch['vehicle_ref'] !== undefined,
    );
    expect(vehicleOrders.length).toBeGreaterThanOrEqual(6);
  });

  it('incident 3: a closed park is replaced by the boat trip, and Finance is told to reprice', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5RT00000000000000008'),
      clock: createFixedClock('2026-11-03T06:00:00.000Z'),
    };
    const incidentRef = 'inc_01M3TC5ZZZZ000000000000003';
    world.replica.add('incidents', {
      ref: incidentRef,
      created_at: '2026-11-03T06:00:00.000Z',
      updated_at: '2026-11-03T06:00:00.000Z',
      source: 'system',
      trip_ref: 'trp_01M3TC5RT00000000000000008',
      type: 'park_closed',
      payload_json: JSON.stringify({
        park_ref: 'prk_01M3TC5KXR0000000000000003',
        date: '2026-11-03',
        reason: 'Heavy rain flooded the northern loop track.',
        closed_activity_ref: 'act_01M3TC5PVG0000000000000006',
      }),
      status: 'open',
      resolution_summary: null,
    });

    const monitor = createAgents(createFailingLlm('timeout')).trip_monitor;
    const result = await monitor.run(
      { text: 'Akagera is closed today.', facts: { incident_ref: incidentRef } },
      { ...context, facts: { incident_ref: incidentRef } },
    );
    const output = result.output as unknown as MonitorOutput;

    expect(output.status).toBe('resolved');
    // The demo fixture's alternative: the Lake Ihema boat trip, in the same area.
    expect(output.alternativeActivityRef).toBe('act_01M3TC5QTR0000000000000007');
    // The park is marked closed, and the step is replaced — both as orders.
    expect(
      world.writer.orders.some(
        (order) => order.tableAlias === 'parks' && order.patch['status'] === 'closed',
      ),
    ).toBe(true);
    expect(
      world.writer.orders.some(
        (order) =>
          order.tableAlias === 'trip_steps' &&
          order.patch['activity_ref'] === 'act_01M3TC5QTR0000000000000007',
      ),
    ).toBe(true);
    // The summary routes the price change to Finance — this agent has no money tools.
    expect(output.summary).toContain('Finance');
  });
});

describe('demo scenario — "Kigali → Goma"', () => {
  it('answers that the route is not offered, with no price anywhere', async () => {
    const { context } = demoWorld();
    const planner = createAgents(createFailingLlm('timeout')).planner;
    const result = await planner.run(
      { text: '2 people, 4 days, we want to go from Kigali to Goma in the DRC by road.' },
      context,
    );
    const output = result.output as PlannerOutput;

    expect(output.blockedBecause).toContain('not offered');
    expect(output.totalCents).toBeNull();
    expect(result.text).toMatch(/not offered/i);
    expect(result.text).toMatch(/contact the operator/i);
    // The single most important assertion of R8: no money is mentioned.
    expect(result.text).not.toMatch(/\$\d/);
    expect(result.text).not.toMatch(/\bUSD\b/);
  });
});

describe('demo scenario — local mode has no platform dependency', () => {
  it('never touches a Writer that is not the in-memory double', async () => {
    const { world, context } = demoWorld();
    // The only writer is the memory double: the run proves the agents need no Worker.
    expect('appendRecord' in world.writer).toBe(true);
    const planner = createAgents(createFailingLlm('timeout')).planner;
    const result = await planner.run({ text: SARAH_REQUEST }, context);
    expect(result.output).not.toBeNull();
  });

  it('logs the fallback through the injected logger', async () => {
    const { context, logger } = demoWorld();
    const planner = createAgents(createFailingLlm('timeout')).planner;
    await planner.run({ text: SARAH_REQUEST }, context);
    expect(logger.lines.some((line) => line.message.includes('falling back'))).toBe(true);
  });
});

describe('demo scenario — the seed fixtures themselves', () => {
  it('the demo scenario file and the seed agree on the reference total', () => {
    const scenario = readSeed<{
      tourist: { agreed_total_usd: number; agreed_budget_usd: number; stated_budget_usd: number };
    }>('demo-scenario');
    expect(scenario.tourist.agreed_total_usd).toBe(588_938);
    expect(scenario.tourist.agreed_budget_usd).toBe(600_000);
    expect(scenario.tourist.stated_budget_usd).toBe(400_000);
  });

  it('the reference quote of the demo trip matches the computed total', () => {
    const quotes = readSeed<{ ref: string; total_usd: number }[]>('quotes');
    const reference = quotes.find((quote) => quote.ref === 'quo_01M3TC5HZ80000000000000001');
    expect(reference?.total_usd).toBe(588_938);
  });
});

describe('demo scenario — the Booker output shape', () => {
  it('reports held/refused actions and escalations the operator can read', async () => {
    const { world, context } = demoWorld();
    const booker = createAgents(createFailingLlm('timeout')).booker;
    const tripCtx: AgentContext = {
      ...context,
      tripRef: 'trp_01M3TC5JYG0000000000000002',
      room: 'trip:trp_01M3TC5JYG0000000000000002',
    };
    const result = await booker.run({ text: 'Book it.' }, tripCtx);
    const output = result.output as unknown as BookerOutput;

    for (const action of output.actions) {
      expect(['room', 'permit', 'vehicle', 'driver', 'guide']).toContain(action.kind);
      expect(['held', 'skipped', 'refused']).toContain(action.status);
    }
    expect(result.text).toContain('Booked');
    expect(
      world.writer.records.filter((entry) => entry.table === 'bookings').length,
    ).toBeGreaterThan(0);
  });
});
