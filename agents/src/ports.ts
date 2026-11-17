/**
 * Ports — the seam between the agent layer and the outside world (prompt.md §10, §18).
 *
 * Interfaces only: **no implementation lives here**, and none may. The backend implements them
 * (ReplicaDO for reads, WorkpegWriter for writes, RealtimeHub for events, the Worker clock, the
 * payment provider). That is what lets every test in `agents/test` run with no Worker, no
 * network and no real clock.
 *
 * Rules the implementations must honour:
 *  - `ReplicaReader` reads the **copy** of the Workpeg Tables, never Workpeg itself (R5);
 *  - `WorkpegWriter` only ever **adds rows** — a new record, or an `agent_orders` row
 *    describing an update/delete (R4). There is deliberately no `update`/`delete` method: an
 *    agent that could not express a change through this port would have to add an order;
 *  - nothing here throws on a business outcome; failures are typed results the caller reports.
 */
import type { Cents, CreateOrderInput, EventEnvelope, Room, TableAlias } from '@safarios/shared';
import type { AgentTemplate } from './domain/templates';

/* ------------------------------------------------------------------------- */
/* Reads                                                                     */
/* ------------------------------------------------------------------------- */

/**
 * Filter on a replica read. Equality only: the replica is a small in-memory/SQLite copy, and
 * anything smarter belongs in a dedicated tool (or in the deterministic code that owns the rule).
 */
export type RowFilter = Readonly<Record<string, string | number | boolean | null>>;

export interface ListRowsOptions {
  readonly filter?: RowFilter;
  /** Maximum number of rows returned. The backend caps it (`limit` on `GET /replica/rows`). */
  readonly limit?: number;
}

/**
 * Read side of the replica. Rows come back as `unknown` on purpose: the agent layer parses them
 * with the `@safarios/shared` zod schema of their table, so a stale or corrupt replica row is a
 * typed failure here instead of `undefined` deep inside a tool.
 */
export interface ReplicaReader {
  /** One row by its `ref`, or `null` when it does not exist. */
  getRow(table: TableAlias, ref: string): Promise<unknown | null>;
  /** Rows of one table, optionally filtered, in `ref` order. */
  listRows(table: TableAlias, options?: ListRowsOptions): Promise<readonly unknown[]>;
  /**
   * The `settings` table as encoded `{ key, value }` rows. Decoded with
   * `readPricingSettings` / `readPlannerSettings` / `readRuntimeSettings` from shared — never
   * read raw by an agent.
   */
  readSettings(): Promise<readonly { readonly key: string; readonly value: string }[]>;
}

/* ------------------------------------------------------------------------- */
/* Writes                                                                    */
/* ------------------------------------------------------------------------- */

/** What `appendRecord` returns: the ref the writer actually used. */
export interface AppendedRecord {
  readonly ref: string;
  /**
   * `true` when the row was already present (the writer deduplicated on `ref`). A retried tool
   * call therefore cannot create a second quote version.
   */
  readonly deduplicated: boolean;
}

/** What `appendOrder` returns: the order ref and the status the operator page will see. */
export interface AppendedOrder {
  readonly ref: string;
  readonly deduplicated: boolean;
}

/**
 * The only write surface an agent has (R4). Both methods append rows; neither updates nor
 * deletes. Implementations must be idempotent on the `ref` they are given (Workpeg inbound
 * `Idempotency-Key`, prompt.md §7), because a Worker can retry a tool call.
 */
export interface WorkpegWriter {
  /** Appends a complete row (already schema-valid) to `table`. */
  appendRecord(table: TableAlias, row: Readonly<Record<string, unknown>>): Promise<AppendedRecord>;
  /** Appends an `agent_orders` row describing a change to an existing row. */
  appendOrder(order: CreateOrderInput): Promise<AppendedOrder>;
}

/* ------------------------------------------------------------------------- */
/* Realtime                                                                  */
/* ------------------------------------------------------------------------- */

/**
 * Publishes realtime envelopes (`agent_log`, `order_created`, `quote_ready`…) to a room.
 * Best effort by contract: a hub hiccup must never fail an agent run (§10.2).
 */
export interface EventBus {
  emit(event: EventEnvelope): Promise<void>;
}

/* ------------------------------------------------------------------------- */
/* Time                                                                      */
/* ------------------------------------------------------------------------- */

/**
 * The clock. Injected everywhere so runs are reproducible in tests and so "today" always means
 * today in Africa/Kigali, which is what the tourist sees.
 */
export interface Clock {
  /** Epoch milliseconds. */
  nowMs(): number;
  /** ISO 8601 UTC, millisecond precision. */
  nowIso(): string;
  /** `YYYY-MM-DD` in Africa/Kigali (CAT, UTC+2). */
  todayKigali(): string;
}

/* ------------------------------------------------------------------------- */
/* Payments                                                                  */
/* ------------------------------------------------------------------------- */

export interface PaymentIntentInput {
  readonly tripRef: string;
  readonly invoiceRef: string;
  readonly amountCents: Cents;
  readonly method: 'momo' | 'card' | 'cash' | 'bank';
  /** Required for `momo`. */
  readonly phone?: string;
}

export interface PaymentIntent {
  readonly providerTxRef: string;
  readonly status: 'pending' | 'succeeded' | 'failed';
  /** Hosted checkout URL, when the provider has one. */
  readonly checkoutUrl: string | null;
  readonly simulated: boolean;
}

/**
 * Payment provider (simulator or Flutterwave sandbox, §6.6). Agents never mark money as paid
 * themselves: `payment.succeeded` is a webhook-driven event, and this port only *requests* a
 * charge. Finance records the payment the provider confirms.
 */
export interface PaymentProviderPort {
  requestPayment(input: PaymentIntentInput): Promise<PaymentIntent>;
}

/* ------------------------------------------------------------------------- */
/* Logging                                                                   */
/* ------------------------------------------------------------------------- */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Structured logging. Values must be JSON-serialisable; secrets are never logged. */
export interface Logger {
  log(level: LogLevel, message: string, fields?: Readonly<Record<string, unknown>>): void;
}

/* ------------------------------------------------------------------------- */
/* The bundle every agent receives                                           */
/* ------------------------------------------------------------------------- */

/**
 * Everything an agent's tool handlers may touch. `runId` and `tripRef` are part of it because
 * every write is stamped with the run that produced it (correlation IDs, §4).
 */
export interface AgentContext {
  readonly runId: string;
  readonly tripRef: string | null;
  readonly replica: ReplicaReader;
  readonly writer: WorkpegWriter;
  readonly events: EventBus;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Present when the run may take a payment (Finance). Optional elsewhere. */
  readonly payments?: PaymentProviderPort;
  /** The room to publish this run's events to. */
  readonly room: Room;
  /**
   * The prepared itinerary templates (`seed-data/data/templates.json`). They are data, not a
   * Workpeg table, so the host loads them once and injects them (R12).
   */
  readonly templates?: readonly AgentTemplate[];
  /**
   * Facts the orchestrator resolved for this run — the incident ref, the trip's previous itinerary
   * JSON, the tourist's message. Tool handlers read them so a tool like `mark_incident_resolved`
   * knows which incident it is closing without the model having to guess.
   */
  readonly facts?: Readonly<Record<string, unknown>>;
  /**
   * Conversation carried into this run — the tourist's earlier messages for `trip.message`, so a
   * revision ("cheaper hotel in Rubavu") can be resolved against what was agreed.
   */
  readonly history?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
}
