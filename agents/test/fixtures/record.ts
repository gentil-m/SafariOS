#!/usr/bin/env tsx
/**
 * Records the scripts used by the agent-loop tests, from the real seed.
 *
 * Run manually when the seed changes:  pnpm --filter @safarios/agents exec tsx test/fixtures/record.ts
 *
 * Each script is a sequence of "what the model would have said": the `extract_request` call, the
 * template choice, the `validate_itinerary` call (with the real refs and dates of the seed), then a
 * final answer. The arguments below were produced by *running* the tools once and copying the refs,
 * so a fixture cannot silently point at a template that no longer exists — the loop test executes
 * them for real and would fail.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, type RecordedScript } from '../support/mock-llm';

const SARAH_REQUEST =
  'We are two, arriving in Kigali on 5 December, and the gorillas are the whole point of the trip. Six days, then Lake Kivu to relax before we fly home. Our budget was around $4,000 — tell us what is realistic.';

const GORILLAS_TPL = 'tpl_01M3TC5HZ80000000000000001';
const TEMPLATE_REF_RE = /^tpl_/;

function write(name: string, script: RecordedScript): void {
  writeFileSync(join(FIXTURES_DIR, `${name}.json`), `${JSON.stringify(script, null, 2)}\n`, 'utf8');
  console.log(`recorded ${name}.json`);
}

function main(): void {
  if (!TEMPLATE_REF_RE.test(GORILLAS_TPL)) throw new Error('bad template ref');

  /* Planner: the good path (prompt.md §10 agent 1, R12). */
  write('planner-happy', {
    agent: 'planner',
    turns: [
      {
        kind: 'tools',
        calls: [{ name: 'extract_request', arguments: { text: SARAH_REQUEST } }],
      },
      {
        kind: 'tools',
        calls: [
          {
            name: 'list_itinerary_templates',
            arguments: { text: SARAH_REQUEST, days: 6 },
          },
        ],
      },
      {
        kind: 'tools',
        calls: [
          {
            name: 'validate_itinerary',
            arguments: {
              template_ref: GORILLAS_TPL,
              start_date: '2026-12-05',
              pax: 2,
              budget_cents: 400000,
            },
          },
        ],
      },
      {
        kind: 'text',
        content:
          'Gorillas + Lake Kivu, 5 to 10 December for 2 travellers. Two nights in Musanze for the gorilla trek, then Lake Kivu at Rubavu and Karongi, back to Kigali on day 6. The itinerary validates.',
      },
    ],
  });

  /* Planner: a malformed tool call, then recovery (prompt.md §4 "robust against malformed arguments"). */
  write('planner-malformed-then-recover', {
    agent: 'planner',
    turns: [
      {
        kind: 'tools',
        // Not JSON at all: the loop must report it as a tool error, not crash.
        calls: [{ name: 'extract_request', arguments: '{"text": "six days, gorillas' }],
      },
      {
        kind: 'tools',
        // An invented tool name.
        calls: [{ name: 'search_hotels_elsewhere', arguments: {} }],
      },
      {
        kind: 'tools',
        // Valid schema, unknown template: a business refusal the model can read and correct.
        calls: [
          {
            name: 'validate_itinerary',
            arguments: {
              template_ref: 'tpl_DOES_NOT_EXIST',
              start_date: '2026-12-05',
              pax: 2,
            },
          },
        ],
      },
      {
        kind: 'tools',
        calls: [
          {
            name: 'validate_itinerary',
            arguments: {
              template_ref: GORILLAS_TPL,
              start_date: '2026-12-05',
              pax: 2,
            },
          },
        ],
      },
      { kind: 'text', content: 'Recovered: the Gorillas + Lake Kivu itinerary validates.' },
    ],
  });

  /* Planner: the model answers in prose without ever validating → the agent must not trust it. */
  write('planner-text-only', {
    agent: 'planner',
    turns: [
      {
        kind: 'text',
        content:
          'Sure! Here is a lovely trip: 6 days, gorillas and Lake Kivu, from $2,000 per person.',
      },
    ],
  });

  /* Planner: LLM failure (the fallback path). */
  write('planner-llm-failure', {
    agent: 'planner',
    turns: [
      { kind: 'failure', reason: 'timeout', message: 'The model did not answer within 45000 ms.' },
    ],
  });

  /* Planner: iteration cap — nine tool turns in a row, never a text answer. */
  write('planner-iteration-cap', {
    agent: 'planner',
    turns: Array.from({ length: 10 }, () => ({
      kind: 'tools' as const,
      calls: [{ name: 'search_locations', arguments: {} }],
    })),
  });

  /* Finance: the good path. */
  write('finance-happy', {
    agent: 'finance',
    turns: [
      { kind: 'tools', calls: [{ name: 'compute_quote', arguments: { trip_ref: 'TRIP_REF' } }] },
      {
        kind: 'tools',
        calls: [
          {
            name: 'create_quote_draft',
            arguments: { trip_ref: 'TRIP_REF', status: 'sent', supersede_previous: true },
          },
        ],
      },
      { kind: 'text', content: 'Your trip totals what the quote says; the deposit confirms it.' },
    ],
  });

  /* Finance: route not offered (Kigali → Goma), the R8 refusal. */
  write('finance-route-not-offered', {
    agent: 'finance',
    turns: [
      { kind: 'tools', calls: [{ name: 'compute_quote', arguments: { trip_ref: 'TRIP_REF' } }] },
      {
        kind: 'text',
        content: 'That route is not offered yet; please contact the operator.',
      },
    ],
  });

  /* Travel assistant: the good path. */
  write('travel-assistant-today', {
    agent: 'travel_assistant',
    turns: [
      { kind: 'tools', calls: [{ name: 'get_today_schedule', arguments: {} }] },
      { kind: 'text', content: 'Today you have the gorilla trek at 07:00; your driver is Eric.' },
    ],
  });

  /* Operator assistant: the weekly report. */
  write('operator-assistant-report', {
    agent: 'operator_assistant',
    turns: [
      { kind: 'tools', calls: [{ name: 'generate_report', arguments: { period: 'week' } }] },
      { kind: 'text', content: 'This week: trips are running, and one invoice is still unpaid.' },
    ],
  });

  /* Trip monitor: flight delay. */
  write('trip-monitor-flight-delay', {
    agent: 'trip_monitor',
    turns: [
      { kind: 'tools', calls: [{ name: 'get_trip_schedule', arguments: {} }] },
      { kind: 'text', content: 'The pickup is shifted and the hotel has been told.' },
    ],
  });

  /* Booker: the happy path on a paid trip. */
  write('booker-happy', {
    agent: 'booker',
    turns: [
      {
        kind: 'tools',
        calls: [
          {
            name: 'check_availability',
            arguments: { kind: 'permit', date_from: '2026-12-07', qty: 2 },
          },
        ],
      },
      { kind: 'text', content: 'All holds are in place.' },
    ],
  });
}

main();
