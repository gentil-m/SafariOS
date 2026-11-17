/**
 * In-memory implementations of the ports, for tests and for the smoke script.
 *
 * These are **test doubles**, deliberately not a production implementation: the backend owns the
 * real `ReplicaReader` (ReplicaDO), `WorkpegWriter` (inbound keys) and `EventBus` (RealtimeHub).
 * They live under `test/` so nothing in `src/` can accidentally depend on them.
 */
import type { CreateOrderInput, EventEnvelope, TableAlias } from '@safarios/shared';
import type {
  AppendedOrder,
  AppendedRecord,
  Clock,
  EventBus,
  ListRowsOptions,
  Logger,
  ReplicaReader,
  WorkpegWriter,
} from '../../src/ports';

/** Drops `_verify`-style annotations, which are documentation, not columns. */
function stripAnnotations(row: Record<string, unknown>): Record<string, unknown> {
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('_')) continue;
    clean[key] = value;
  }
  return clean;
}

/* ------------------------------------------------------------------------- */
/* Replica                                                                   */
/* ------------------------------------------------------------------------- */

export interface MemReplica extends ReplicaReader {
  /** Every row, per table (mutable, so a test can add a booking mid-scenario). */
  readonly tables: Record<string, Record<string, unknown>[]>;
  /** Appends a raw row to a table, as a test fixture would. */
  add(table: TableAlias, row: Record<string, unknown>): void;
}

/**
 * Builds a replica from seed payloads. Every value is a JSON array of rows, as
 * `seed-data/data/*.json` provides.
 */
export function createMemReplica(seed: Partial<Record<TableAlias, unknown>> = {}): MemReplica {
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const [table, value] of Object.entries(seed)) {
    if (value === undefined) continue;
    if (!Array.isArray(value)) throw new TypeError(`MemReplica: ${table} is not an array`);
    // Seed rows carry documentation annotations (`_verify: true`) that are not columns; the
    // shared schemas are strict, so they must be stripped exactly as the backend's seed
    // generator does (`backend/scripts/gen-seed-index.mjs`).
    tables[table] = value.map((row) => stripAnnotations(row as Record<string, unknown>));
  }

  return {
    tables,
    add(table, row) {
      const list = tables[table] ?? [];
      tables[table] = list;
      list.push({ ...row });
    },
    async getRow(table, ref) {
      const found = (tables[table] ?? []).find((row) => row['ref'] === ref);
      return found === undefined ? null : { ...found };
    },
    async listRows(table, options: ListRowsOptions = {}) {
      let rows = [...(tables[table] ?? [])];
      for (const [key, value] of Object.entries(options.filter ?? {})) {
        rows = rows.filter((row) => row[key] === value);
      }
      rows.sort((a, b) => String(a['ref']).localeCompare(String(b['ref'])));
      const limit = options.limit;
      return limit === undefined
        ? rows.map((row) => ({ ...row }))
        : rows.slice(0, limit).map((row) => ({ ...row }));
    },
    async readSettings() {
      return (tables['settings'] ?? []).map((row) => ({
        key: String(row['key']),
        value: String(row['value']),
      }));
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Writer                                                                    */
/* ------------------------------------------------------------------------- */

export interface MemWriter extends WorkpegWriter {
  /** Rows appended with `appendRecord`, per table. */
  readonly records: { table: TableAlias; row: Readonly<Record<string, unknown>> }[];
  /** Orders appended with `appendOrder`. */
  readonly orders: CreateOrderInput[];
}

/**
 * A writer that records instead of writing. Idempotent on `ref`, like the real one.
 *
 * It can mirror its writes into a `MemReplica`: prompt.md §4 requires that an agent sees its own
 * writes immediately (the backend writes optimistically with `sync_state: "pending"`), and without
 * that a tool like `create_invoice` could not find the quote `create_quote_draft` just stored.
 */
export function createMemWriter(options: { readonly mirrorTo?: MemReplica } = {}): MemWriter {
  const records: { table: TableAlias; row: Readonly<Record<string, unknown>> }[] = [];
  const orders: CreateOrderInput[] = [];

  return {
    records,
    orders,
    async appendRecord(table, row): Promise<AppendedRecord> {
      const ref = String(row['ref'] ?? '');
      const existing = records.find((entry) => entry.table === table && entry.row['ref'] === ref);
      if (existing !== undefined) return { ref, deduplicated: true };
      records.push({ table, row });
      // No `sync_state`: the shared row schemas are strict and a replica-only column would make
      // every mirrored row fail `readTable`. The real replica stores it out of band.
      options.mirrorTo?.add(table, { ...row });
      return { ref, deduplicated: false };
    },
    async appendOrder(order): Promise<AppendedOrder> {
      // The real writer deduplicates on the order ref; a test never repeats one, so a simple
      // append is the honest double.
      orders.push(order);
      const index = orders.length;
      return { ref: `ord_TEST${String(index).padStart(22, '0')}`, deduplicated: false };
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Events                                                                    */
/* ------------------------------------------------------------------------- */

export interface RecordingEventBus extends EventBus {
  readonly events: EventEnvelope[];
}

export function createRecordingEventBus(): RecordingEventBus {
  const events: EventEnvelope[] = [];
  return {
    events,
    async emit(event) {
      events.push(event);
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Clock & logger                                                            */
/* ------------------------------------------------------------------------- */

/** A clock pinned to one instant, so runs are reproducible. */
export function createFixedClock(isoNow: string): Clock {
  const ms = Date.parse(isoNow);
  return {
    nowMs: () => ms,
    nowIso: () => new Date(ms).toISOString(),
    todayKigali: () => new Date(ms + 2 * 3_600_000).toISOString().slice(0, 10),
  };
}

export const silentLogger: Logger = {
  log: () => {
    /* tests do not print */
  },
};

export interface RecordingLogger extends Logger {
  readonly lines: { level: string; message: string; fields?: Readonly<Record<string, unknown>> }[];
}

export function createRecordingLogger(): RecordingLogger {
  const lines: { level: string; message: string; fields?: Readonly<Record<string, unknown>> }[] =
    [];
  return {
    lines,
    log(level, message, fields) {
      lines.push(fields === undefined ? { level, message } : { level, message, fields });
    },
  };
}
