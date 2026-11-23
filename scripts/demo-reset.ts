#!/usr/bin/env tsx
/**
 * Demo reset — return the backend to the exact state `seed-data/data/*.json` describes.
 *
 * Usage:
 *   pnpm --filter @safarios/scripts demo:reset
 *   pnpm --filter @safarios/scripts demo:reset -- --url http://127.0.0.1:8787
 *   pnpm --filter @safarios/scripts demo:reset -- --check      # verify, write nothing
 *
 * What it does, and why this way:
 *
 *  - **It reseeds through the documented sync API, not through SQL.** `POST /sync/snapshot` is a
 *    full replace of one table and the replica validates every row against the contract's own zod
 *    schema before storing it, so the reset cannot install a row the agents would later refuse.
 *    `ReplicaDO` has an internal `/reset` route, but it is reachable only from inside the Worker
 *    (no HTTP route exists — see the report in the runbook), so snapshot-per-table is the only
 *    honest path from outside.
 *  - **Every one of the 22 tables is replaced**, which is what actually clears a previous run:
 *    a trip, its quotes, invoice, payment, bookings, steps, incidents, orders and log lines are all
 *    rows of seed tables. Replacing them restores the seeded historical trips the dashboard needs
 *    (they are part of the seed) and removes everything a run added.
 *  - **The orchestrator's runs are dropped too** (`POST /api/orchestrator-reset`). They live in
 *    per-trip Durable Objects, not in the replica, so no table snapshot can reach them — and a run
 *    left `running` would fire its next alarm *after* the reset, against the reseeded data. The
 *    reset runs twice (before the tables are replaced, then after) and fails if anything is still
 *    `running`.
 *  - **Seed annotations are stripped.** Six seed files carry `_verify: true` on rows whose price a
 *    human still has to confirm. The contract's row schemas are strict, so a row with an unknown
 *    `_`-prefixed key is rejected — and a snapshot deletes the table *before* inserting, so posting
 *    annotated rows wipes the table and restores nothing. Measured: posting `parks.json` raw
 *    returned `{"count":0,"rejected":3}` and left `parks` empty. The strip below is not cosmetic.
 *  - **All 22 seed files are read and validated before anything is written.** A missing or malformed
 *    file aborts the run with the replica untouched, instead of leaving a half-restored system
 *    thirty seconds before a demo.
 *  - **It is idempotent.** Snapshot is a replace, so running it twice leaves the same state and
 *    reports the same counts.
 *  - **It refuses to guess.** A non-zero `rejected` count, a stored count that differs from what was
 *    sent, or an unreachable backend each exits non-zero with the reason in plain words.
 *
 * What it deliberately does NOT do: anything inside the Peg. Loading the Peg's own copy of the demo
 * data, filling `backend_url` / `sync_token`, confirming `auto_apply_low_risk_orders` and (in
 * `workpeg` mode) minting inbound keys are operator actions in the Peg's own session. This process
 * has no Workpeg server key — the inbound keys it would need are exactly what R3 says it cannot
 * mint — so pretending to do them would be a lie printed to the person about to run the demo. It
 * prints them as a checklist instead.
 *
 * Never prints a secret. The sync token is read from `--token`, `SYNC_TOKEN`, `backend/.dev.vars` or
 * the repo `.env`, and only the *source* of it is ever echoed.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const SEED_DIR = resolve(REPO_ROOT, 'seed-data', 'data');

/** Default port of `wrangler dev` (declared nowhere in `wrangler.jsonc`, so it is the CLI default). */
const DEFAULT_URL = 'http://127.0.0.1:8787';
/** Per-request ceiling. A snapshot of 239 rows is a few hundred KB; 20 s is generous, not lazy. */
const REQUEST_TIMEOUT_MS = 20_000;

const EXIT_OK = 0;
const EXIT_FAILED = 1;
const EXIT_UNREACHABLE = 2;
const EXIT_SEED_PROBLEM = 3;

/* ------------------------------------------------------------------------- */
/* Output                                                                    */
/* ------------------------------------------------------------------------- */

function out(line = ''): void {
  process.stdout.write(`${line}\n`);
}

function fail(code: number, headline: string, ...detail: string[]): never {
  process.stderr.write(`\n[demo-reset] FAILED: ${headline}\n`);
  for (const line of detail) process.stderr.write(`[demo-reset] ${line}\n`);
  process.stderr.write('\n');
  process.exit(code);
}

/* ------------------------------------------------------------------------- */
/* Arguments                                                                 */
/* ------------------------------------------------------------------------- */

interface Options {
  readonly url: string;
  readonly check: boolean;
}

/**
 * `--check` / `--url <value>` / `--help`. Deliberately a switch so an unknown flag is loud: a typo
 * in a command typed thirty seconds before a demo must not silently reset the wrong backend.
 */
function parseArgs(argv: readonly string[]): Options {
  let url = process.env['DEMO_API_URL'] ?? DEFAULT_URL;
  let check = false;
  for (let index = 0; index < argv.length; index += 1) {
    // `pnpm run demo:reset -- --url …` forwards the separator itself; it is not an argument.
    const arg = argv[index];
    if (arg === undefined || arg === '--') continue;
    switch (arg) {
      case '--check':
        check = true;
        break;
      case '--url': {
        const value = argv[index + 1];
        if (value === undefined || value === '') fail(EXIT_FAILED, '--url needs a value.');
        url = value;
        index += 1;
        break;
      }
      case '--help':
      case '-h':
        out('Usage: demo-reset [--url <backend>] [--check]');
        out('');
        out(`  --url    backend to reset (default $DEMO_API_URL or ${DEFAULT_URL})`);
        out('  --check  compare the backend with seed-data, write nothing');
        process.exit(EXIT_OK);
        break;
      default:
        fail(EXIT_FAILED, `unknown argument "${String(arg)}".`, 'Try --help.');
    }
  }
  return { url: url.replace(/\/+$/, ''), check };
}

/* ------------------------------------------------------------------------- */
/* The sync token (read, matched, never echoed)                              */
/* ------------------------------------------------------------------------- */

/**
 * A `.dev.vars` / `.env` file parsed into a map.
 *
 * Both formats are `KEY=value` with optional quotes and `#` comments, which is all this needs.
 * Values stay in memory; nothing here logs one.
 */
function readEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const values: Record<string, string> = {};
  for (const rawLine of readFileSync(path, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    const equals = line.indexOf('=');
    if (equals <= 0) continue;
    const key = line.slice(0, equals).trim();
    let value = line.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key !== '') values[key] = value;
  }
  return values;
}

interface TokenSource {
  readonly token: string | null;
  readonly from: string;
}

/**
 * Where the sync token comes from, in the order the operator would expect.
 *
 * `wrangler dev` reads `backend/.dev.vars`; the repo `.env` holds the model key and the smoke
 * script's settings. Either may carry `SYNC_TOKEN`, and a script that could not find it would have
 * to be handed one by hand on stage — which is how tokens end up in shell history.
 */
function resolveToken(): TokenSource {
  const fromEnv = process.env['SYNC_TOKEN'];
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    return { token: fromEnv.trim(), from: 'the SYNC_TOKEN environment variable' };
  }
  const candidates: readonly (readonly [string, string])[] = [
    [resolve(REPO_ROOT, 'backend', '.dev.vars'), 'backend/.dev.vars'],
    [resolve(REPO_ROOT, '.dev.vars'), '.dev.vars'],
    [resolve(REPO_ROOT, '.env'), '.env'],
  ];
  for (const [path, label] of candidates) {
    const value = readEnvFile(path)['SYNC_TOKEN'];
    if (value !== undefined && value.trim() !== '') {
      return { token: value.trim(), from: label };
    }
  }
  return { token: null, from: 'nowhere' };
}

/* ------------------------------------------------------------------------- */
/* HTTP                                                                      */
/* ------------------------------------------------------------------------- */

interface Reply<T> {
  readonly status: number;
  readonly body: T;
}

class Unreachable extends Error {}

async function call<T>(
  base: string,
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Promise<Reply<T>> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.token !== undefined) headers['x-sync-token'] = init.token;
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Unreachable(error instanceof Error ? error.message : String(error));
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text === '' ? null : (JSON.parse(text) as unknown);
  } catch {
    body = text;
  }
  return { status: response.status, body: body as T };
}

interface HealthTable {
  readonly table: string;
  readonly rows: number;
}
interface Health {
  readonly ok: boolean;
  readonly dataMode: string;
  readonly demoMode: boolean;
  readonly paymentProvider: string;
  readonly version: string;
  readonly tables: readonly HealthTable[];
}

/* ------------------------------------------------------------------------- */
/* Seed                                                                      */
/* ------------------------------------------------------------------------- */

interface SeedTable {
  readonly alias: string;
  /** Rows as they must be sent: annotations removed, because the contract's schemas are strict. */
  readonly rows: readonly Record<string, unknown>[];
  /** How many annotation keys were dropped, so the report can say it happened. */
  readonly strippedKeys: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One parsed seed file, or the reason it cannot be used. */
function parseSeedFile(alias: string): Record<string, unknown>[] {
  const path = resolve(SEED_DIR, `${alias}.json`);
  if (!existsSync(path)) {
    throw new Error(`seed-data/data/${alias}.json is missing (table "${alias}")`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(
      `seed-data/data/${alias}.json is not valid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  // A seed file is a bare array; `seed-data/src/seed-files.ts` also accepts `{rows: [...]}`, so
  // both shapes are honoured here.
  const rawRows = Array.isArray(parsed) ? parsed : isRecord(parsed) ? parsed['rows'] : undefined;
  if (!Array.isArray(rawRows)) {
    throw new Error(`seed-data/data/${alias}.json holds no array of rows`);
  }
  for (const raw of rawRows) {
    if (!isRecord(raw)) throw new Error(`seed-data/data/${alias}.json has a non-object row`);
  }
  return rawRows as Record<string, unknown>[];
}

/**
 * Reads, cleans and shape-checks one seed file.
 *
 * Throws (never exits) so the caller can report *every* bad file at once, before writing anything.
 */
function readSeed(alias: string): SeedTable {
  const rows: Record<string, unknown>[] = [];
  let strippedKeys = 0;
  for (const raw of parseSeedFile(alias)) {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (key.startsWith('_')) {
        strippedKeys += 1;
        continue;
      }
      clean[key] = value;
    }
    rows.push(clean);
  }
  return { alias, rows, strippedKeys };
}

/* ------------------------------------------------------------------------- */
/* The known-good shape of the demo, read from the seed (never hardcoded)    */
/* ------------------------------------------------------------------------- */

interface DemoFacts {
  readonly tripRef: string | null;
  readonly totalCents: number | null;
  readonly depositCents: number | null;
  readonly stepCount: number;
  readonly depositPct: string | null;
  readonly autoApply: string | null;
}

/**
 * The numbers the runbook quotes, derived from the seed so this script never disagrees with it.
 *
 * The reference total is what the *deterministic* path produces. A live model legitimately chooses
 * another configuration (measured: $5,183.74 and $5,278.73 on two DeepSeek runs), so these figures
 * are a sanity check on the seed, not an assertion about a live run.
 */
/** The demo trip's ref, from `demo-scenario.json`; `null` when the side-car is absent or unreadable. */
function demoScenarioTripRef(): string | null {
  const path = resolve(SEED_DIR, 'demo-scenario.json');
  if (!existsSync(path)) return null;
  try {
    const scenario: unknown = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!isRecord(scenario) || !isRecord(scenario['tourist'])) return null;
    const ref = scenario['tourist']['trip_ref'];
    return typeof ref === 'string' ? ref : null;
  } catch {
    // Not a table and not required: the reset and its report work without the scenario file.
    return null;
  }
}

/** One `settings` value from the seed, by key. */
function seedSetting(rows: readonly Record<string, unknown>[], key: string): string | null {
  const value = rows.find((row) => row['key'] === key)?.['value'];
  return typeof value === 'string' ? value : null;
}

function demoFacts(tables: ReadonlyMap<string, SeedTable>): DemoFacts {
  const tripRef = demoScenarioTripRef();
  const quotes = tables.get('quotes')?.rows ?? [];
  const accepted =
    tripRef === null
      ? undefined
      : (quotes.find((row) => row['trip_ref'] === tripRef && row['status'] === 'accepted') ??
        quotes.find((row) => row['trip_ref'] === tripRef));

  const steps = tables.get('trip_steps')?.rows ?? [];
  const settings = tables.get('settings')?.rows ?? [];
  const total = accepted?.['total_usd'];
  const deposit = accepted?.['deposit_usd'];
  return {
    tripRef,
    totalCents: typeof total === 'number' ? total : null,
    depositCents: typeof deposit === 'number' ? deposit : null,
    stepCount: steps.filter((row) => row['trip_ref'] === tripRef).length,
    depositPct: seedSetting(settings, 'deposit_pct'),
    autoApply: seedSetting(settings, 'auto_apply_low_risk_orders'),
  };
}

function usd(cents: number | null): string {
  return cents === null ? 'unknown' : `$${(cents / 100).toFixed(2)}`;
}

/* ------------------------------------------------------------------------- */
/* The Peg checklist                                                         */
/* ------------------------------------------------------------------------- */

/**
 * What a human must still do, in the Peg, by hand.
 *
 * Printed on every run — including `--check` — because the person reading it is about to walk on
 * stage, and because this process genuinely cannot do any of it: it has no Workpeg credential, and
 * the Peg's session belongs to the browser.
 */
function printPegChecklist(tables: ReadonlyMap<string, SeedTable>, dataMode: string): void {
  const autoApply = seedSetting(tables.get('settings')?.rows ?? [], 'auto_apply_low_risk_orders');
  out('');
  out('  ── IN THE PEG, BY HAND (this script cannot do any of it: no Workpeg credential) ──');
  out('');
  out('   1. Admin → Setup → "Create the 22 tables"   (idempotent; skips the ones that exist)');
  out('   2. Admin → Setup → "Load demo data"         (upserts by ref; needs step 1 first)');
  out('   3. Admin → Settings → Backend connection:');
  out('        backend_url = the URL of this backend (e.g. http://127.0.0.1:8787)');
  out('        sync_token  = the Worker secret SYNC_TOKEN (type it; nothing prints it)');
  out(
    '      Without these two the Agent log, Agent orders, Simulator and Inbox pages cannot reach',
  );
  out('      the backend and will say so — the seed ships both values empty.');
  out(
    `   4. Admin → Settings → auto_apply_low_risk_orders = "true"   (the seed says "${String(
      autoApply,
    )}", but the Peg holds its own copy of this row)`,
  );
  if (dataMode === 'workpeg') {
    out('');
    out('   5. WORKPEG DATA MODE ONLY — Admin → Keys: mint one inbound key per table');
    out('      (trips, customers, quotes, bookings, invoices, payments, channel_messages,');
    out('      incidents, agent_orders, agent_logs, trip_steps) and put them in the Worker');
    out('      secret WORKPEG_INBOUND_KEYS. Needs the `inbound` scope granted to the business;');
    out('      a 403 "lacks the inbound scope" means the grant is missing, not the code.');
    out('      Revoke stale keys only AFTER the new ones are in the Worker secret.');
  }
  out('');
  out(`   Data mode reported by the backend: ${dataMode}`);
}

/* ------------------------------------------------------------------------- */
/* Main                                                                      */
/* ------------------------------------------------------------------------- */

/** `/health`, or a plain-words exit. Everything below is pointless if nothing answers. */
async function reachBackend(url: string): Promise<Health> {
  try {
    const reply = await call<Health>(url, '/health');
    if (reply.status !== 200 || !isRecord(reply.body)) {
      fail(
        EXIT_UNREACHABLE,
        `${url}/health answered HTTP ${String(reply.status)}.`,
        'A 500 here usually means a missing secret or a failed Durable Object migration.',
        'Check the `wrangler dev` (or `wrangler deploy`) log.',
      );
    }
    if (reply.body.tables.length === 0) {
      fail(
        EXIT_FAILED,
        'the backend reports no tables at all.',
        'That is a broken build, not a reset problem.',
      );
    }
    return reply.body;
  } catch (error) {
    if (error instanceof Unreachable) {
      fail(
        EXIT_UNREACHABLE,
        `no backend at ${url}.`,
        `Underlying error: ${error.message}`,
        '',
        'Start it first, in another terminal:',
        '  pnpm --filter @safarios/backend dev        # http://127.0.0.1:8787',
        'or point this script at the deployed Worker with --url https://<worker>.workers.dev',
      );
    }
    throw error;
  }
}

/**
 * Reads and cleans **every** seed file before the first write.
 *
 * All-or-nothing on purpose: a reset that fails on table 19 of 22 leaves a system that looks
 * seeded and is not, which is worse than not having started.
 */
function loadSeeds(aliases: readonly string[]): { seeds: Map<string, SeedTable>; rows: number } {
  const seeds = new Map<string, SeedTable>();
  const problems: string[] = [];
  let rows = 0;
  let stripped = 0;
  for (const alias of aliases) {
    try {
      const seed = readSeed(alias);
      seeds.set(alias, seed);
      rows += seed.rows.length;
      stripped += seed.strippedKeys;
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (problems.length > 0) {
    fail(
      EXIT_SEED_PROBLEM,
      `${String(problems.length)} seed file(s) cannot be used — the backend was NOT touched.`,
      ...problems,
    );
  }
  out(
    `[demo-reset] seed ok  ${String(aliases.length)} table(s), ${String(
      rows,
    )} row(s)${stripped === 0 ? '' : `, ${String(stripped)} _-annotation(s) stripped`}`,
  );
  return { seeds, rows };
}

/** `--check`: a count comparison per table, then the checklist. Writes nothing. */
function reportDrift(health: Health, seeds: ReadonlyMap<string, SeedTable>): never {
  out('');
  out('  table                 backend   seed   ');
  out('  ─────────────────────────────────────────');
  let drift = 0;
  for (const table of health.tables) {
    const expected = seeds.get(table.table)?.rows.length ?? 0;
    const mark =
      table.rows === expected ? '' : `  ← ${table.rows > expected ? 'extra' : 'missing'}`;
    if (table.rows !== expected) drift += 1;
    out(
      `  ${table.table.padEnd(20)} ${String(table.rows).padStart(7)} ${String(expected).padStart(6)}${mark}`,
    );
  }
  out('');
  out(
    drift === 0
      ? '  state matches the seed: nothing to do.'
      : `  ${String(drift)} table(s) differ from the seed. Run without --check to restore.`,
  );
  printFacts(demoFacts(seeds));
  printPegChecklist(seeds, health.dataMode);
  process.exit(EXIT_OK);
}

interface OrchestratorReset {
  readonly instances: number;
  readonly runs: number;
  readonly running: number;
}

/**
 * Drops every orchestrator run, and proves nothing is left `running`.
 *
 * The runs live in per-trip Durable Objects, not in the replica, so a table snapshot cannot touch
 * them: `POST /api/orchestrator-reset` is the Worker's own route for it (behind the sync token or
 * `DEMO_MODE`, like every simulator). It returns the counts it observed; a non-zero `running` is
 * a failed reset, not a warning — the next alarm of that run would fire against the reseeded data.
 */
async function resetOrchestrator(
  url: string,
  token: string | null,
  phase: 'before' | 'after',
): Promise<OrchestratorReset> {
  let reply: Reply<OrchestratorReset & { error?: unknown }>;
  try {
    reply = await call(url, '/api/orchestrator-reset', {
      method: 'POST',
      body: {},
      ...(token === null ? {} : { token }),
    });
  } catch (error) {
    if (error instanceof Unreachable) {
      fail(
        EXIT_UNREACHABLE,
        'the backend stopped answering while resetting the orchestrator runs.',
        error.message,
        'The replica may be reseeded while stale runs survive — run the reset again.',
      );
    }
    throw error;
  }

  if (reply.status === 401 || reply.status === 403) {
    fail(
      EXIT_FAILED,
      `the backend refused the sync token on the orchestrator reset (HTTP ${String(reply.status)}).`,
      'Stale agent runs may still fire. Fix SYNC_TOKEN (or DEMO_MODE) and re-run the reset.',
    );
  }
  if (reply.status !== 200) {
    fail(
      EXIT_FAILED,
      `the orchestrator reset answered HTTP ${String(reply.status)}.`,
      JSON.stringify(reply.body).slice(0, 300),
      'Stale agent runs may still fire on the reseeded data.',
    );
  }

  const observed = reply.body;
  out(
    `[demo-reset] runs     ${phase}: ${String(observed.instances)} orchestrator instance(s) reset, ` +
      `${String(observed.runs)} run(s) stored, ${String(observed.running)} still running`,
  );
  if (observed.running > 0) {
    fail(
      EXIT_FAILED,
      `${String(observed.running)} orchestrator run(s) are still running after the reset.`,
      'A stale run would fire its next alarm against the reseeded data.',
      'Stop the backend, clear its Durable Object storage, and re-run the reset.',
    );
  }
  return observed;
}

/** Replaces one table and reports what the replica actually stored. */ async function replaceTable(
  url: string,
  seed: SeedTable,
  token: string,
  tokenFrom: string,
  replaced: number,
  total: number,
): Promise<string | null> {
  let reply: Reply<{ ok?: boolean; count?: number; rejected?: number; error?: unknown }>;
  try {
    reply = await call(url, '/sync/snapshot', {
      method: 'POST',
      body: { table: seed.alias, rows: seed.rows },
      token,
    });
  } catch (error) {
    if (error instanceof Unreachable) {
      fail(
        EXIT_UNREACHABLE,
        `the backend stopped answering while resetting "${seed.alias}".`,
        error.message,
        `${String(replaced)} of ${String(total)} tables were replaced before this point.`,
        'The system is in a MIXED state — fix the backend and run the reset again.',
      );
    }
    throw error;
  }

  if (reply.status === 401 || reply.status === 403) {
    fail(
      EXIT_FAILED,
      `the backend refused the sync token (HTTP ${String(reply.status)}).`,
      `The token read from ${tokenFrom} is not the Worker's SYNC_TOKEN secret.`,
      `${String(replaced)} of ${String(total)} tables were replaced before the refusal.`,
      'Re-run once the token matches; the reset is idempotent, so a partial state recovers.',
    );
  }
  if (reply.status !== 200) {
    const detail = isRecord(reply.body) ? JSON.stringify(reply.body['error'] ?? reply.body) : '';
    const shown = `HTTP ${String(reply.status)} ${detail.slice(0, 200)}`;
    out(`  ${seed.alias.padEnd(20)} ${shown}`);
    return `${seed.alias}: ${shown}`;
  }

  const stored = typeof reply.body.count === 'number' ? reply.body.count : -1;
  const rejected = typeof reply.body.rejected === 'number' ? reply.body.rejected : -1;
  const matches = rejected === 0 && stored === seed.rows.length;
  out(
    `  ${seed.alias.padEnd(20)} sent ${String(seed.rows.length).padStart(4)}  stored ${String(
      stored,
    ).padStart(4)}  rejected ${String(rejected).padStart(2)}  ${matches ? 'ok' : 'MISMATCH'}`,
  );
  return matches
    ? null
    : `${seed.alias}: sent ${String(seed.rows.length)}, stored ${String(stored)}, rejected ${String(
        rejected,
      )}`;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const token = resolveToken();

  out(`[demo-reset] backend  ${options.url}`);
  out(`[demo-reset] seed     ${SEED_DIR}`);

  const health = await reachBackend(options.url);
  out(
    `[demo-reset] mode     data=${health.dataMode} demo=${String(health.demoMode)} pay=${health.paymentProvider}`,
  );

  const aliases = health.tables.map((table) => table.table);
  const { seeds, rows } = loadSeeds(aliases);

  if (options.check) reportDrift(health, seeds);

  if (token.token === null) {
    fail(
      EXIT_FAILED,
      'no sync token found, and every write needs one.',
      'Looked in: $SYNC_TOKEN, backend/.dev.vars, .dev.vars, .env.',
      'Put SYNC_TOKEN in backend/.dev.vars (the value the Worker runs with) or export it.',
      'Nothing was written.',
    );
  }
  out(`[demo-reset] token    from ${token.from} (value not printed)`);
  out('');

  /*
   * The orchestrator keeps its runs in its own Durable Objects, one instance per trip: reseeding
   * the replica leaves them behind, and a run still `running` fires its next alarm **after** the
   * reset, against a trip the reset has just replaced (the A3 defect). So it is reset twice — once
   * before the tables are replaced, while the previous demo's trips are still in the replica and
   * their instances can be named, and once after, so the seed's own instances are clean too.
   */
  await resetOrchestrator(options.url, token.token, 'before');

  const failures: string[] = [];
  for (const [index, alias] of aliases.entries()) {
    const seed = seeds.get(alias);
    if (seed === undefined) continue;
    const problem = await replaceTable(
      options.url,
      seed,
      token.token,
      token.from,
      index,
      aliases.length,
    );
    if (problem !== null) failures.push(problem);
  }

  if (failures.length > 0) {
    fail(
      EXIT_FAILED,
      `${String(failures.length)} table(s) did not restore completely.`,
      ...failures,
      '',
      'A snapshot deletes the table before inserting, so the tables above are now short of rows.',
      'Do not start the demo on this state. Re-run the reset; if the same table fails twice,',
      'the seed row and the contract disagree — that is a bug to fix, not to work around.',
    );
  }

  /* Read back: `count` is what the DO stored on the write, this is what it now serves. */
  const after = await call<Health>(options.url, '/health');
  const drifted = aliases.filter((alias) => {
    const served = after.body.tables.find((table) => table.table === alias)?.rows ?? -1;
    return served !== (seeds.get(alias)?.rows.length ?? 0);
  });

  // The second pass: the seeded trips now exist, so their orchestrator instances are emptied too.
  const orchestrator = await resetOrchestrator(options.url, token.token, 'after');

  out('');
  if (drifted.length > 0) {
    fail(
      EXIT_FAILED,
      'the backend stored the rows but does not serve the expected counts.',
      ...drifted.map((alias) => {
        const served = after.body.tables.find((table) => table.table === alias)?.rows ?? -1;
        return `${alias}: serving ${String(served)}, seed has ${String(
          seeds.get(alias)?.rows.length ?? 0,
        )}`;
      }),
    );
  }

  out(
    `[demo-reset] RESET OK — ${String(aliases.length)} tables, ${String(
      rows,
    )} rows, every count verified against the seed; ${String(
      orchestrator.instances,
    )} orchestrator instance(s) cleared, no run left running.`,
  );
  printFacts(demoFacts(seeds));
  printPegChecklist(seeds, after.body.dataMode);
  out('');
  out('[demo-reset] Next: the 30-minute pre-flight checklist in docs/demo-runbook.md.');
  process.exit(EXIT_OK);
}

/**
 * The numbers a rehearsal must land on when the model is *not* in the loop, and what a live run is
 * allowed to differ in. Printed from the seed so it can never drift from the data.
 */
function printFacts(facts: DemoFacts): void {
  out('');
  out('  ── known-good numbers (from the seed, not from a model) ──');
  out(`   demo trip            ${facts.tripRef ?? 'not found in demo-scenario.json'}`);
  out(`   deterministic total  ${usd(facts.totalCents)}`);
  out(
    `   deposit              ${usd(facts.depositCents)} (deposit_pct = ${facts.depositPct ?? '?'})`,
  );
  out(`   steps                ${String(facts.stepCount)}`);
  out(`   auto-apply (seed)    ${facts.autoApply ?? '?'}`);
  out('');
  out('   A live model may pick another configuration: measured $5,183.74 and $5,278.73 on two');
  out(
    '   DeepSeek runs of the same request. Both came from compute_quote, which is the invariant.',
  );
}

main().catch((error: unknown) => {
  process.stderr.write(
    `\n[demo-reset] crashed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(EXIT_FAILED);
});
