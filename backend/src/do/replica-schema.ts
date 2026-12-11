/**
 * Replica storage schema and row types.
 *
 * The replica is a SQLite-backed read copy of the Workpeg Tables (prompt.md §4, R5). It is the
 * only source for the agent read tools and for the live agent log; `agent_logs` in Workpeg is a
 * write-only, lossy audit trail.
 *
 * Storage (one SQLite database per Durable Object):
 *   rows(alias, ref, json, sync_state, updated_at)  — one row per table row, `json` is the
 *                                                     validated row as stored text
 *   sync_status(alias, last_sync_at, count, last_mode) — freshness per table (GET /sync/status)
 *   trip_tokens(trip_ref, token_hash, created_at)   — hashes only, never the raw trip token
 *   meta(key, value)                                — seed marker and other bookkeeping
 *
 * `sync_state` is `synced` for rows that came from the Peg and `pending` for optimistic writes
 * an agent made, so the Peg's next sync confirms them (prompt.md §4, write path).
 */
import type { SyncState, TableAlias } from '@safarios/shared';

export const REPLICA_SCHEMA = `
CREATE TABLE IF NOT EXISTS rows (
  alias TEXT NOT NULL,
  ref TEXT NOT NULL,
  json TEXT NOT NULL,
  sync_state TEXT NOT NULL DEFAULT 'synced',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (alias, ref)
);
CREATE INDEX IF NOT EXISTS rows_alias_ref ON rows (alias, ref);
CREATE INDEX IF NOT EXISTS rows_alias_state ON rows (alias, sync_state);

CREATE TABLE IF NOT EXISTS sync_status (
  alias TEXT PRIMARY KEY,
  last_sync_at TEXT,
  count INTEGER NOT NULL DEFAULT 0,
  last_mode TEXT
);

CREATE TABLE IF NOT EXISTS trip_tokens (
  trip_ref TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Live agent log index. agent_logs rows live in the rows table like any other row; this side
-- table carries the run -> trip link, because agent_logs has no trip_ref column in the Workpeg
-- contract while GET /api/agent-logs?tripRef= needs to filter on it.
CREATE TABLE IF NOT EXISTS run_trips (
  run_id TEXT PRIMARY KEY,
  trip_ref TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_trips_trip ON run_trips (trip_ref);
`;

/** One replica row as served by the internal API. */
export interface ReplicaRow {
  readonly table: TableAlias;
  readonly ref: string;
  /** The full row, already validated against the table's zod schema. */
  readonly row: Record<string, unknown>;
  readonly syncState: SyncState;
  readonly updatedAt: string;
}

/** Freshness of one table, the shape `GET /sync/status` returns. */
export interface TableSyncStatusRow {
  readonly table: TableAlias;
  readonly lastSyncAt: string | null;
  readonly count: number;
  readonly pendingCount: number;
  readonly lastMode: 'snapshot' | 'delta' | null;
}

/** Filter accepted by `list`: every entry must match exactly on the row's own column. */
export type RowFilter = Readonly<Record<string, string | number | boolean | null>>;

export interface ListOptions {
  readonly filter?: RowFilter;
  readonly limit?: number;
  readonly offset?: number;
  /** `ref` (default) keeps creation order thanks to ULIDs. */
  readonly orderBy?: 'ref' | 'updated_at';
  readonly syncState?: SyncState;
}

export interface SnapshotResult {
  readonly count: number;
  readonly rejected: number;
}

export interface MergeResult {
  readonly merged: number;
  readonly skippedOlder: number;
  readonly rejected: number;
  readonly total: number;
}

/** Internal routes of the replica Durable Object (never exposed publicly). */
export const REPLICA_ROUTES = {
  snapshot: '/snapshot',
  merge: '/merge',
  ack: '/ack',
  delta: '/delta',
  append: '/append',
  reservePayment: '/payments/reserve',
  remove: '/remove',
  get: '/get',
  list: '/list',
  counts: '/counts',
  syncStatus: '/sync-status',
  ensureSeed: '/ensure-seed',
  reset: '/reset',
  storeTripToken: '/trip-token/store',
  verifyTripToken: '/trip-token/verify',
  runTrip: '/run-trip',
  resolveRunTrips: '/run-trips',
} as const;

export const REPLICA_SEEDED_META_KEY = 'local_seed_loaded';
export const REPLICA_SEED_VERSION_META_KEY = 'local_seed_version';
