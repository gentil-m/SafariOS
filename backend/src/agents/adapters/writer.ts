/**
 * `WorkpegWriter` over the backend's inbound writer (prompt.md §4, §7, R4).
 *
 * An agent may only **add rows**: a new record, or an `agent_orders` row describing a change to an
 * existing one. The port has no update and no delete, and this adapter adds none.
 *
 * Two writes per call, deliberately (the same rule `TripService` follows):
 *  1. the row is written **optimistically into the replica** with `sync_state = "pending"`, so the
 *     agent sees its own write immediately — without this, `create_invoice` would not find the
 *     quote `create_quote_draft` stored a second earlier;
 *  2. in `workpeg` mode it is also sent through `WorkpegWriter` with a stable `Idempotency-Key`
 *     (the row `ref`), so a retried tool call cannot create a second row.
 *
 * Idempotency is enforced **here**, on the `ref`, before either write: the replica's `append` is an
 * upsert, so a retry is already harmless there, and the inbound key makes it harmless in Workpeg.
 * The returned `deduplicated` flag is what lets a tool report "already stored" instead of "stored".
 *
 * Priority: `agent_logs` mirroring is the lowest priority and is dropped first when the token
 * buckets are tight (§7); an order or a money row never waits behind a log line.
 */
import type { AppendedOrder, AppendedRecord, Logger, WorkpegWriter } from '@safarios/agents';
import {
  type CreateOrderInput,
  createOrder,
  newOrderRef,
  type OrderStatus,
  TABLES,
  type TableAlias,
} from '@safarios/shared';
import type { Config, Env } from '../../env';
import { nowIso } from '../../lib/time';
import type { ReplicaClient } from '../../services/replica-client';
import { INTAKE_SKIPPED_TABLES, INTAKE_TABLE, intakeColumns } from '../../workpeg/intake';
import {
  type InboundWrite,
  WorkpegWriter as InboundWriter,
  type WritePriority,
} from '../../workpeg/writer';

/** Tables whose write must never be delayed behind anything else. */
const HIGH_PRIORITY_TABLES: ReadonlySet<string> = new Set(['agent_orders', 'invoices', 'payments']);

/** What pushing one already-stored row to Workpeg ended up doing. */
export interface PushResult {
  /** `sent` = Workpeg accepted the row; `local` = no Peg in this mode; `failed` = logged, not thrown. */
  readonly status: 'sent' | 'local' | 'failed';
  readonly ref: string;
  /** Why it failed, when it did (`no_key`, `rate_limited`, `rejected`…). */
  readonly reason: string | null;
}

export interface AgentWriterOptions {
  readonly replica: ReplicaClient;
  readonly inbound: InboundWriter;
  readonly logger?: Logger;
  /** `false` in `local-seed` mode: the replica is authoritative, nothing leaves the Worker. */
  readonly mirrorToWorkpeg?: boolean;
  /**
   * `true` (the deployed setup): rows reach Workpeg as envelopes in the single `intake` table, for
   * an operator to apply in the Peg. `false` writes each row to its own table (one key per table).
   */
  readonly intake?: boolean;
}

export class WorkpegWriterAdapter implements WorkpegWriter {
  private readonly replica: ReplicaClient;
  private readonly inbound: InboundWriter;
  private readonly logger: Logger | undefined;
  private readonly mirrorToWorkpeg: boolean;
  private readonly intake: boolean;

  constructor(options: AgentWriterOptions) {
    this.replica = options.replica;
    this.inbound = options.inbound;
    this.logger = options.logger;
    this.mirrorToWorkpeg = options.mirrorToWorkpeg ?? true;
    this.intake = options.intake ?? false;
  }

  /** The wire write for one stored row: its own table, or an `intake` envelope. */
  private inboundWrite(
    table: TableAlias,
    row: Readonly<Record<string, unknown>>,
    ref: string,
  ): InboundWrite | null {
    if (!this.intake) {
      return {
        table,
        columns: { ...row },
        idempotencyKey: ref,
        priority: priorityOf(table),
      };
    }
    if (INTAKE_SKIPPED_TABLES.has(table)) return null;
    return {
      table: INTAKE_TABLE,
      columns: intakeColumns(table, row, nowIso()),
      idempotencyKey: `${table}:${ref}`.slice(0, 100),
      priority: priorityOf(table),
    };
  }

  async appendRecord(
    table: TableAlias,
    row: Readonly<Record<string, unknown>>,
  ): Promise<AppendedRecord> {
    const ref = String(row['ref'] ?? '');
    if (ref === '') throw new TypeError(`appendRecord(${table}): the row has no ref.`);

    const existing = await this.replica.getRow(table, ref);
    if (existing !== null) return { ref, deduplicated: true };

    // 1. Replica first: the agent must see its own write even when Workpeg is unreachable.
    await this.replica.append(table, { ...row }, { syncState: 'pending' });

    // 2. Workpeg, best effort. A rejection is logged; the optimistic row stands and the next sync
    //    brings the truth back (prompt.md §4). Never throw: a tool must not fail on a remote hiccup.
    const write = this.mirrorToWorkpeg ? this.inboundWrite(table, row, ref) : null;
    if (write !== null) {
      const result = await this.inbound.write(write);
      if (!result.ok) {
        this.logger?.log('warn', 'workpeg inbound write failed', {
          table,
          ref,
          reason: result.reason,
          status: result.status,
          attempts: result.attempts,
        });
      }
    }

    return { ref, deduplicated: false };
  }

  async appendOrder(order: CreateOrderInput): Promise<AppendedOrder> {
    const ref = newOrderRef();
    const status: OrderStatus = order.status ?? 'pending';
    // `createOrder` is the shared contract builder: it validates `runId`, stringifies the patch and
    // applies the defaults, so an order row here is the same row the Peg will read.
    const row = createOrder({ ...order, status }, { ref, now: nowIso() });

    await this.appendRecord('agent_orders', row as unknown as Record<string, unknown>);
    return { ref, deduplicated: false };
  }

  /**
   * Sends a row this backend has **already** stored in the replica on to Workpeg.
   *
   * The tourist API owns its writes (`TripService.appendRow` puts the trip, the quote, the invoice
   * and the payment in the replica `pending`), and until this method existed nothing pushed them:
   * in `DATA_MODE=workpeg` the operator never saw a tourist's trip in the Peg. The replica stays
   * the lead (a tourist request must not fail because a remote write is slow or rejected); this is
   * the one-way sync path, and it is deliberately idempotent on the row `ref` — the inbound
   * `Idempotency-Key` makes a retry a no-op rather than a second row.
   *
   * `local` in `local-seed` mode by construction (`mirrorToWorkpeg === false`): there is no Peg, and
   * the replica is the store of record.
   */
  async pushRow(table: TableAlias, row: Readonly<Record<string, unknown>>): Promise<PushResult> {
    const ref = String(row['ref'] ?? '');
    if (ref === '') throw new TypeError(`pushRow(${table}): the row has no ref.`);
    if (!this.mirrorToWorkpeg) return { status: 'local', ref, reason: null };

    const write = this.inboundWrite(table, row, ref);
    if (write === null) return { status: 'local', ref, reason: null };
    const result = await this.inbound.write(write);
    if (!result.ok) {
      this.logger?.log('warn', 'workpeg inbound write failed', {
        table,
        ref,
        reason: result.reason,
        status: result.status,
        attempts: result.attempts,
      });
      return { status: 'failed', ref, reason: result.reason };
    }
    return { status: 'sent', ref, reason: null };
  }
}

/** §7 priority: `agent_logs` mirrors last, orders and money first, everything else normal. */
function priorityOf(table: TableAlias): WritePriority {
  if (table === 'agent_logs') return 'low';
  if (HIGH_PRIORITY_TABLES.has(table)) return 'high';
  return 'normal';
}

/**
 * A writer that keeps everything inside the replica — used in `local-seed` mode, where there is no
 * Peg yet. Exported so the choice is visible at the wiring site instead of hidden in a boolean.
 */
export function createLocalWriter(options: {
  replica: ReplicaClient;
  logger?: Logger;
}): WorkpegWriterAdapter {
  return new WorkpegWriterAdapter({
    replica: options.replica,
    inbound: new InboundWriter({ keys: new Map() }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    mirrorToWorkpeg: false,
  });
}

/** The row schema of a table, so a caller can validate before writing (used by the smoke script). */
export function rowSchemaOf(table: TableAlias) {
  return TABLES[table].rowSchema;
}

/**
 * The writer of an outbound path, wired from the bindings — the **one** place that decides whether
 * this deployment talks to Workpeg.
 *
 * Two callers need it and they must never disagree: the agents' write tools (via
 * `buildAgentGraph`) and the tourist API's own rows (`TripService`: a trip, a quote, an invoice, a
 * payment). In `local-seed` mode both get a replica-only writer, so nothing is attempted and the
 * replica is authoritative; in `workpeg` mode both get the inbound writer, so a tourist's trip
 * lands in the Peg instead of dying in the replica.
 */
export function createOutboundWriter(options: {
  env: Env;
  config: Config;
  replica: ReplicaClient;
  inboundKeys: ReadonlyMap<string, string>;
  logger?: Logger;
  /** Injected for tests: the inbound client's transport, so no test needs the network. */
  fetchImpl?: typeof fetch;
}): WorkpegWriterAdapter {
  const inbound = new InboundWriter({
    ...(options.config.workpegInboundUrl === ''
      ? {}
      : { inboundUrl: options.config.workpegInboundUrl }),
    keys: options.inboundKeys,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return new WorkpegWriterAdapter({
    replica: options.replica,
    inbound,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    mirrorToWorkpeg: options.config.dataMode === 'workpeg',
    intake: true,
  });
}
