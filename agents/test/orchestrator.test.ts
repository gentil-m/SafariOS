/**
 * The orchestrator: the routing table, the step machine, idempotency per event id, and the full
 * `trip.requested` pipeline end to end (prompt.md §10.1).
 *
 * The runner is driven exactly as the backend's `OrchestratorDO` drives it — one `nextStep` per
 * alarm — but here synchronously, so a whole pipeline is asserted in one test.
 */
import { describe, expect, it } from 'vitest';
import {
  AGENT_NAMES,
  agentsFor,
  isOrchestratorTrigger,
  ORCHESTRATOR_TRIGGERS,
  type OrchestratorEvent,
  primaryAgent,
  route,
} from '../src/orchestrator/routing';
import { createAgents, createStepRunner, runStep } from '../src/orchestrator/runner';
import {
  applyStep,
  createMemoryLedger,
  createRunState,
  effectsOf,
  nextStep,
  parseRunState,
  type RunState,
  resolveRunFacts,
  serialiseRunState,
  startRun,
} from '../src/orchestrator/state-machine';
import type { AgentContext } from '../src/ports';
import { createFixedClock, createRecordingEventBus } from './support/memory';
import {
  createFailingLlm,
  createScriptedLlm,
  loadFixture,
  type RecordedScript,
} from './support/mock-llm';
import { DEMO_NOW, loadSeedWorld, tripContext } from './support/seed';

const DEMO_EVENT: OrchestratorEvent = {
  eventId: 'evt_demo_request_1',
  trigger: 'trip.requested',
  tripRef: 'trp_01M3TC5JYG0000000000000002',
  payload: {
    text: 'We are two, 5 December, six days, gorillas and Lake Kivu.',
    budget_cents: 560_000,
  },
};

/** Drives a run to completion the way the DO does. */
async function driveToCompletion(
  state: RunState,
  context: AgentContext,
  llm: ReturnType<typeof createFailingLlm>,
): Promise<{ state: RunState; steps: number; toolCalls: string[] }> {
  const agents = createAgents(llm);
  let current = state;
  let steps = 0;
  const toolCalls: string[] = [];

  for (;;) {
    const command = nextStep(current);
    if (command.kind === 'done') return { state: current, steps, toolCalls };
    if (command.kind === 'wait') {
      return {
        state: { ...current, status: 'waiting', message: command.reason },
        steps,
        toolCalls,
      };
    }
    const executed = await runStep(current, command, {
      agents,
      context,
      now: () => new Date(Date.parse(DEMO_NOW) + steps * 1_000).toISOString(),
    });
    toolCalls.push(...executed.toolCalls.map((call) => `${call.agent}:${call.tool}`));
    current = executed.state;
    steps += 1;
    if (steps > 20) throw new Error('run did not terminate');
  }
}

describe('the routing table (prompt.md §10.1)', () => {
  it('covers every trigger the backend can emit', () => {
    expect(ORCHESTRATOR_TRIGGERS).toHaveLength(13);
    for (const trigger of ORCHESTRATOR_TRIGGERS) {
      expect(route(trigger).trigger).toBe(trigger);
      expect(route(trigger).steps.length).toBeGreaterThan(0);
    }
  });

  it('routes each event to the agents the spec names', () => {
    expect(primaryAgent('trip.requested')).toBe('planner');
    expect(agentsFor('trip.requested')).toEqual(['planner', 'finance']);
    expect(agentsFor('trip.message')).toEqual(['planner', 'finance']);
    expect(agentsFor('channel.message_received')).toEqual(['planner', 'finance']);
    expect(agentsFor('quote.accepted')).toEqual(['finance']);
    expect(agentsFor('payment.succeeded')).toEqual(['finance', 'booker']);
    expect(agentsFor('incident.flight_delay')).toEqual(['trip_monitor']);
    expect(agentsFor('incident.vehicle_breakdown')).toEqual(['trip_monitor']);
    expect(agentsFor('incident.park_closed')).toEqual(['trip_monitor']);
    expect(agentsFor('operator.command')).toEqual(['operator_assistant']);
    expect(agentsFor('tourist.question')).toEqual(['travel_assistant']);
    expect(agentsFor('order.applied')).toEqual(['trip_monitor']);
    expect(agentsFor('order.rejected')).toEqual(['trip_monitor']);
  });

  it('declares the trip status each event leads to', () => {
    expect(route('trip.requested').resultingTripStatus).toBe('quoted');
    expect(route('payment.succeeded').resultingTripStatus).toBe('accepted');
    expect(route('quote.accepted').resultingTripStatus).toBe('accepted');
    // An incident never changes the trip status: it changes steps.
    expect(route('incident.flight_delay').resultingTripStatus).toBe(null);
  });

  it('only routes incidents through the incident-facts path', () => {
    for (const trigger of ORCHESTRATOR_TRIGGERS) {
      expect(route(trigger).needsIncidentFacts).toBe(trigger.startsWith('incident.'));
    }
  });

  it('rejects an unknown trigger', () => {
    expect(isOrchestratorTrigger('trip.deleted')).toBe(false);
    expect(isOrchestratorTrigger('trip.requested')).toBe(true);
  });

  it('uses only the six canonical agent names', () => {
    for (const trigger of ORCHESTRATOR_TRIGGERS) {
      for (const agent of agentsFor(trigger)) {
        expect(AGENT_NAMES).toContain(agent);
      }
    }
  });
});

describe('idempotency per event id', () => {
  it('never starts two runs for the same event, even when the id is repeated', async () => {
    const ledger = createMemoryLedger();
    let counter = 0;
    const deps = {
      ledger,
      newRunId: () => {
        counter += 1;
        return `run_${String(counter).padStart(3, '0')}`;
      },
      now: () => DEMO_NOW,
    };

    const first = await startRun(DEMO_EVENT, deps);
    const second = await startRun(DEMO_EVENT, deps);

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.state.runId).toBe(first.state.runId);
    expect(counter).toBe(1);
    expect(ledger.entries.size).toBe(1);
  });

  it('starts a new run for a different event id', async () => {
    const ledger = createMemoryLedger();
    let counter = 0;
    const deps = {
      ledger,
      newRunId: () => {
        counter += 1;
        return `run_${String(counter).padStart(3, '0')}`;
      },
      now: () => DEMO_NOW,
    };
    const a = await startRun(DEMO_EVENT, deps);
    const b = await startRun({ ...DEMO_EVENT, eventId: 'evt_demo_request_2' }, deps);
    expect(a.state.runId).not.toBe(b.state.runId);
    expect(ledger.entries.size).toBe(2);
  });
});

describe('the step machine', () => {
  it('starts at step 0 and asks for the first agent of the route', () => {
    const state = createRunState({ runId: 'run_1', event: DEMO_EVENT, now: DEMO_NOW });
    const command = nextStep(state);
    expect(command.kind).toBe('run_step');
    if (command.kind !== 'run_step') return;
    expect(command.index).toBe(0);
    expect(command.step.agent).toBe('planner');
    expect(command.inputText).toContain('six days');
  });

  it('walks the route in order and reports done at the end', () => {
    const state = createRunState({ runId: 'run_1', event: DEMO_EVENT, now: DEMO_NOW });
    const first = nextStep(state);
    if (first.kind !== 'run_step') throw new Error('expected a step');

    const afterFirst = applyStep(
      state,
      first,
      { status: 'ok', usedFallback: false, message: null, carry: { itineraryJson: '{}' } },
      DEMO_NOW,
    );
    expect(afterFirst.stepIndex).toBe(1);
    expect(afterFirst.status).toBe('running');

    const second = nextStep(afterFirst);
    if (second.kind !== 'run_step') throw new Error('expected a step');
    expect(second.step.agent).toBe('finance');

    const afterSecond = applyStep(
      afterFirst,
      second,
      { status: 'ok', usedFallback: false, message: null, carry: {} },
      DEMO_NOW,
    );
    expect(afterSecond.status).toBe('succeeded');
    expect(nextStep(afterSecond).kind).toBe('done');
  });

  it('keeps the planner prose when the quote step adds its own text', () => {
    const state = createRunState({ runId: 'run_1', event: DEMO_EVENT, now: DEMO_NOW });
    const first = nextStep(state);
    if (first.kind !== 'run_step') throw new Error('expected a step');
    const afterFirst = applyStep(
      state,
      first,
      { status: 'ok', usedFallback: false, message: null, carry: { text: 'Jour 1 : Kigali.' } },
      DEMO_NOW,
    );
    const second = nextStep(afterFirst);
    if (second.kind !== 'run_step') throw new Error('expected a step');
    const afterSecond = applyStep(
      afterFirst,
      second,
      {
        status: 'ok',
        usedFallback: false,
        message: null,
        carry: { text: 'Total et acompte viennent du devis.' },
      },
      DEMO_NOW,
    );
    expect(afterSecond.carry.text).toBe('Jour 1 : Kigali.\n\nTotal et acompte viennent du devis.');
  });

  it('halts the run when a step cannot continue, and never reaches the next agent', () => {
    const state = createRunState({ runId: 'run_1', event: DEMO_EVENT, now: DEMO_NOW });
    const first = nextStep(state);
    if (first.kind !== 'run_step') throw new Error('expected a step');

    const halted = applyStep(
      state,
      first,
      {
        status: 'failed',
        usedFallback: false,
        message: 'a leg of this itinerary is not offered',
        halt: { reason: 'a leg of this itinerary is not offered' },
      },
      DEMO_NOW,
    );

    expect(halted.status).toBe('failed');
    expect(halted.message).toContain('not offered');
    expect(halted.steps).toHaveLength(1);
    // The pipeline stopped: Finance is never asked to price a route we do not sell.
    expect(nextStep(halted).kind).toBe('done');
  });

  it('parks a monitor run that has no incident rather than inventing one', () => {
    const state = createRunState({
      runId: 'run_1',
      event: {
        eventId: 'evt_1',
        trigger: 'incident.flight_delay',
        tripRef: 'trp_01M3TC5HZ80000000000000001',
        payload: {},
      },
      now: DEMO_NOW,
    });
    const command = nextStep(state);
    expect(command.kind).toBe('wait');
    if (command.kind !== 'wait') return;
    expect(command.reason).toContain('No incident');
  });

  it('survives a JSON round trip (the DO stores it in SQLite)', () => {
    const state = createRunState({ runId: 'run_1', event: DEMO_EVENT, now: DEMO_NOW });
    const restored = parseRunState(serialiseRunState(state));
    expect(restored).not.toBeNull();
    expect(restored?.runId).toBe(state.runId);
    expect(restored?.event.eventId).toBe(state.event.eventId);
    expect(restored?.carry).toEqual(state.carry);
  });

  it('rejects stored JSON that is not a run state', () => {
    expect(parseRunState('{"nope":true}')).toBeNull();
    expect(parseRunState('not json')).toBeNull();
  });
});

describe('the effects of a finished run', () => {
  it('sets the trip status and notifies from the carry', () => {
    const base = createRunState({ runId: 'run_1', event: DEMO_EVENT, now: DEMO_NOW });
    const state: RunState = {
      ...base,
      status: 'succeeded',
      carry: { ...base.carry, text: 'Your trip is ready.' },
    };
    const effects = effectsOf(state);
    expect(effects.some((effect) => effect.kind === 'set_trip_status')).toBe(true);
    expect(effects.some((effect) => effect.kind === 'notify_operator')).toBe(true);
  });

  it('reports the fallback to the operator when one was used', () => {
    const base = createRunState({ runId: 'run_1', event: DEMO_EVENT, now: DEMO_NOW });
    const state: RunState = {
      ...base,
      status: 'succeeded',
      carry: { ...base.carry, text: 'ok', usedFallback: true },
    };
    const effects = effectsOf(state);
    const fallbackNotice = effects.find(
      (effect) =>
        effect.kind === 'notify_operator' && effect.title === 'Deterministic fallback used',
    );
    expect(fallbackNotice).toBeDefined();
  });
});

describe('the full trip.requested pipeline (demo path)', () => {
  it('plans then prices, and ends quoted with a real total — with no LLM at all', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5JYG0000000000000002'),
      clock: createFixedClock(DEMO_NOW),
      events: createRecordingEventBus(),
    };
    const state = createRunState({ runId: 'run_demo', event: DEMO_EVENT, now: DEMO_NOW });

    const outcome = await driveToCompletion(state, context, createFailingLlm('timeout'));

    expect(outcome.state.status).toBe('succeeded');
    expect(outcome.steps).toBe(2);
    expect(outcome.toolCalls).toContain('planner:deterministic_fallback');
    expect(outcome.toolCalls).toContain('finance:deterministic_fallback');

    // Both steps carried their structured results forward.
    expect(outcome.state.carry.itineraryJson).not.toBeNull();
    expect(outcome.state.carry.quoteTotalCents).not.toBeNull();
    expect(outcome.state.steps.map((step) => step.usedFallback)).toEqual([true, true]);
  });

  it('runs the planner through the LLM path with the recorded fixture', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5JYG0000000000000002'),
      clock: createFixedClock(DEMO_NOW),
    };
    const plannerLlm = createScriptedLlm({
      script: loadFixture<RecordedScript>('planner-happy').turns,
    });
    const agents = createAgents(plannerLlm);
    const state = createRunState({
      runId: 'run_llm',
      event: { ...DEMO_EVENT, payload: { text: 'Six days, gorillas and Lake Kivu, 5 December.' } },
      now: DEMO_NOW,
    });

    const first = nextStep(state);
    if (first.kind !== 'run_step') throw new Error('expected a step');
    const step1 = await runStep(state, first, {
      agents,
      context,
      now: () => DEMO_NOW,
    });

    expect(step1.state.steps[0]?.usedFallback).toBe(false);
    expect(step1.state.carry.itineraryJson).not.toBeNull();
    expect(step1.state.steps[0]?.agent).toBe('planner');
  });

  it('is idempotent end to end: replaying the event does not price twice', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5JYG0000000000000002'),
      clock: createFixedClock(DEMO_NOW),
    };
    const ledger = createMemoryLedger();
    const deps = { ledger, newRunId: () => 'run_demo_once', now: () => DEMO_NOW };

    const first = await startRun(DEMO_EVENT, deps);
    await driveToCompletion(first.state, context, createFailingLlm('timeout'));
    const quotesAfterFirst = world.writer.records.filter(
      (entry) => entry.table === 'quotes',
    ).length;

    const replay = await startRun(DEMO_EVENT, deps);
    expect(replay.deduplicated).toBe(true);
    // The deduplicated call returns the existing run and never invokes an agent again.
    expect(world.writer.records.filter((entry) => entry.table === 'quotes')).toHaveLength(
      quotesAfterFirst,
    );
  });
});

describe('the payment.succeeded pipeline', () => {
  it('records the payment then holds resources, staying accepted pending supplier confirmation', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      clock: createFixedClock('2026-11-17T09:00:00.000Z'),
    };
    const state = createRunState({
      runId: 'run_payment',
      event: {
        eventId: 'evt_payment_1',
        trigger: 'payment.succeeded',
        tripRef: 'trp_01M3TC5HZ80000000000000001',
        payload: { paymentRef: 'pay_01M3TC5HZ80000000000000001' },
      },
      now: DEMO_NOW,
    });

    const outcome = await driveToCompletion(state, context, createFailingLlm('timeout'));

    expect(outcome.state.status).toBe('succeeded');
    expect(outcome.state.steps.map((step) => step.agent)).toEqual(['finance', 'booker']);
    expect(outcome.state.carry.bookedCount).not.toBeNull();
    const effects = effectsOf(outcome.state);
    expect(
      effects.some((effect) => effect.kind === 'set_trip_status' && effect.status === 'accepted'),
    ).toBe(true);
  });
});

describe('resolveRunFacts', () => {
  it('reads the trip and picks the open incident of the trip', async () => {
    const world = loadSeedWorld();
    // The Klaus Berger trip carries an unresolved `needs_operator` incident in the seed.
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5KXR0000000000000003'),
      clock: createFixedClock(DEMO_NOW),
    };
    const facts = await resolveRunFacts(
      {
        eventId: 'evt_incident',
        trigger: 'incident.vehicle_breakdown',
        tripRef: 'trp_01M3TC5KXR0000000000000003',
        payload: {},
      },
      context,
    );
    expect(facts['trip_ref']).toBe('trp_01M3TC5KXR0000000000000003');
    expect(facts['pax']).toBe(4);
    expect(facts['incident_ref']).toBe('inc_01M3TC5KXR0000000000000003');
  });

  it('lets the payload name the incident explicitly', async () => {
    const world = loadSeedWorld();
    const facts = await resolveRunFacts(
      {
        eventId: 'evt_incident',
        trigger: 'incident.park_closed',
        tripRef: 'trp_01M3TC5RT00000000000000008',
        payload: { incidentRef: 'inc_01M3TC5JYG0000000000000002' },
      },
      world.context,
    );
    expect(facts['incident_ref']).toBe('inc_01M3TC5JYG0000000000000002');
  });
});

describe('the DO-facing step runner', () => {
  it('reports done and its effects when the run finishes', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5JYG0000000000000002'),
      clock: createFixedClock(DEMO_NOW),
    };
    const runner = createStepRunner();
    expect(runner.route('trip.requested')).toBe('planner');
    expect(runner.route('incident.park_closed')).toBe('trip_monitor');

    let state = createRunState({ runId: 'run_x', event: DEMO_EVENT, now: DEMO_NOW });
    const agents = createAgents(createFailingLlm('timeout'));
    let done = false;
    for (let tick = 0; tick < 5 && !done; tick += 1) {
      const result = await runner.nextStep({
        state,
        context,
        agents,
        now: () => DEMO_NOW,
      });
      state = result.state;
      done = result.done;
    }
    expect(done).toBe(true);
    expect(state.status).toBe('succeeded');
    expect(effectsOf(state).length).toBeGreaterThan(0);
  });
});
