/**
 * Shared test helpers.
 *
 * Tests run inside workerd (`@cloudflare/vitest-plugin`), so `env` is the real binding set from
 * `wrangler.jsonc` and the Durable Objects are the real classes. Two things need care:
 *  - Durable Object storage is isolated per test file (vitest-pool-workers gives each test its own
 *    storage), so no test has to clean up after another;
 *  - everything the tests observe goes through the public HTTP surface (`exports.default.fetch`)
 *    or a DO stub, never through private state.
 */
import { env, SELF } from 'cloudflare:test';
import type { Env } from '../src/env';

/** The Worker's fetch, i.e. the public API. */
export async function api(
  path: string,
  init: RequestInit & { json?: unknown; headers?: Record<string, string> } = {},
): Promise<Response> {
  const { json, headers, ...rest } = init;
  const allHeaders: Record<string, string> = { ...(headers ?? {}) };
  let body = rest.body;
  if (json !== undefined) {
    allHeaders['content-type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const requestInit: RequestInit = { ...rest, headers: allHeaders };
  if (body !== undefined) requestInit.body = body;
  return SELF.fetch(`https://safarios.test${path}`, requestInit);
}

/** `api()` + parsed JSON body, for the happy paths. */
export async function apiJson<T>(
  path: string,
  init: RequestInit & { json?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: T }> {
  const response = await api(path, init);
  const body = (await response.json()) as T;
  return { status: response.status, body };
}

/** Typed bindings: `wrangler.jsonc` secrets are supplied by the test config. */
export const testEnv = env as unknown as Env;

/** The sync token every test uses (see `wrangler.jsonc` / `vitest.config.ts`). */
export const TEST_SYNC_TOKEN = 'test-sync-token-0123456789';

/** Headers of a Peg-authenticated call. */
export function syncHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { 'x-sync-token': TEST_SYNC_TOKEN, ...extra };
}

/** A replica stub (one instance for the whole business). */
export function replicaStub(): DurableObjectStub {
  return testEnv.REPLICA.get(testEnv.REPLICA.idFromName('rows'));
}

/** The realtime hub stub. */
export function hubStub(): DurableObjectStub {
  return testEnv.HUB.get(testEnv.HUB.idFromName('hub'));
}

/** An orchestrator stub for one trip (or the `operator` instance). */
export function orchestratorStub(tripRef: string | null): DurableObjectStub {
  return testEnv.ORCHESTRATOR.get(testEnv.ORCHESTRATOR.idFromName(tripRef ?? 'operator'));
}

/**
 * Empties the replica between tests.
 *
 * vitest-pool-workers isolates storage per *test file*, not per test, so a suite that writes
 * through the public API must reset explicitly. This goes straight to the DO's internal reset
 * route: it drops every row, the sync status and the trip tokens, then reloads the local seed.
 */
export async function resetReplica(): Promise<void> {
  const response = await replicaStub().fetch('https://do.internal/reset', { method: 'POST' });
  if (!response.ok) {
    throw new Error(`replica reset failed: ${String(response.status)}`);
  }
}

/**
 * Rows of one table as the replica stores them (the DO's own list route).
 *
 * Some assertions are about a column the public API does not project (`payments.status`, for
 * one), and the honest way to check those is to read the replica — the real Durable Object, not
 * a mock — rather than to weaken the assertion to a row count.
 */
export async function replicaRows(table: string): Promise<Record<string, unknown>[]> {
  const response = await replicaStub().fetch('https://do.internal/list', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ table }),
  });
  if (!response.ok) {
    throw new Error(`replica list failed: ${String(response.status)}`);
  }
  const body = (await response.json()) as { rows: { row: Record<string, unknown> }[] };
  return body.rows.map((entry) => entry.row);
}

/** Row count of one table, from `/health` (the same numbers the Peg shows). */
export async function tableCount(table: string): Promise<number> {
  const health = await apiJson<{ tables: { table: string; rows: number }[] }>('/health');
  const entry = health.body.tables.find((candidate) => candidate.table === table);
  if (entry === undefined) throw new Error(`unknown table: ${table}`);
  return entry.rows;
}

/** Minimal valid bodies, so a test only states the field it is actually testing. */
export const minimalTripRequest = {
  customer: { name: 'Sarah Miller', email: 'sarah@example.com' },
  text: '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000.',
} as const;
