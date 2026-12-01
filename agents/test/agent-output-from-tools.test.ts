import { describe, expect, it } from 'vitest';
import { bookerOutputFromToolCalls, bookingSequenceSatisfied } from '../src/agents/booker';
import {
  gorillaBudgetHonestyNote,
  templateNameWithoutDroppedGorillas,
} from '../src/agents/planner';
import {
  monitorIdleNudge,
  monitorOperationalSuccess,
  monitorOutputFromToolCalls,
  monitorToolPhaseComplete,
} from '../src/agents/trip-monitor';
import { lastFreeResource, rememberFreeResource } from '../src/agents/trip-monitor/run-memory';
import { resolveValidateItineraryInput } from '../src/domain/revision';
import type { ToolCallRecord } from '../src/llm/openrouter';
import {
  compactToolOutputForTranscript,
  serialiseToolOutputForLlm,
} from '../src/llm/tool-transcript';
import { loadSeedWorld } from './support/seed';

function okTool(tool: string, output: Record<string, unknown>): ToolCallRecord {
  return {
    run_id: 'run_test',
    agent: 'test',
    tool,
    input: {},
    output: { ok: true, output },
    status: 'ok',
    duration_ms: 1,
    ts: '2026-01-01T00:00:00.000Z',
  };
}

describe('bookerOutputFromToolCalls', () => {
  it('accepts a complete hold and assign sequence', async () => {
    const world = loadSeedWorld();
    const inventory = {
      nights: [
        { date: '2026-12-05', accommodation_ref: 'acc_a', accommodation_name: 'A', rooms: 1 },
      ],
      permits: [],
      vehicle_type: '4x4' as const,
      accommodation_refs: ['acc_a'],
      vehicle_refs: [],
      driver_refs: [],
      guide_refs: [],
    };
    const calls = [
      okTool('get_booking_plan', inventory),
      okTool('check_availability', { ok: true }),
      okTool('hold_room', {
        accommodationRef: 'acc_a',
        accommodationName: 'Hotel A',
        dateFrom: '2026-12-05',
        dateTo: '2026-12-06',
      }),
      okTool('assign_vehicle', { resourceRef: 'veh_1', label: 'RAB 001' }),
      okTool('assign_driver', { resourceRef: 'drv_1', label: 'Alice' }),
    ];
    expect(await bookingSequenceSatisfied(calls, inventory, world.context)).toBe(true);
    const output = await bookerOutputFromToolCalls(calls, world.context);
    expect(output?.heldCount).toBeGreaterThanOrEqual(3);
  });
});

describe('trip monitor tool phase', () => {
  it('does not treat schedule-only as operational success', () => {
    const calls = [okTool('get_trip_schedule', { steps: [] }), okTool('get_trip_schedule', {})];
    expect(monitorOperationalSuccess(calls)).toBe(false);
    expect(monitorToolPhaseComplete(calls)).toBe(false);
    expect(monitorIdleNudge(calls)).toContain('shift_transfer');
  });
});

describe('planner gorilla honesty', () => {
  it('strips gorillas from the title and explains the trade-off', () => {
    expect(templateNameWithoutDroppedGorillas('Kivu and Gorillas')).toBe('Kivu');
    const note = gorillaBudgetHonestyNote(
      {
        itinerary: {
          templateRef: null,
          templateName: 'Kivu',
          startDate: '2026-12-05',
          endDate: '2026-12-10',
          pax: 2,
          days: [],
        },
        budgetNoteCents: 400_000,
      },
      ['act_01M3TC5HZ80000000000000001'],
    );
    expect(note).toMatch(/gorilla trek was removed/i);
    expect(note).toMatch(/\$3,?000/);
  });
});

describe('monitorOutputFromToolCalls', () => {
  it('treats mark_incident_resolved as success', () => {
    const calls = [
      okTool('shift_transfer', { stepRef: 'stp_1', orderRef: 'ord_1' }),
      okTool('mark_incident_resolved', {
        incidentRef: 'inc_1',
        status: 'resolved',
        resolutionSummary: 'Transfer moved; driver reassigned.',
        orderRef: 'ord_2',
      }),
    ];
    const output = monitorOutputFromToolCalls(calls, 'inc_1');
    expect(output?.status).toBe('resolved');
    expect(output?.decisions.length).toBeGreaterThan(0);
  });
});

describe('trip monitor run memory', () => {
  it('reuses the last find_free driver ref', () => {
    rememberFreeResource('run_x', 'driver', 'drv_free');
    expect(lastFreeResource('run_x', 'driver')).toBe('drv_free');
    expect(lastFreeResource('run_y', 'driver')).toBeNull();
  });
});

describe('resolveValidateItineraryInput', () => {
  it('defaults template_ref from ranked templates', () => {
    const resolved = resolveValidateItineraryInput(
      { start_date: '2026-12-05', pax: 2 },
      null,
      {
        text: 'gorillas and lake kivu 6 days',
        days: 6,
        pax: 2,
        language: 'en',
        budgetCents: 400_000,
        wantsCheaper: false,
        wantsUpgrade: false,
        placeMentions: [],
        interests: ['gorilla', 'kivu'],
        startDate: '2026-12-05',
      },
      loadSeedWorld().templates,
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.input.template_ref).toMatch(/^tpl_/);
  });
});

describe('compactToolOutputForTranscript', () => {
  it('drops full itinerary when validation failed', () => {
    const bulky = {
      ok: true,
      output: {
        valid: false,
        violations: [{ code: 'budget_exceeded', overByCents: 100 }],
        itinerary: { days: [{ day: 1, steps: [] }], pax: 2 },
        plannerHints: { budget_over_by_cents: 100 },
      },
    };
    const compacted = compactToolOutputForTranscript('validate_itinerary', bulky) as {
      output: { itinerary?: unknown; itineraryDayCount?: number };
    };
    expect(compacted.output.itinerary).toBeUndefined();
    expect(compacted.output.itineraryDayCount).toBe(1);
    const serialised = serialiseToolOutputForLlm({
      run_id: 'r',
      agent: 'planner',
      tool: 'validate_itinerary',
      input: {},
      output: compacted,
      status: 'ok',
      duration_ms: 1,
      ts: '2026-01-01T00:00:00.000Z',
    });
    expect(serialised.length).toBeLessThan(800);
  });
});
