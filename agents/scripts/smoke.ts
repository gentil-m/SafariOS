#!/usr/bin/env tsx
/**
 * Live smoke script — prompt.md §14 "Live LLM smoke". **Not part of CI** (no workflow references it,
 * and `pnpm test` does not run it).
 *
 * Runs the demo request against the **real** Amazon Bedrock model (Grok 4.7 by default), with the real
 * `seed-data/data/*.json` in an in-memory replica, and prints the itinerary, the quote total and the
 * tool-call log.
 *
 *   pnpm --filter @safarios/agents smoke
 *
 * Requires Bedrock credentials in the environment (see `backend/.dev.vars.example`).
 * Without them it exits 1 immediately with a clear message; it never hangs, and it has no side
 * effect beyond reading the seed.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatUsd, type TableAlias } from '@safarios/shared';
import type { FinanceOutput } from '../src/agents/finance';
import type { PlannerOutput } from '../src/agents/planner';
import { readBedrockConfig } from '../src/config';
import { parseTemplates } from '../src/domain/templates';
import { BedrockClient } from '../src/llm/bedrock';
import type { ToolCallRecord } from '../src/llm/openrouter';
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
const repoRoot = resolve(here, '../..');
const dataDir = resolve(repoRoot, 'seed-data/data');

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

/** Parses a dotenv file; values are never echoed. */
function parseEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key !== '') out[key] = value;
  }
  return out;
}

function loadSmokeEnv(): Record<string, string> {
  const backendDev = parseEnvFile(resolve(repoRoot, 'backend/.dev.vars'));
  const rootEnv = parseEnvFile(resolve(repoRoot, '.env'));
  const fromProcess: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) fromProcess[key] = value;
  }
  return { ...backendDev, ...rootEnv, ...fromProcess };
}

function readSeed(name: string): unknown {
  return JSON.parse(readFileSync(join(dataDir, `${name}.json`), 'utf8')) as unknown;
}

function logToolCalls(prefix: string, calls: readonly ToolCallRecord[]): void {
  console.error(`\n${prefix} tool journal (${String(calls.length)} call(s)):`);
  for (const call of calls) {
    console.error(`  ${call.status.padEnd(5)} ${call.tool} (${String(call.duration_ms)} ms)`);
  }
}

function persistItineraryOnTrip(
  replica: ReturnType<typeof createMemReplica>,
  tripRef: string,
  plannerOutput: PlannerOutput,
): void {
  const trips = replica.tables['trips'] ?? [];
  const row = trips.find((entry) => entry['ref'] === tripRef);
  if (row === undefined) return;
  row['itinerary_json'] = JSON.stringify(plannerOutput.itinerary);
  row['pax'] = plannerOutput.itinerary.pax;
}

async function main(): Promise<number> {
  const env = loadSmokeEnv();
  const config = readBedrockConfig(env);
  if (config.ok === false) {
    console.error(`smoke: ${config.message}`);
    console.error(
      'smoke: set AWS_BEARER_TOKEN_BEDROCK in backend/.dev.vars (or IAM keys there), plus BEDROCK_MODEL_ID and AWS_REGION.',
    );
    return 1;
  }
  console.log(
    `smoke: region=${config.config.region} model=${config.config.model} fallback=${config.config.fallbackModel ?? 'none'}`,
  );

  const seed: Partial<Record<TableAlias, unknown>> = {};
  for (const table of TABLES) seed[table] = readSeed(table);
  const replica = createMemReplica(seed);
  const templates = parseTemplates(readSeed('templates'));

  const tripRef = 'trp_01M3TC5HZ80000000000000001';
  const context: AgentContext = {
    runId: `run_${String(Date.now()).padStart(20, '0')}`,
    tripRef,
    replica,
    writer: createMemWriter({ mirrorTo: replica }),
    events: createRecordingEventBus(),
    clock: createFixedClock(new Date().toISOString()),
    logger: silentLogger,
    room: 'operator',
    templates,
  };

  const today = context.clock.todayKigali();
  const llm = new BedrockClient({ config: config.config });
  const agents = createAgents(llm);

  const plannerStarted = Date.now();
  const planned = await agents.planner.run(
    {
      text: REQUEST,
      facts: { today, trip_ref: tripRef },
    },
    context,
  );
  if (planned.usedFallback) {
    console.error(
      'smoke: planner used the deterministic fallback — the Bedrock tool loop did not produce a usable result.',
    );
    logToolCalls('planner', planned.toolCalls);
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
  if (plannerOutput !== null && plannerOutput.blockedBecause === null) {
    persistItineraryOnTrip(replica, tripRef, plannerOutput);
    console.log(
      `Itinerary: ${plannerOutput.templateName ?? 'none'} ${plannerOutput.itinerary.startDate} → ${plannerOutput.itinerary.endDate}`,
    );
  } else {
    console.error(
      `smoke: planner produced no usable itinerary (${plannerOutput?.blockedBecause ?? 'null'})`,
    );
    logToolCalls('planner', planned.toolCalls);
    return 1;
  }

  const financeStarted = Date.now();
  const financeStep = await agents.finance.run(
    {
      text: 'Price this itinerary and explain it.',
      facts: { step_kind: 'quote', trip_ref: tripRef },
    },
    context,
  );
  if (financeStep.usedFallback) {
    console.error(
      'smoke: finance used the deterministic fallback — the Bedrock tool loop did not produce a usable quote.',
    );
    logToolCalls('finance', financeStep.toolCalls);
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
    logToolCalls('finance', financeStep.toolCalls);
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
