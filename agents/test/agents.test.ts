/**
 * Each agent's loop against a scripted LLM (prompt.md §14: "a good path and at least one
 * malformed-response path").
 *
 * The scripted double runs the *real* tool handlers, so these tests cover the prompt plumbing, the
 * tool set the agent exposes, the structured output the agent extracts, and the fallback decision —
 * everything except the network.
 */
import { describe, expect, it } from 'vitest';
import { createBooker } from '../src/agents/booker';
import { createFinance, type FinanceOutput } from '../src/agents/finance';
import { failingLlmRunner } from '../src/agents/harness';
import { createOperatorAssistant } from '../src/agents/operator-assistant';
import { createPlanner, type PlannerOutput } from '../src/agents/planner';
import { createTravelAssistant } from '../src/agents/travel-assistant';
import { createTripMonitor } from '../src/agents/trip-monitor';
import type { AgentContext } from '../src/ports';
import { createFixedClock, createRecordingEventBus } from './support/memory';
import {
  createFailingLlm,
  createScriptedLlm,
  loadFixture,
  type RecordedScript,
} from './support/mock-llm';
import { DEMO_NOW, loadSeedWorld, tripContext } from './support/seed';

const SARAH_REQUEST =
  'We are two, arriving in Kigali on 5 December, the gorillas are the point. Six days, gorillas and Lake Kivu.';

/** A context on the demo trip, with the demo clock. */
function demoContext(tripRef: string | null = null): {
  world: ReturnType<typeof loadSeedWorld>;
  context: AgentContext;
} {
  const world = loadSeedWorld();
  const base = tripRef === null ? world.context : tripContext(world, tripRef);
  return {
    world,
    context: { ...base, clock: createFixedClock(DEMO_NOW) },
  };
}

describe('planner agent — the good path', () => {
  it('exposes exactly the nine Planner tools', () => {
    const planner = createPlanner({ llm: failingLlmRunner() });
    expect(planner.name).toBe('planner');
    expect(planner.toolNames).toEqual([
      'extract_request',
      'list_itinerary_templates',
      'search_locations',
      'search_activities',
      'search_accommodations',
      'get_trajet',
      'check_permit_availability',
      'revise_itinerary',
      'validate_itinerary',
    ]);
  });

  it('reports the prompt version from prompt.md', () => {
    const planner = createPlanner({ llm: failingLlmRunner() });
    expect(planner.promptVersion).toBe('planner@4');
  });

  it('takes the structured output from validate_itinerary, not from the prose', async () => {
    const script = loadFixture<RecordedScript>('planner-happy');
    const llm = createScriptedLlm({ script: script.turns });
    const planner = createPlanner({ llm });
    const { context } = demoContext();

    const result = await planner.run({ text: SARAH_REQUEST }, context);

    expect(result.usedFallback).toBe(false);
    const output = result.output as PlannerOutput;
    expect(output).not.toBeNull();
    expect(output.blockedBecause).toBeNull();
    expect(output.templateName).toBe('Gorillas + Lake Kivu');
    expect(output.itinerary.days).toHaveLength(6);
    // Organised: the only thing the report can complain about is the $4,000 budget.
    expect(output.validation.violations.map((violation) => violation.code)).toEqual([
      'budget_exceeded',
    ]);
    // The scenario's reference total, computed by shared/pricing.
    expect(output.totalCents).toBe(588_938);
    // The model really did call the tools, in order.
    expect(llm.toolCalls.map((call) => call.tool)).toEqual([
      'extract_request',
      'list_itinerary_templates',
      'validate_itinerary',
    ]);
    expect(llm.toolCalls.every((call) => call.status === 'ok')).toBe(true);
  });

  it('sends the system prompt with its version header stripped', async () => {
    const llm = createScriptedLlm({ script: loadFixture<RecordedScript>('planner-happy').turns });
    const planner = createPlanner({ llm });
    await planner.run({ text: SARAH_REQUEST }, demoContext().context);

    const request = llm.requests[0];
    expect(request?.systemPrompt).toContain('# Planner agent');
    expect(request?.systemPrompt).toContain('You are the **Planner**');
    expect(request?.systemPrompt.startsWith('#')).toBe(true);
    expect(request?.systemPrompt).not.toContain('<!-- prompt:');
    // The non-negotiable rules are in the prompt, not only in the code.
    expect(request?.systemPrompt).toMatch(/never invent a price/i);
    expect(request?.systemPrompt).toMatch(/use only tool data/i);
  });

  it('recovers from a malformed call and an unknown tool, then validates', async () => {
    const llm = createScriptedLlm({
      script: loadFixture<RecordedScript>('planner-malformed-then-recover').turns,
    });
    const planner = createPlanner({ llm });
    const result = await planner.run({ text: SARAH_REQUEST }, demoContext().context);

    const statuses = llm.toolCalls.map((call) => `${call.tool}:${call.status}`);
    expect(statuses[0]).toBe('extract_request:error'); // invalid JSON
    expect(statuses[1]).toBe('search_hotels_elsewhere:error'); // unknown tool
    expect(statuses[2]).toBe('validate_itinerary:error'); // unknown template
    expect(statuses[3]).toBe('validate_itinerary:ok');

    expect(result.usedFallback).toBe(false);
    expect((result.output as PlannerOutput).validation.valid).toBe(true);
  });

  it('does not trust a prose-only answer: it runs the deterministic path instead', async () => {
    const llm = createScriptedLlm({
      script: loadFixture<RecordedScript>('planner-text-only').turns,
    });
    const planner = createPlanner({ llm });
    const result = await planner.run({ text: SARAH_REQUEST }, demoContext().context);

    expect(result.usedFallback).toBe(true);
    expect(result.fallbackTrigger).toBe('invalid_final_output');
    const output = result.output as PlannerOutput;
    // The model invented "$2,000 per person"; the deterministic plan never carries it.
    expect(result.text).not.toContain('2,000');
    expect(output.totalCents).toBe(588_938);
    // The fallback logs itself into the action log (§10.1).
    expect(result.toolCalls.at(-1)?.tool).toBe('deterministic_fallback');
  });

  it('falls back when the LLM times out', async () => {
    const script = loadFixture<RecordedScript>('planner-llm-failure');
    const llm = createScriptedLlm({ script: script.turns });
    const planner = createPlanner({ llm });
    const result = await planner.run({ text: SARAH_REQUEST }, demoContext().context);

    expect(result.usedFallback).toBe(true);
    expect(result.fallbackTrigger).toBe('timeout');
    expect((result.output as PlannerOutput).validation.valid).toBe(true);
    expect(result.text).toContain('Gorillas + Lake Kivu');
  });

  it('falls back when the model loops past the iteration cap', async () => {
    const llm = createScriptedLlm({
      script: loadFixture<RecordedScript>('planner-iteration-cap').turns,
    });
    const planner = createPlanner({ llm });
    const result = await planner.run({ text: SARAH_REQUEST }, demoContext().context);

    expect(result.usedFallback).toBe(true);
    expect((result.output as PlannerOutput).blockedBecause).toBeNull();
  });
});

describe('planner agent — refusals', () => {
  it('says a Kigali → Goma request is not offered, with no price', async () => {
    const llm = createScriptedLlm({
      script: [
        {
          kind: 'tools',
          calls: [{ name: 'get_trajet', arguments: { from: 'Kigali', to: 'Rubavu–Goma border' } }],
        },
        { kind: 'text', content: 'That route is not offered yet. Please contact the operator.' },
      ],
    });
    const planner = createPlanner({ llm });
    const result = await planner.run(
      { text: 'We want to cross into Goma from Kigali by road.' },
      demoContext().context,
    );

    expect(result.usedFallback).toBe(false);
    expect(result.text).toContain('not offered');
    const call = llm.toolCalls[0];
    const output = call?.output as { ok: boolean; output: { offered: boolean } };
    expect(output.ok).toBe(true);
    expect(output.output.offered).toBe(false);
  });

  it('blocks with a reason when no template can be organised', async () => {
    const world = loadSeedWorld();
    // A trip that asks for a month with no permit inventory at all.
    const context: AgentContext = {
      ...world.context,
      clock: createFixedClock('2031-05-01T07:00:00.000Z'),
      templates: [],
    };
    const planner = createPlanner({ llm: failingLlmRunner() });
    const result = await planner.run({ text: SARAH_REQUEST }, context);

    const output = result.output as PlannerOutput;
    expect(output.blockedBecause).toContain('no itinerary template');
  });
});

describe('finance agent', () => {
  it('invoices and records a payment deterministically even when an LLM is available', async () => {
    const world = loadSeedWorld();
    const events = createRecordingEventBus();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      clock: createFixedClock(DEMO_NOW),
      events,
    };
    // A scripted LLM that would happily answer in prose if it were consulted. The invoice step must
    // not consult it: the amount is the stored deposit, and only code may decide it (R7).
    const llm = createScriptedLlm({
      script: [{ kind: 'text', content: 'The deposit is $1,234.56, please pay now.' }],
    });
    const finance = createFinance({ llm });

    const result = await finance.run(
      { text: 'The tourist accepted.', facts: { step_kind: 'invoice_deposit' } },
      context,
    );

    expect(llm.requests).toHaveLength(0); // the model was never called
    expect(result.usedFallback).toBe(false);
    const output = result.output as unknown as { invoiceRef: string | null; depositCents: number };
    // The real deposit of the demo quote, from shared/pricing — not the model's invented figure.
    expect(output.depositCents).toBe(176_681);
    expect(output.invoiceRef).not.toBeNull();
    expect(result.text).not.toContain('1,234.56');
    // The demo trip already has an invoice for that quote, so nothing new is billed (idempotent).
    expect(output.invoiceRef).toBe('inv_01M3TC5HZ80000000000000001');
    expect(world.writer.records.filter((entry) => entry.table === 'invoices')).toHaveLength(0);
  });

  it('records a payment through code, not through the model', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      clock: createFixedClock(DEMO_NOW),
    };
    const llm = createScriptedLlm({ script: [{ kind: 'text', content: 'Paid!' }] });
    const finance = createFinance({ llm });

    const result = await finance.run(
      {
        text: 'The payment succeeded.',
        facts: { step_kind: 'record_payment', invoice_ref: 'inv_01M3TC5JYG0000000000000002' },
      },
      context,
    );

    expect(llm.requests).toHaveLength(0);
    const output = result.output as unknown as { paymentRef: string | null };
    expect(output.paymentRef).not.toBeNull();
    expect(
      world.writer.orders.some(
        (order) => order.tableAlias === 'invoices' && order.patch['status'] === 'paid',
      ),
    ).toBe(true);
  });

  it('computes the quote in code and stores a version (good path)', async () => {
    const { world, context } = demoContext('trp_01M3TC5HZ80000000000000001');
    const llm = createScriptedLlm({
      script: loadFixture<RecordedScript>('finance-happy').turns.map((turn) =>
        turn.kind === 'tools'
          ? {
              ...turn,
              calls: turn.calls.map((call) => ({
                ...call,
                arguments:
                  call.name === 'compute_quote' || call.name === 'create_quote_draft'
                    ? { trip_ref: 'trp_01M3TC5HZ80000000000000001' }
                    : call.arguments,
              })),
            }
          : turn,
      ),
    });
    const finance = createFinance({ llm });

    const result = await finance.run({ text: 'Price the trip.' }, context);

    expect(result.usedFallback).toBe(false);
    expect(llm.toolCalls.map((call) => `${call.tool}:${call.status}`)).toEqual([
      'compute_quote:ok',
      'create_quote_draft:ok',
    ]);
    const output = result.output as FinanceOutput;
    expect(output.totalCents).toBe(588_938);
    expect(output.depositCents).toBe(176_681);
    expect(output.version).toBe(2);
    expect(world.writer.records.some((entry) => entry.table === 'quotes')).toBe(true);
  });

  it('produces the same numbers without an LLM (the fallback)', async () => {
    const { context } = demoContext('trp_01M3TC5HZ80000000000000001');
    const finance = createFinance({ llm: createFailingLlm('network_error') });
    const result = await finance.run({ text: 'Price the trip.' }, context);

    expect(result.usedFallback).toBe(true);
    const output = result.output as FinanceOutput;
    expect(output.totalCents).toBe(588_938);
    expect(output.explanation).toContain('$5,889.38');
    // The deterministic explanation only formats the quote, so no invented number can appear.
    expect(output.explanation).not.toContain('$4,000');
  });

  it('refuses to price a route that is not offered, in the LLM path and the fallback', async () => {
    const world = loadSeedWorld();
    const base = world.replica.tables['trips']?.[0];
    if (base === undefined) throw new Error('fixture missing');
    const tripRef = 'trp_01M3TC5ZZZZ000000000000000';
    world.replica.add('trips', {
      ...base,
      ref: tripRef,
      current_quote_ref: null,
      status: 'draft',
      itinerary_json: JSON.stringify({
        templateRef: null,
        templateName: null,
        startDate: '2026-12-05',
        endDate: '2026-12-05',
        pax: 2,
        days: [
          {
            day: 1,
            date: '2026-12-05',
            steps: [
              {
                kind: 'transfer',
                id: 'stp_01M3TC5ZZZX000000000000000',
                from: 'loc_01M3TC5HZ80000000000000001',
                to: 'loc_01M3TC5TRG000000000000000A',
                vehicleType: '4x4',
                startAt: '2026-12-05T07:00:00.000Z',
                durationMinutes: 180,
                trajetRef: null,
              },
            ],
          },
        ],
      }),
    });

    const context: AgentContext = {
      ...tripContext(world, tripRef),
      clock: createFixedClock(DEMO_NOW),
    };
    const finance = createFinance({ llm: createFailingLlm('timeout') });
    const result = await finance.run({ text: 'Price it.' }, context);

    const output = result.output as FinanceOutput;
    expect(output.blockedBecause).toContain('not offered');
    expect(output.totalCents).toBe(0);
    expect(result.text).toContain('contact the operator');
  });
});

describe('booker agent', () => {
  it('holds rooms and permits and assigns resources without an LLM', async () => {
    const { world, context } = demoContext('trp_01M3TC5JYG0000000000000002');
    const booker = createBooker({ llm: failingLlmRunner() });
    const result = await booker.run({ text: 'Book it.' }, context);

    expect(result.usedFallback).toBe(true);
    const output = result.output as unknown as {
      actions: { kind: string; status: string }[];
      heldCount: number;
      escalations: string[];
    };
    expect(
      output.actions.some((action) => action.kind === 'room' && action.status === 'held'),
    ).toBe(true);
    expect(
      output.actions.some((action) => action.kind === 'permit' && action.status === 'held'),
    ).toBe(true);
    expect(
      output.actions.some((action) => action.kind === 'vehicle' && action.status === 'held'),
    ).toBe(true);
    expect(
      output.actions.some((action) => action.kind === 'driver' && action.status === 'held'),
    ).toBe(true);
    // Step assignments are orders, never direct writes.
    expect(world.writer.orders.some((order) => order.tableAlias === 'trip_steps')).toBe(true);
  });

  it('is idempotent: a second run adds no duplicate hold', async () => {
    const { world, context } = demoContext('trp_01M3TC5JYG0000000000000002');
    const booker = createBooker({ llm: failingLlmRunner() });
    await booker.run({ text: 'Book it.' }, context);

    const before = world.writer.records.filter((entry) => entry.table === 'bookings').length;
    // The writer mirrors into the replica, so the second run sees the first run's rows.
    await booker.run({ text: 'Book it.' }, context);
    const after = world.writer.records.filter((entry) => entry.table === 'bookings').length;
    expect(after).toBe(before);
  });

  it('escalates when no vehicle is free instead of inventing one', async () => {
    const { world, context } = demoContext('trp_01M3TC5JYG0000000000000002');
    // Take the whole fleet out of service.
    for (const vehicle of world.replica.tables['vehicles'] ?? []) {
      vehicle['status'] = 'maintenance';
    }
    const booker = createBooker({ llm: failingLlmRunner() });
    const result = await booker.run({ text: 'Book it.' }, context);
    const output = result.output as unknown as { escalations: string[] };
    expect(output.escalations.join(' ')).toContain('No free vehicle');
  });
});

describe('trip monitor agent', () => {
  it('resolves a flight delay: shifts, reassigns, notifies (incident 1)', async () => {
    const world = loadSeedWorld();
    world.replica.add('incidents', {
      ref: 'inc_01M3TC5ZZZZ000000000000000',
      created_at: '2026-12-05T08:00:00.000Z',
      updated_at: '2026-12-05T08:00:00.000Z',
      source: 'system',
      trip_ref: 'trp_01M3TC5HZ80000000000000001',
      type: 'flight_delay',
      payload_json: JSON.stringify({ hours: 4, flight_number: 'QR 1385' }),
      status: 'open',
      resolution_summary: null,
    });
    // The demo's fixture: after the delay, two other drivers have a short job in the window.
    const walkIn = (ref: string, driver: string, from: string, to: string) =>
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
    walkIn(
      'stp_01M3TC60ZZ0000000000000001',
      'drv_01M3TC5KXR0000000000000003',
      '2026-12-05T13:00:00.000Z',
      '2026-12-05T19:00:00.000Z',
    );
    walkIn(
      'stp_01M3TC60ZZ0000000000000002',
      'drv_01M3TC5HZ80000000000000001',
      '2026-12-05T14:00:00.000Z',
      '2026-12-05T18:00:00.000Z',
    );

    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      clock: createFixedClock('2026-12-05T08:00:00.000Z'),
      facts: { incident_ref: 'inc_01M3TC5ZZZZ000000000000000' },
    };
    const monitor = createTripMonitor({ llm: createFailingLlm('timeout') });
    const result = await monitor.run({ text: 'The flight is 4 hours late.' }, context);

    const output = result.output as unknown as {
      status: string;
      shiftedStepRef: string | null;
      newStartAt: string | null;
      reassignedDriverRef: string | null;
      decisions: { action: string }[];
    };
    expect(output.status).toBe('resolved');
    expect(output.shiftedStepRef).toBe('stp_01M3TC5HZ80000000000000001');
    expect(output.newStartAt).toBe('2026-12-05T15:20:00.000Z');
    expect(output.reassignedDriverRef).toBe('drv_01M3TC5JYG0000000000000002');
    const actions = output.decisions.map((decision) => decision.action);
    expect(actions).toContain('shift_transfer');
    expect(actions).toContain('reassign_driver');
    expect(actions).toContain('notify_hotel');
    expect(actions).toContain('notify_tourist');
    expect(actions).toContain('mark_incident_resolved');
    expect(result.text).toContain('resolved');
  });

  it('says there is no incident rather than inventing one', async () => {
    const { context } = demoContext('trp_01M3TC5JYG0000000000000002');
    const monitor = createTripMonitor({ llm: failingLlmRunner() });
    const result = await monitor.run({ text: 'Something happened.' }, context);
    const output = result.output as { status: string };
    expect(output.status).toBe('no_incident');
  });
});

describe('operator assistant agent', () => {
  it('answers "who is free tomorrow" deterministically', async () => {
    const { context } = demoContext();
    const assistant = createOperatorAssistant({ llm: createFailingLlm('timeout') });
    const result = await assistant.run({ text: 'who is free tomorrow?' }, context);

    const output = result.output as unknown as { command: string; text: string; sent: boolean };
    expect(output.command).toBe('who_is_free');
    // DEMO_NOW is 17 Nov: tomorrow in Kigali is the 18th.
    expect(output.text).toContain('2026-11-18');
    expect(output.sent).toBe(false);
  });

  it('drafts reminders and states that nothing was sent', async () => {
    const { context } = demoContext();
    const assistant = createOperatorAssistant({ llm: createFailingLlm('timeout') });
    const result = await assistant.run({ text: 'remind unpaid invoices' }, context);

    const output = result.output as unknown as { command: string; text: string; sent: boolean };
    expect(output.command).toBe('remind_unpaid');
    expect(output.text).toContain('nothing has been sent');
    expect(output.sent).toBe(false);
  });

  it('produces the weekly report', async () => {
    const { context } = demoContext();
    const assistant = createOperatorAssistant({ llm: createFailingLlm('timeout') });
    const result = await assistant.run({ text: 'weekly report' }, context);
    const output = result.output as unknown as { command: string; text: string };
    expect(output.command).toBe('report');
    expect(output.text).toContain('collected');
  });

  it('answers through the LLM path with the scripted report fixture', async () => {
    const { context } = demoContext();
    const llm = createScriptedLlm({
      script: loadFixture<RecordedScript>('operator-assistant-report').turns,
    });
    const assistant = createOperatorAssistant({ llm });
    const result = await assistant.run({ text: 'weekly report' }, context);

    expect(result.usedFallback).toBe(false);
    expect(llm.toolCalls[0]?.tool).toBe('generate_report');
    expect(llm.toolCalls[0]?.status).toBe('ok');
  });
});

describe('travel assistant agent', () => {
  it('answers "what am I doing today" from the schedule', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      clock: createFixedClock('2026-12-07T05:00:00.000Z'),
    };
    const assistant = createTravelAssistant({ llm: createFailingLlm('timeout') });
    const result = await assistant.run({ text: 'What am I doing today?' }, context);

    const output = result.output as unknown as {
      answer: string;
      language: string;
      usedTools: string[];
    };
    expect(output.answer).toContain('2026-12-07');
    expect(output.language).toBe('en');
    expect(output.usedTools).toContain('get_today_schedule');
  });

  it('answers in French when asked in French', async () => {
    const { context } = demoContext('trp_01M3TC5HZ80000000000000001');
    const assistant = createTravelAssistant({ llm: createFailingLlm('timeout') });
    const result = await assistant.run({ text: 'Qui est mon chauffeur ?' }, context);
    const output = result.output as unknown as { language: string; answer: string };
    expect(output.language).toBe('fr');
    expect(output.answer).toContain('Eric Habimana');
  });

  it('reports the quote total only from the quote', async () => {
    const { context } = demoContext('trp_01M3TC5HZ80000000000000001');
    const assistant = createTravelAssistant({ llm: createFailingLlm('timeout') });
    const result = await assistant.run({ text: 'How much does my trip cost?' }, context);
    expect((result.output as unknown as { answer: string }).answer).toContain('$5,889.38');
  });

  it('uses the LLM path when the model answers (scripted)', async () => {
    const world = loadSeedWorld();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      clock: createFixedClock('2026-12-07T05:00:00.000Z'),
    };
    const llm = createScriptedLlm({
      script: loadFixture<RecordedScript>('travel-assistant-today').turns,
    });
    const assistant = createTravelAssistant({ llm });
    const result = await assistant.run({ text: 'What am I doing today?' }, context);
    expect(result.usedFallback).toBe(false);
    expect(llm.toolCalls[0]?.tool).toBe('get_today_schedule');
  });

  it('refuses to answer without a trip in the conversation', async () => {
    const assistant = createTravelAssistant({ llm: createFailingLlm('timeout') });
    const result = await assistant.run({ text: 'What am I doing today?' }, demoContext().context);
    expect((result.output as unknown as { answer: string }).answer).toContain(
      'cannot find your trip',
    );
  });
});
