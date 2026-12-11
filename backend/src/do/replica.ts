/**
 * ReplicaDO — the SQLite read copy of the Workpeg Tables (prompt.md §4, R5).
 *
 * One instance for the whole business (`idFromName('rows')`). It owns:
 *  - `rows`: one entry per table row, validated against `@safarios/shared`'s table schema, so a
 *    stale or malformed Peg can never corrupt what the agents read;
 *  - `sync_status`: per-table freshness, exposed by `GET /sync/status` and `GET /health`;
 *  - `trip_tokens`: SHA-256 hashes of the trip access tokens (the raw token is never stored);
 *  - the optimistic write path: rows an agent or the backend just created are stored with
 *    `sync_state = "pending"`, so agents see their own writes immediately and the next sync from
 *    the Peg flips them to `synced`.
 *
 * In `DATA_MODE=local-seed` the replica seeds itself from `seed-data/data/*.json` the first time
 * it is used (idempotent, guarded by a `meta` marker), which is what lets the whole backend run
 * before the Peg is approved (prompt.md §4, "Fallback data mode").
 */

import type { Env } from '../env';
import { readConfig } from '../env';
import { SEED_TABLES, SEED_VERSION } from '../generated/seed-tables';
import { constantTimeEqualsVariable, sha256Hex } from '../lib/crypto';
import {
  newRefForTable,
  nowIsoSafe,
  type SyncState,
  TABLE_ALIASES,
  TABLES,
  type TableAlias,
  tableAliasSchema,
} from './replica-contract';
import {
  type ListOptions,
  type MergeResult,
  REPLICA_ROUTES,
  REPLICA_SCHEMA,
  REPLICA_SEED_VERSION_META_KEY,
  REPLICA_SEEDED_META_KEY,
  type ReplicaRow,
  type RowFilter,
  type SnapshotResult,
  type TableSyncStatusRow,
} from './replica-schema';
import { applySchema } from './schema';

/** Values SQLite may return; mirrors the runtime's `SqlStorageValue`. */
type SqlValue = string | number | null | ArrayBuffer;

interface RowRecord extends Record<string, SqlValue> {
  readonly alias: string;
  readonly ref: string;
  readonly json: string;
  readonly sync_state: string;
  readonly updated_at: string;
}

interface StatusRecord extends Record<string, SqlValue> {
  readonly alias: string;
  readonly last_sync_at: string | null;
  readonly count: number;
  readonly last_mode: string | null;
}

interface CountRecord extends Record<string, SqlValue> {
  readonly n: number;
}

interface TokenRecord extends Record<string, SqlValue> {
  readonly token_hash: string;
}

interface MetaRecord extends Record<string, SqlValue> {
  readonly value: string;
}

interface RunTripRecord extends Record<string, SqlValue> {
  readonly trip_ref: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Fills the common columns a hand-written seed row may omit, then validates against the table
 * schema. Returns `null` when the row cannot be a valid row of that table.
 */
function normaliseRow(
  alias: TableAlias,
  raw: unknown,
  timestamp: string,
): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const ref =
    typeof raw['ref'] === 'string' && raw['ref'] !== '' ? raw['ref'] : newRefForTable(alias);
  const cleaned: Record<string, unknown> = { ...raw };
  // Workpeg UI forms store unset optional fields as `""`; coerce them to `null` for non-required
  // columns so optional dates, datetimes, refs and emails from the Peg validate cleanly.
  for (const col of TABLES[alias].columns) {
    if (!col.required && cleaned[col.name] === '') {
      cleaned[col.name] = null;
    }
  }
  const candidate: Record<string, unknown> = {
    created_at: timestamp,
    updated_at: timestamp,
    source: 'seed',
    ...cleaned,
    ref,
  };
  const parsed = TABLES[alias].rowSchema.safeParse(candidate);
  return parsed.success ? (parsed.data as Record<string, unknown>) : null;
}

export class ReplicaDO implements DurableObject {
  private readonly sql: SqlStorage;
  private readonly env: Env;
  private seeded = false;

  constructor(ctx: DurableObjectState, env: Env) {
    this.env = env;
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      applySchema(this.sql, REPLICA_SCHEMA);
      await this.ensureSeeded();
    });
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Replica operation failed.';
      return Response.json({ error: message }, { status: 500 });
    }
  }

  private async route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    switch (pathname) {
      case REPLICA_ROUTES.snapshot:
        return Response.json(await this.snapshot(await request.json()));
      case REPLICA_ROUTES.merge:
        return Response.json(await this.merge(await request.json()));
      case REPLICA_ROUTES.ack:
        return Response.json(this.ack(await request.json()));
      case REPLICA_ROUTES.delta:
        return Response.json(await this.delta(await request.json()));
      case REPLICA_ROUTES.append:
        return Response.json(await this.append(await request.json()));
      case REPLICA_ROUTES.reservePayment:
        return Response.json(this.reservePayment(await request.json()));
      case REPLICA_ROUTES.remove:
        return Response.json(await this.remove(await request.json()));
      case REPLICA_ROUTES.get:
        return Response.json(await this.getRowRequest(await request.json()));
      case REPLICA_ROUTES.list:
        return Response.json(await this.listRequest(await request.json()));
      case REPLICA_ROUTES.counts:
        return Response.json({ counts: this.counts() });
      case REPLICA_ROUTES.syncStatus:
        return Response.json({ tables: this.syncStatus(), now: nowIsoSafe() });
      case REPLICA_ROUTES.ensureSeed:
        // `ensureSeeded`, NOT `forceSeed`: this route is called on nearly every read to guarantee
        // the local demo data is present, so it must be a no-op once seeded. `forceSeed` deletes
        // every row of every alias before reloading, which would wipe the trip a request had just
        // created (the read that follows a write destroyed its own data).
        await this.ensureSeeded();
        return Response.json({ ok: true });
      case REPLICA_ROUTES.reset:
        this.reset();
        return Response.json({ ok: true });
      case REPLICA_ROUTES.storeTripToken:
        return Response.json(await this.storeTripTokenRequest(await request.json()));
      case REPLICA_ROUTES.verifyTripToken:
        return Response.json(await this.verifyTripTokenRequest(await request.json()));
      case REPLICA_ROUTES.runTrip:
        return Response.json(await this.recordRunTrip(await request.json()));
      case REPLICA_ROUTES.resolveRunTrips:
        return Response.json(await this.resolveRunTripsRequest(await request.json()));
      default:
        return Response.json({ error: 'Unknown replica route.' }, { status: 404 });
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Sync: snapshot, delta, optimistic writes                                */
  /* ----------------------------------------------------------------------- */

  /** Full replace of one table. Rows that fail validation are counted, never stored. */
  async snapshot(payload: unknown): Promise<SnapshotResult> {
    if (!isRecord(payload)) throw new TypeError('snapshot expects a body object.');
    const alias = tableAliasSchema.parse(payload['table']);
    const rowsPayload = payload['rows'];
    if (!Array.isArray(rowsPayload)) throw new TypeError('snapshot expects rows to be an array.');

    const timestamp = nowIsoSafe();
    const accepted: { ref: string; json: string }[] = [];
    let rejected = 0;
    for (const raw of rowsPayload) {
      const row = normaliseRow(alias, raw, timestamp);
      if (row === null) {
        rejected += 1;
        continue;
      }
      accepted.push({ ref: String(row['ref']), json: JSON.stringify(row) });
    }

    this.sql.exec('DELETE FROM rows WHERE alias = ?', alias);
    for (const entry of accepted) {
      this.sql.exec(
        'INSERT INTO rows (alias, ref, json, sync_state, updated_at) VALUES (?, ?, ?, ?, ?)',
        alias,
        entry.ref,
        entry.json,
        'synced',
        timestamp,
      );
    }
    this.markSync(alias, 'snapshot', accepted.length);
    return { count: accepted.length, rejected };
  }

  /**
   * Non-destructive merge of rows from Workpeg into the replica.
   *
   * Unlike `snapshot`, this NEVER deletes rows that exist only in the backend (e.g. trips or
   * tourists created in SafariOS and not yet pulled into Workpeg). When a row already exists on
   * both sides, the row with the newer `updated_at` timestamp wins; if Workpeg's version is at
   * least as new, the replica marks it `synced`.
   */
  async merge(payload: unknown): Promise<MergeResult> {
    if (!isRecord(payload)) throw new TypeError('merge expects a body object.');
    const alias = tableAliasSchema.parse(payload['table']);
    const rowsPayload = payload['rows'];
    if (!Array.isArray(rowsPayload)) throw new TypeError('merge expects rows to be an array.');

    const timestamp = nowIsoSafe();
    const existingRows = new Map<string, { updatedAt: string; syncState: string }>();
    for (const record of this.sql
      .exec<RowRecord>(
        'SELECT alias, ref, json, sync_state, updated_at FROM rows WHERE alias = ?',
        alias,
      )
      .toArray()) {
      let rowUpdatedAt = record.updated_at;
      try {
        const parsed: unknown = JSON.parse(record.json);
        if (isRecord(parsed) && typeof parsed['updated_at'] === 'string') {
          rowUpdatedAt = parsed['updated_at'];
        }
      } catch {
        // Fallback to SQL updated_at.
      }
      existingRows.set(record.ref, { updatedAt: rowUpdatedAt, syncState: record.sync_state });
    }

    let merged = 0;
    let skippedOlder = 0;
    let rejected = 0;

    for (const raw of rowsPayload) {
      const row = normaliseRow(alias, raw, timestamp);
      if (row === null) {
        rejected += 1;
        continue;
      }
      const ref = String(row['ref']);
      const incomingUpdatedAt =
        typeof row['updated_at'] === 'string' ? row['updated_at'] : timestamp;
      const existing = existingRows.get(ref);
      if (existing !== undefined && existing.updatedAt > incomingUpdatedAt) {
        skippedOlder += 1;
        continue;
      }
      this.upsert(alias, ref, row, 'synced', incomingUpdatedAt);
      existingRows.set(ref, { updatedAt: incomingUpdatedAt, syncState: 'synced' });
      merged += 1;
    }

    const total = this.countOf(alias);
    this.markSync(alias, 'delta', total);
    return { merged, skippedOlder, rejected, total };
  }

  /** Marks rows pulled by Workpeg as `synced` so `pendingRows` accurately reflects unpulled work. */
  ack(payload: unknown): { ok: true; acked: number } {
    if (!isRecord(payload) || !isRecord(payload['tables'])) {
      throw new TypeError('ack expects a tables object.');
    }
    let acked = 0;
    for (const [rawAlias, refs] of Object.entries(payload['tables'])) {
      const parsedAlias = tableAliasSchema.safeParse(rawAlias);
      if (!parsedAlias.success || !Array.isArray(refs) || refs.length === 0) continue;
      let tableAcked = 0;
      for (const rawRef of refs) {
        if (typeof rawRef !== 'string' || rawRef === '') continue;
        const before = this.sql
          .exec<CountRecord>(
            "SELECT COUNT(*) AS n FROM rows WHERE alias = ? AND ref = ? AND sync_state = 'pending'",
            parsedAlias.data,
            rawRef,
          )
          .toArray()[0]?.n ?? 0;
        if (before > 0) {
          this.sql.exec(
            "UPDATE rows SET sync_state = 'synced' WHERE alias = ? AND ref = ? AND sync_state = 'pending'",
            parsedAlias.data,
            rawRef,
          );
          tableAcked += before;
          acked += before;
        }
      }
      if (tableAcked > 0) {
        this.markSync(parsedAlias.data, 'delta', this.countOf(parsedAlias.data));
      }
    }
    return { ok: true, acked };
  }

  /** Upsert or delete a single row. */
  async delta(payload: unknown): Promise<{ ok: true }> {
    if (!isRecord(payload)) throw new TypeError('delta expects a body object.');
    const alias = tableAliasSchema.parse(payload['table']);
    const op = payload['op'];
    if (op !== 'upsert' && op !== 'delete') throw new TypeError('delta expects op upsert|delete.');
    const timestamp = nowIsoSafe();

    if (op === 'delete') {
      const ref = this.refOf(payload['row']);
      if (ref !== null) this.sql.exec('DELETE FROM rows WHERE alias = ? AND ref = ?', alias, ref);
    } else {
      const row = normaliseRow(alias, payload['row'], timestamp);
      if (row === null) throw new TypeError(`delta: row is not a valid ${alias} row.`);
      this.upsert(alias, String(row['ref']), row, 'synced', timestamp);
    }
    this.markSync(alias, 'delta', this.countOf(alias));
    return { ok: true };
  }

  /**
   * Optimistic write: the backend just added a row (an agent-created record or order). It is
   * stored `pending` so agents read their own write immediately (prompt.md §4).
   */
  async append(payload: unknown): Promise<{ ok: true; row: Record<string, unknown> }> {
    if (!isRecord(payload)) throw new TypeError('append expects a body object.');
    const alias = tableAliasSchema.parse(payload['table']);
    const timestamp = nowIsoSafe();
    const row = normaliseRow(alias, payload['row'], timestamp);
    if (row === null) throw new TypeError(`append: row is not a valid ${alias} row.`);
    const syncState = payload['syncState'] === 'synced' ? 'synced' : 'pending';
    this.upsert(alias, String(row['ref']), row, syncState, timestamp);
    this.markSync(alias, 'delta', this.countOf(alias));
    return { ok: true, row };
  }

  /**
   * Atomically reserves the single pending payment attempt for an invoice.
   *
   * SasPay checkout-session creation has no provider idempotency header. Reserving inside this
   * Durable Object before the network call prevents concurrent Worker requests from creating
   * parallel hosted sessions for the same invoice.
   */
  reservePayment(payload: unknown): {
    created: boolean;
    row: Record<string, unknown>;
  } {
    if (!isRecord(payload)) throw new TypeError('reservePayment expects a body object.');
    const timestamp = nowIsoSafe();
    const row = normaliseRow('payments', payload['row'], timestamp);
    if (row === null) throw new TypeError('reservePayment: row is not a valid payments row.');
    const invoiceRef = row['invoice_ref'];
    if (typeof invoiceRef !== 'string') {
      throw new TypeError('reservePayment expects a payment invoice_ref.');
    }

    const records = this.sql
      .exec<{ json: string }>('SELECT json FROM rows WHERE alias = ?', 'payments')
      .toArray();
    for (const record of records) {
      let existing: unknown;
      try {
        existing = JSON.parse(record.json) as unknown;
      } catch {
        continue;
      }
      if (
        isRecord(existing) &&
        existing['invoice_ref'] === invoiceRef &&
        existing['status'] === 'pending'
      ) {
        return { created: false, row: existing };
      }
    }

    this.upsert('payments', String(row['ref']), row, 'pending', timestamp);
    this.markSync('payments', 'delta', this.countOf('payments'));
    return { created: true, row };
  }

  /** Removes a row (used when an order deletes one, or by the demo reset). */
  async remove(payload: unknown): Promise<{ ok: true }> {
    if (!isRecord(payload)) throw new TypeError('remove expects a body object.');
    const alias = tableAliasSchema.parse(payload['table']);
    const ref = this.refOf(payload);
    if (ref !== null) {
      this.sql.exec('DELETE FROM rows WHERE alias = ? AND ref = ?', alias, ref);
      this.markSync(alias, 'delta', this.countOf(alias));
    }
    return { ok: true };
  }

  /* ----------------------------------------------------------------------- */
  /* Reads (the agent read-tool surface)                                     */
  /* ----------------------------------------------------------------------- */

  getRow(alias: TableAlias, ref: string): Record<string, unknown> | null {
    const cursor = this.sql.exec<RowRecord>(
      'SELECT alias, ref, json, sync_state, updated_at FROM rows WHERE alias = ? AND ref = ?',
      alias,
      ref,
    );
    const record = cursor.toArray()[0];
    if (record === undefined) return null;
    const parsed: unknown = JSON.parse(record.json);
    return isRecord(parsed) ? parsed : null;
  }

  listRows(alias: TableAlias, options: ListOptions = {}): ReplicaRow[] {
    const order = options.orderBy === 'updated_at' ? 'updated_at' : 'ref';
    const cursor = this.sql.exec<RowRecord>(
      `SELECT alias, ref, json, sync_state, updated_at FROM rows WHERE alias = ? ORDER BY ${order}`,
      alias,
    );
    const rows: ReplicaRow[] = [];
    for (const record of cursor.toArray()) {
      const parsed: unknown = JSON.parse(record.json);
      if (!isRecord(parsed)) continue;
      if (options.syncState !== undefined && record.sync_state !== options.syncState) continue;
      if (options.filter !== undefined && !matchesFilter(parsed, options.filter)) continue;
      rows.push({
        table: alias,
        ref: record.ref,
        row: parsed,
        syncState: toSyncState(record.sync_state),
        updatedAt: record.updated_at,
      });
    }
    const offset = options.offset ?? 0;
    const limit = options.limit ?? rows.length;
    return rows.slice(offset, offset + limit);
  }

  /** Count of every table, for `/health` and `/sync/status`. */
  counts(): Record<string, number> {
    const result: Record<string, number> = {};
    for (const alias of TABLE_ALIASES) result[alias] = this.countOf(alias);
    return result;
  }

  syncStatus(): TableSyncStatusRow[] {
    const stored = new Map<string, StatusRecord>();
    for (const record of this.sql
      .exec<StatusRecord>('SELECT alias, last_sync_at, count, last_mode FROM sync_status')
      .toArray()) {
      stored.set(record.alias, record);
    }
    return TABLE_ALIASES.map((alias) => {
      const record = stored.get(alias);
      return {
        table: alias,
        lastSyncAt: record?.last_sync_at ?? null,
        count: this.countOf(alias),
        pendingCount: this.pendingCountOf(alias),
        lastMode:
          record?.last_mode === 'snapshot' || record?.last_mode === 'delta'
            ? record.last_mode
            : null,
      };
    });
  }

  /* ----------------------------------------------------------------------- */
  /* Trip tokens                                                             */
  /* ----------------------------------------------------------------------- */

  /** Stores the SHA-256 of a trip token. The raw token never reaches storage. */
  async storeTripToken(tripRef: string, token: string): Promise<void> {
    const hash = await sha256Hex(token);
    this.sql.exec(
      'INSERT INTO trip_tokens (trip_ref, token_hash, created_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(trip_ref) DO UPDATE SET token_hash = excluded.token_hash',
      tripRef,
      hash,
      nowIsoSafe(),
    );
  }

  /** Constant-time check of a presented token against the stored hash. */
  async verifyTripToken(tripRef: string, token: string): Promise<boolean> {
    const cursor = this.sql.exec<TokenRecord>(
      'SELECT token_hash FROM trip_tokens WHERE trip_ref = ?',
      tripRef,
    );
    const record = cursor.toArray()[0];
    if (record === undefined) return false;
    const presented = await sha256Hex(token);
    return constantTimeEqualsVariable(presented, record.token_hash);
  }

  /* ----------------------------------------------------------------------- */
  /* Run → trip index                                                        */
  /* ----------------------------------------------------------------------- */

  /** Records which trip a run belongs to, so `GET /api/agent-logs?tripRef=` can filter. */
  async recordRunTrip(payload: unknown): Promise<{ ok: true }> {
    if (!isRecord(payload)) throw new TypeError('run-trip expects a body object.');
    const runId = payload['runId'];
    const tripRef = payload['tripRef'];
    if (typeof runId !== 'string' || typeof tripRef !== 'string') {
      throw new TypeError('run-trip expects runId and tripRef strings.');
    }
    this.sql.exec(
      'INSERT INTO run_trips (run_id, trip_ref, created_at) VALUES (?, ?, ?) ' +
        'ON CONFLICT(run_id) DO UPDATE SET trip_ref = excluded.trip_ref',
      runId,
      tripRef,
      nowIsoSafe(),
    );
    return { ok: true };
  }

  /** `run_id → trip_ref` for a batch of runs; used to filter the agent log by trip. */
  runTrips(runIds: readonly string[]): Record<string, string> {
    const result: Record<string, string> = {};
    for (const runId of runIds) {
      const record = this.sql
        .exec<RunTripRecord>('SELECT trip_ref FROM run_trips WHERE run_id = ?', runId)
        .toArray()[0];
      const tripRef = record?.trip_ref;
      if (tripRef !== null && tripRef !== undefined) result[runId] = tripRef;
    }
    return result;
  }

  private async resolveRunTripsRequest(
    payload: unknown,
  ): Promise<{ trips: Record<string, string> }> {
    const runIds = isRecord(payload) && Array.isArray(payload['runIds']) ? payload['runIds'] : [];
    return { trips: this.runTrips(runIds.filter((id): id is string => typeof id === 'string')) };
  }

  /* ----------------------------------------------------------------------- */
  /* Local seed                                                              */
  /* ----------------------------------------------------------------------- */

  /**
   * Loads `seed-data/data/*.json` once, in `local-seed` mode. Idempotent: a `meta` marker plus
   * the seed version stop a restart from duplicating rows, and a seed version bump re-seeds.
   */
  async ensureSeeded(): Promise<void> {
    if (this.seeded) return;
    this.seeded = true;
    if (readConfig(this.env).dataMode !== 'local-seed') return;
    const applied = this.metaGet(REPLICA_SEED_VERSION_META_KEY);
    if (applied === String(SEED_VERSION) && this.metaGet(REPLICA_SEEDED_META_KEY) === 'true') {
      return;
    }
    this.loadSeed();
  }

  /** Forces a reload (used by the demo reset endpoint). */
  async forceSeed(): Promise<void> {
    this.loadSeed();
  }

  private loadSeed(): void {
    const timestamp = nowIsoSafe();
    let total = 0;
    for (const [alias, rows] of Object.entries(SEED_TABLES)) {
      const parsedAlias = tableAliasSchema.safeParse(alias);
      if (!parsedAlias.success) continue;
      // The seed is the *baseline* of each table, so reloading it replaces the rows that came
      // from the seed or the Peg. Rows written by this backend or an agent are stored
      // `pending` (they have not reached Workpeg yet) and must survive: otherwise a lazily
      // loaded seed deletes the rows an agent just wrote — e.g. the orchestrator's own
      // `agent_logs` lines, or a trip created before the first read.
      this.sql.exec(
        "DELETE FROM rows WHERE alias = ? AND sync_state <> 'pending'",
        parsedAlias.data,
      );
      for (const raw of rows) {
        const row = normaliseRow(parsedAlias.data, raw, timestamp);
        if (row === null) continue;
        this.upsert(parsedAlias.data, String(row['ref']), row, 'synced', timestamp);
        total += 1;
      }
      this.sql.exec(
        'INSERT INTO sync_status (alias, last_sync_at, count, last_mode) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(alias) DO UPDATE SET last_sync_at = excluded.last_sync_at, ' +
          'count = excluded.count, last_mode = excluded.last_mode',
        parsedAlias.data,
        timestamp,
        this.countOf(parsedAlias.data),
        'snapshot',
      );
    }
    this.metaSet(REPLICA_SEEDED_META_KEY, 'true');
    this.metaSet(REPLICA_SEED_VERSION_META_KEY, String(SEED_VERSION));
    this.metaSet('local_seed_rows', String(total));
  }

  private reset(): void {
    this.sql.exec('DELETE FROM rows');
    this.sql.exec('DELETE FROM sync_status');
    this.sql.exec('DELETE FROM meta');
    this.seeded = false;
  }

  /* ----------------------------------------------------------------------- */
  /* Internals                                                               */
  /* ----------------------------------------------------------------------- */

  private upsert(
    alias: string,
    ref: string,
    row: Record<string, unknown>,
    syncState: SyncState,
    timestamp: string,
  ): void {
    this.sql.exec(
      'INSERT INTO rows (alias, ref, json, sync_state, updated_at) VALUES (?, ?, ?, ?, ?) ' +
        'ON CONFLICT(alias, ref) DO UPDATE SET json = excluded.json, ' +
        'sync_state = excluded.sync_state, updated_at = excluded.updated_at',
      alias,
      ref,
      JSON.stringify(row),
      syncState,
      timestamp,
    );
  }

  private markSync(alias: string, mode: 'snapshot' | 'delta', count: number): void {
    this.sql.exec(
      'INSERT INTO sync_status (alias, last_sync_at, count, last_mode) VALUES (?, ?, ?, ?) ' +
        'ON CONFLICT(alias) DO UPDATE SET last_sync_at = excluded.last_sync_at, ' +
        'count = excluded.count, last_mode = excluded.last_mode',
      alias,
      nowIsoSafe(),
      count,
      mode,
    );
  }

  private countOf(alias: string): number {
    const cursor = this.sql.exec<CountRecord>(
      'SELECT COUNT(*) AS n FROM rows WHERE alias = ?',
      alias,
    );
    return cursor.toArray()[0]?.n ?? 0;
  }

  private pendingCountOf(alias: string): number {
    const cursor = this.sql.exec<CountRecord>(
      "SELECT COUNT(*) AS n FROM rows WHERE alias = ? AND sync_state = 'pending'",
      alias,
    );
    return cursor.toArray()[0]?.n ?? 0;
  }

  private metaGet(key: string): string | null {
    const cursor = this.sql.exec<MetaRecord>('SELECT value FROM meta WHERE key = ?', key);
    return cursor.toArray()[0]?.value ?? null;
  }

  private metaSet(key: string, value: string): void {
    this.sql.exec(
      'INSERT INTO meta (key, value) VALUES (?, ?) ' +
        'ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      key,
      value,
    );
  }

  private refOf(value: unknown): string | null {
    if (typeof value === 'string' && value !== '') return value;
    if (isRecord(value) && typeof value['ref'] === 'string' && value['ref'] !== '') {
      return value['ref'];
    }
    return null;
  }

  private async getRowRequest(payload: unknown): Promise<{ row: Record<string, unknown> | null }> {
    if (!isRecord(payload)) throw new TypeError('get expects a body object.');
    const alias = tableAliasSchema.parse(payload['table']);
    const ref = this.refOf(payload);
    if (ref === null) throw new TypeError('get expects a ref.');
    return { row: this.getRow(alias, ref) };
  }

  private async listRequest(payload: unknown): Promise<{ rows: ReplicaRow[] }> {
    if (!isRecord(payload)) throw new TypeError('list expects a body object.');
    const alias = tableAliasSchema.parse(payload['table']);
    const filter = payload['filter'];
    const options: ListOptions = {
      ...(isRecord(filter) ? { filter: filter as RowFilter } : {}),
      ...(typeof payload['limit'] === 'number' ? { limit: payload['limit'] } : {}),
      ...(typeof payload['offset'] === 'number' ? { offset: payload['offset'] } : {}),
      ...(payload['orderBy'] === 'updated_at' ? { orderBy: 'updated_at' as const } : {}),
      ...(payload['syncState'] === 'pending' || payload['syncState'] === 'synced'
        ? { syncState: payload['syncState'] }
        : {}),
    };
    return { rows: this.listRows(alias, options) };
  }

  private async storeTripTokenRequest(payload: unknown): Promise<{ ok: true }> {
    if (!isRecord(payload)) throw new TypeError('trip-token/store expects a body object.');
    const tripRef = payload['tripRef'];
    const token = payload['token'];
    if (typeof tripRef !== 'string' || typeof token !== 'string') {
      throw new TypeError('trip-token/store expects tripRef and token strings.');
    }
    await this.storeTripToken(tripRef, token);
    return { ok: true };
  }

  private async verifyTripTokenRequest(payload: unknown): Promise<{ valid: boolean }> {
    if (!isRecord(payload)) throw new TypeError('trip-token/verify expects a body object.');
    const tripRef = payload['tripRef'];
    const token = payload['token'];
    if (typeof tripRef !== 'string' || typeof token !== 'string') return { valid: false };
    return { valid: await this.verifyTripToken(tripRef, token) };
  }
}

function toSyncState(value: string): SyncState {
  return value === 'pending' || value === 'failed' ? value : 'synced';
}

function matchesFilter(row: Record<string, unknown>, filter: RowFilter): boolean {
  for (const [key, expected] of Object.entries(filter)) {
    if (row[key] !== expected) return false;
  }
  return true;
}
