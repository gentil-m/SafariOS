/**
 * WorkpegWriter — the ONLY way this Worker adds rows to Workpeg Tables (prompt.md §7, R3).
 *
 * Verified inbound contract (SDK 0.167.0, R3):
 *  - `POST https://api.workpeg.com/v1/inbound/rows/`
 *  - `Authorization: Bearer wpin_<key>`, one key per table
 *  - body is **exactly** `{"data": {<column id>: <value>}}`
 *  - optional `Idempotency-Key` (1–100 printable chars): the same key twice creates one row —
 *    the only crash-safe retry, so every retry of the same request reuses its key
 *  - 256 KiB body cap
 *  - `201 {id, business, table}` and never any row data
 *  - limits: 120 requests/min per key, 240/min per table, 30 bad keys/min per address
 *
 * We stay under those limits on purpose (100/min per key, 200/min per table) so a burst never
 * trips the platform's own limiter, and we keep the remaining headroom for retries.
 *
 * Priority: `agent_logs` mirroring is the lowest priority and is dropped when the budget is
 * tight — the live agent log is served from the replica, never from Workpeg (prompt.md §10.2).
 */
import { DEFAULT_WORKPEG_INBOUND_URL } from '../env';

/* ------------------------------------------------------------------------- */
/* Limits                                                                    */
/* ------------------------------------------------------------------------- */

/** Cap we impose ourselves, below the documented 120/min per key. */
export const KEY_LIMIT_PER_MINUTE = 100;
/** Cap we impose ourselves, below the documented 240/min per table. */
export const TABLE_LIMIT_PER_MINUTE = 200;
/** Documented body cap for one inbound write. */
export const MAX_BODY_BYTES = 256 * 1024;
/** Idempotency-Key: 1–100 printable characters. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 100;

/** Reserve kept free for higher-priority writes before a low-priority write is dropped. */
const LOW_PRIORITY_RESERVE = 20;

/**
 * Longest delay the writer is willing to sleep inside a request. A Worker request must stay short,
 * so past this point it returns a retryable `rate_limited` result instead of blocking.
 */
const MAX_INLINE_WAIT_MS = 1000;

/** Attempts per request, first try included. */
export const DEFAULT_MAX_ATTEMPTS = 3;

/* ------------------------------------------------------------------------- */
/* Token bucket                                                              */
/* ------------------------------------------------------------------------- */

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/**
 * Classic token bucket, refilling continuously so a burst can use the whole allowance and then
 * settles at `perMinute / 60_000` tokens per millisecond. The clock is injected: tests run
 * thousands of virtual minutes without waiting.
 */
export class TokenBucket {
  private readonly perMinute: number;
  private readonly capacity: number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(perMinute: number) {
    this.perMinute = perMinute;
    this.capacity = perMinute;
  }

  private refill(bucket: Bucket, nowMs: number): void {
    const elapsed = Math.max(0, nowMs - bucket.updatedAt);
    const gained = (elapsed * this.perMinute) / 60_000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + gained);
    bucket.updatedAt = nowMs;
  }

  /** Tokens currently available (after refilling to `nowMs`). */
  available(id: string, nowMs: number): number {
    const existing = this.buckets.get(id);
    if (existing === undefined) return this.capacity;
    this.refill(existing, nowMs);
    return existing.tokens;
  }

  /** Consumes one token when available; returns false when the bucket is empty. */
  tryConsume(id: string, nowMs: number): boolean {
    const existing = this.buckets.get(id);
    if (existing === undefined) {
      this.buckets.set(id, { tokens: this.capacity - 1, updatedAt: nowMs });
      return true;
    }
    this.refill(existing, nowMs);
    if (existing.tokens < 1) return false;
    existing.tokens -= 1;
    return true;
  }

  /** Milliseconds until one token is available (`0` when a token is free now). */
  waitMs(id: string, nowMs: number): number {
    const tokens = this.available(id, nowMs);
    if (tokens >= 1) return 0;
    return Math.ceil(((1 - tokens) * 60_000) / this.perMinute);
  }

  /** Gives one token back, for a budget acquisition that was only half successful. */
  refund(id: string, nowMs: number): void {
    const existing = this.buckets.get(id);
    if (existing === undefined) return;
    this.refill(existing, nowMs);
    existing.tokens = Math.min(this.capacity, existing.tokens + 1);
  }

  reset(): void {
    this.buckets.clear();
  }
}

/* ------------------------------------------------------------------------- */
/* Requests and results                                                      */
/* ------------------------------------------------------------------------- */

export type WritePriority = 'high' | 'normal' | 'low';

/** One row to add. `columns` keys are Workpeg column ids, values are the stored values. */
export interface InboundWrite {
  /** Table alias, used to select the inbound key and to report the result. */
  readonly table: string;
  readonly columns: Readonly<Record<string, unknown>>;
  /**
   * Idempotency key. Callers that may retry MUST pass a stable value (e.g. the row `ref`);
   * when omitted the writer generates one per attempt-group so retries still de-duplicate.
   */
  readonly idempotencyKey?: string;
  readonly priority?: WritePriority;
}

export type WriteFailureReason =
  | 'no_key'
  | 'rate_limited'
  | 'rejected'
  | 'network_error'
  | 'too_large'
  | 'bad_request'
  | 'dropped'
  | 'server_error';

export interface WriteSuccess {
  readonly ok: true;
  /** Workpeg row id (opaque; we keep `ref` as our own identifier). */
  readonly id: string;
  readonly business: string;
  readonly table: string;
  readonly attempts: number;
}

export interface WriteFailure {
  readonly ok: false;
  readonly reason: WriteFailureReason;
  readonly message: string;
  readonly status: number | null;
  readonly attempts: number;
  /** True when the same request (same Idempotency-Key) can be sent again safely. */
  readonly retryable: boolean;
  readonly table: string;
}

export type WriteResult = WriteSuccess | WriteFailure;

/* ------------------------------------------------------------------------- */
/* Writer                                                                    */
/* ------------------------------------------------------------------------- */

export interface WorkpegWriterOptions {
  readonly inboundUrl?: string;
  /** Table alias → inbound key (`wpin_...`). A missing table is a `no_key` failure. */
  readonly keys: ReadonlyMap<string, string>;
  /** Injected for tests; defaults to the runtime `fetch`. */
  readonly fetchImpl?: typeof fetch;
  /** Injected clock, milliseconds. */
  readonly now?: () => number;
  /** Injected sleep, so retry tests do not wait. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly maxAttempts?: number;
  readonly keyLimitPerMinute?: number;
  readonly tableLimitPerMinute?: number;
}

interface InboundResponseBody {
  readonly id?: unknown;
  readonly business?: unknown;
  readonly table?: unknown;
}

const PRINTABLE = /^[\x20-\x7e]{1,100}$/;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Retry delay for one attempt: honours `Retry-After`, otherwise exponential with jitter. */
function retryDelayMs(attempt: number, retryAfterHeader: string | null, nowMs: number): number {
  if (retryAfterHeader !== null) {
    const seconds = Number.parseInt(retryAfterHeader, 10);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
    const date = Date.parse(retryAfterHeader);
    if (Number.isFinite(date)) return Math.max(0, date - nowMs);
  }
  const base = 250 * 2 ** (attempt - 1);
  return base + Math.floor(Math.random() * 100);
}

export class WorkpegWriter {
  private readonly inboundUrl: string;
  private readonly keyBuckets: TokenBucket;
  private readonly tableBuckets: TokenBucket;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxAttempts: number;
  private sequence = 0;

  constructor(private readonly options: WorkpegWriterOptions) {
    this.inboundUrl = options.inboundUrl ?? DEFAULT_WORKPEG_INBOUND_URL;
    this.keyBuckets = new TokenBucket(options.keyLimitPerMinute ?? KEY_LIMIT_PER_MINUTE);
    this.tableBuckets = new TokenBucket(options.tableLimitPerMinute ?? TABLE_LIMIT_PER_MINUTE);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /** True when the table has an inbound key configured. */
  hasKey(table: string): boolean {
    return this.options.keys.has(table);
  }

  /**
   * Adds one row. Never throws: every outcome is a typed `WriteResult`, so a caller can log a
   * failure without wrapping each call in a try/catch.
   */
  async write(write: InboundWrite): Promise<WriteResult> {
    const priority = write.priority ?? 'normal';
    const perTable = this.options.keys.get(write.table);
    const wildcard = this.options.keys.get('*');
    const key = perTable ?? wildcard;
    if (key === undefined) {
      return {
        ok: false,
        reason: 'no_key',
        message: `No inbound key configured for table "${write.table}".`,
        status: null,
        attempts: 0,
        retryable: false,
        table: write.table,
      };
    }

    const serialised =
      perTable === undefined && wildcard !== undefined
        ? JSON.stringify({ table: write.table, data: write.columns })
        : JSON.stringify({ data: write.columns });
    const bodyBytes = new TextEncoder().encode(serialised).length;
    if (bodyBytes > MAX_BODY_BYTES) {
      return {
        ok: false,
        reason: 'too_large',
        message: `Row body is ${String(bodyBytes)} bytes, above the ${String(MAX_BODY_BYTES)}-byte cap.`,
        status: null,
        attempts: 0,
        retryable: false,
        table: write.table,
      };
    }

    const idempotencyKey = this.idempotencyKeyFor(write);

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      const budget = await this.acquireBudget(key, write.table, priority);
      if (budget === 'dropped') {
        return {
          ok: false,
          reason: 'dropped',
          message: 'Rate budget exhausted; low-priority write dropped.',
          status: null,
          attempts: attempt - 1,
          retryable: false,
          table: write.table,
        };
      }
      if (budget === 'refused') {
        return {
          ok: false,
          reason: 'rate_limited',
          message: `Rate limit reached for ${write.table}; retry shortly.`,
          status: 429,
          attempts: attempt - 1,
          retryable: true,
          table: write.table,
        };
      }

      const outcome = await this.send(key, idempotencyKey, serialised, attempt);
      if (outcome.kind === 'success') {
        return {
          ok: true,
          id: outcome.id,
          business: outcome.business,
          table: outcome.table,
          attempts: attempt,
        };
      }
      if (!outcome.retryable || attempt === this.maxAttempts) {
        return {
          ok: false,
          reason: outcome.reason,
          message: outcome.message,
          status: outcome.status,
          attempts: attempt,
          retryable: outcome.retryable,
          table: write.table,
        };
      }
      await this.sleep(retryDelayMs(attempt, outcome.retryAfter, this.now()));
    }

    return {
      ok: false,
      reason: 'network_error',
      message: 'Exhausted retry attempts.',
      status: null,
      attempts: this.maxAttempts,
      retryable: true,
      table: write.table,
    };
  }

  /** Writes several rows, preserving order and stopping nothing on failure (best effort). */
  async writeMany(writes: readonly InboundWrite[]): Promise<WriteResult[]> {
    const results: WriteResult[] = [];
    for (const write of writes) results.push(await this.write(write));
    return results;
  }

  private idempotencyKeyFor(write: InboundWrite): string {
    const candidate = write.idempotencyKey;
    if (typeof candidate === 'string' && PRINTABLE.test(candidate)) return candidate;
    this.sequence += 1;
    // Printable, ≤ 100 chars, stable across the retries of this call.
    return `safarios-${write.table}-${String(this.now())}-${String(this.sequence)}`;
  }

  /**
   * Takes one token from the key bucket and one from the table bucket, or reports why not.
   *
   * When a bucket is empty the wait is computed and, if it fits `MAX_INLINE_WAIT_MS`, the writer
   * sleeps exactly that long and then takes the token — so a slept-on token is never spent twice
   * (a request is only sent once both buckets were actually decremented).
   *
   * A low-priority write needs spare headroom in both buckets, so mirroring the agent log can never
   * starve a payment or an order write.
   */
  private async acquireBudget(
    key: string,
    table: string,
    priority: WritePriority,
  ): Promise<'ok' | 'refused' | 'dropped'> {
    const nowMs = this.now();
    if (priority === 'low') {
      const keyLeft = this.keyBuckets.available(key, nowMs);
      const tableLeft = this.tableBuckets.available(table, nowMs);
      if (keyLeft < LOW_PRIORITY_RESERVE || tableLeft < LOW_PRIORITY_RESERVE) return 'dropped';
    }

    const wait = Math.max(
      this.keyBuckets.waitMs(key, nowMs),
      this.tableBuckets.waitMs(table, nowMs),
    );
    if (wait > MAX_INLINE_WAIT_MS) return 'refused';
    if (wait > 0) await this.sleep(wait);

    // Re-read the clock: the sleep advanced it (or, with a fake clock, did not — in which case
    // another caller may have taken the token and the loop below keeps this honest).
    const afterWait = this.now();
    if (!this.keyBuckets.tryConsume(key, afterWait)) return 'refused';
    if (!this.tableBuckets.tryConsume(table, afterWait)) {
      // The key token is already spent: refund it, since nothing was sent.
      this.keyBuckets.refund(key, afterWait);
      return 'refused';
    }
    return 'ok';
  }

  private async send(
    key: string,
    idempotencyKey: string,
    body: string,
    attempt: number,
  ): Promise<SendOutcome> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.inboundUrl, {
        method: 'POST',
        headers: {
          // No `Origin` header: a browser-originated inbound request is refused by Workpeg.
          authorization: `Bearer ${key}`,
          'content-type': 'application/json',
          'idempotency-key': idempotencyKey,
          'x-safarios-attempt': String(attempt),
        },
        body,
      });
    } catch (error) {
      return {
        kind: 'failure',
        reason: 'network_error',
        message: error instanceof Error ? error.message : 'Network error.',
        status: null,
        retryable: true,
        retryAfter: null,
      };
    }

    const retryAfter = response.headers.get('retry-after');

    if (response.status === 201) {
      const parsed = await readResponseBody(response);
      const id =
        typeof parsed.id === 'string' || typeof parsed.id === 'number' ? String(parsed.id) : '';
      return {
        kind: 'success',
        id,
        business: typeof parsed.business === 'string' ? parsed.business : '',
        table: typeof parsed.table === 'string' ? parsed.table : '',
      };
    }

    if (response.status === 429) {
      return {
        kind: 'failure',
        reason: 'rate_limited',
        message: 'Workpeg refused the write with 429 (rate limited).',
        status: 429,
        retryable: true,
        retryAfter,
      };
    }

    if (response.status >= 500) {
      return {
        kind: 'failure',
        reason: 'server_error',
        message: `Workpeg answered ${String(response.status)}.`,
        status: response.status,
        retryable: true,
        retryAfter,
      };
    }

    if (response.status === 413) {
      return {
        kind: 'failure',
        reason: 'too_large',
        message: 'Workpeg refused the body as too large (413).',
        status: 413,
        retryable: false,
        retryAfter: null,
      };
    }

    return {
      kind: 'failure',
      reason: response.status >= 400 && response.status < 500 ? 'rejected' : 'bad_request',
      message: `Workpeg answered ${String(response.status)}.`,
      status: response.status,
      retryable: false,
      retryAfter: null,
    };
  }
}

type SendOutcome =
  | {
      readonly kind: 'success';
      readonly id: string;
      readonly business: string;
      readonly table: string;
    }
  | {
      readonly kind: 'failure';
      readonly reason: WriteFailureReason;
      readonly message: string;
      readonly status: number | null;
      readonly retryable: boolean;
      readonly retryAfter: string | null;
    };

async function readResponseBody(response: Response): Promise<InboundResponseBody> {
  try {
    const parsed: unknown = await response.json();
    return typeof parsed === 'object' && parsed !== null ? (parsed as InboundResponseBody) : {};
  } catch {
    return {};
  }
}
