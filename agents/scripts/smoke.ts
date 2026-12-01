#!/usr/bin/env tsx
/**
 * Live smoke script — prompt.md §14 "Live LLM smoke". **Not part of CI** (no workflow references it,
 * and `pnpm test` does not run it).
 *
 * Runs the demo request against the **real** Amazon Bedrock Mistral model, with the real
 * `seed-data/data/*.json` in an in-memory replica, and prints the itinerary, the quote total and the
 * tool-call log.
 *
 *   pnpm --filter @safarios/agents smoke
 *
 * Requires Bedrock credentials in the environment (see `backend/.dev.vars.example`).
 * Without them it exits 1 immediately with a clear message; it never hangs, and it has no side
 * effect beyond reading the seed.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatUsd, type TableAlias } from '@safarios/shared';
import type { FinanceOutput } from '../src/agents/finance';
import type { PlannerOutput } from '../src/agents/planner';
import { readBedrockConfig } from '../src/config';
import { parseTemplates } from '../src/domain/templates';
import { BedrockClient } from '../src/llm/bedrock';
import { createAgents } from '../src/orchestrator/runner';
import type { AgentContext } from '../src/ports';
import {
  createFixedClock,
  createMemReplica,
  createMemWriter,
  createRecordingEventBus,
  silentLogger,
} from '../test/support/memory';

const here = dirname(fileURLToPath(import.meta.url));
const dataDir = resolve(here, '../../seed-data/data');

const REQUEST =
  '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000. We arrive in Kigali on 5 December on QR 1385 at 11:20.';

const TABLES: readonly TableAlias[] = [
  'locations',
  'trajets',
  'parks',
  'permit_types',
  'permit_inventory',
  'activities',
  'accommodations',
  'vehicles',
  'drivers',
  'guides',
  'trips',
  'trip_steps',
  'quotes',
  'bookings',
  'invoices',
  'payments',
  'incidents',
  'settings',
];

function readSeed(name: string): unknown {
  return JSON.parse(readFileSync(join(dataDir, `${name}.json`), 'utf8')) as unknown;
}

async function main(): Promise<number> {
  // 1. Configuration first: without a key there is nothing to smoke-test, and waiting for an HTTP
  //    timeout to discover that would be a bad way to fail.
  const config = readBedrockConfig(process.env);
  if (config.ok === false) {
    console.error(`smoke: ${config.message}`);
    console.error(
      'smoke: set AWS_BEARER_TOKEN_BEDROCK (or AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY), BEDROCK_MODEL_ID, AWS_REGION — see backend/.dev.vars.example.',
    );
    return 1;
  }
  console.log(
    `smoke: region=${config.config.region} model=${config.config.model} fallback=${config.config.fallbackModel ?? 'none'}`,
  );

  // 2. The real seed, in memory: no Worker, no network beyond Bedrock.
  const seed: Partial<Record<TableAlias, unknown>> = {};
  for (const table of TABLES) seed[table] = readSeed(table);
  const replica = createMemReplica(seed);
  const templates = parseTemplates(readSeed('templates'));

  const context: AgentContext = {
    runId: `run_${String(Date.now()).padStart(20, '0')}`,
    tripRef: 'trp_01M3TC5HZ80000000000000001',
    replica,
    writer: createMemWriter({ mirrorTo: replica }),
    events: createRecordingEventBus(),
    clock: createFixedClock(new Date().toISOString()),
    logger: silentLogger,
    room: 'operator',
    templates,
  };

  const llm = new BedrockClient({ config: config.config });
  const agents = createAgents(llm);

  // 3. Planner.
  const plannerStarted = Date.now();
  const planned = await agents.planner.run({ text: REQUEST }, context);
  if (planned.usedFallback) {
    console.error(
      'smoke: planner used the deterministic fallback — the Bedrock tool loop did not produce a usable result.',
    );
    return 1;
  }
  console.log(
    `\n--- Planner (${String(Date.now() - plannerStarted)} ms, fallback=${String(planned.usedFallback)}, prompt=${planned.promptVersion}) ---`,
  );
  for (const call of planned.toolCalls) {
    console.log(`  ${call.status.padEnd(5)} ${call.tool} (${String(call.duration_ms)} ms)`);
  }
  const plannerOutput = planned.output as PlannerOutput | null;
  console.log(`\n${planned.text}\n`);
  if (plannerOutput !== null) {
    console.log(
      `Itinerary: ${plannerOutput.templateName ?? 'none'} ${plannerOutput.itinerary.startDate} → ${plannerOutput.itinerary.endDate}`,
    );
  }

  // 4. Finance.
  const financeStarted = Date.now();
  const financeStep = await agents.finance.run(
    {
      text: 'Price this itinerary and explain it.',
      facts: { step_kind: 'quote' },
    },
    context,
  );
  if (financeStep.usedFallback) {
    console.error(
      'smoke: finance used the deterministic fallback — the Bedrock tool loop did not produce a usable quote.',
    );
    return 1;
  }
  console.log(
    `\n--- Finance (${String(Date.now() - financeStarted)} ms, fallback=${String(financeStep.usedFallback)}, prompt=${financeStep.promptVersion}) ---`,
  );
  for (const call of financeStep.toolCalls) {
    console.log(`  ${call.status.padEnd(5)} ${call.tool} (${String(call.duration_ms)} ms)`);
  }
  console.log(`\n${financeStep.text}\n`);

  const financeOutput = financeStep.output as FinanceOutput | null;
  if (financeOutput === null || financeOutput.blockedBecause !== null) {
    console.error(
      `smoke: no quote — ${financeOutput?.blockedBecause ?? 'the model produced nothing usable'}`,
    );
    return 1;
  }
  console.log(`Quote total: ${formatUsd(financeOutput.totalCents)}`);
  console.log(`Deposit:     ${formatUsd(financeOutput.depositCents)}`);
  console.log(`Quote ref:   ${financeOutput.quoteRef ?? '(not stored)'}`);
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(`smoke: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
