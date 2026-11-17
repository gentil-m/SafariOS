/**
 * WorkpegWriter: the inbound-key client (prompt.md §7, R3).
 *
 * Everything runs against an injected fake `fetch`, so no test touches the network. The fake
 * records every request, which lets the assertions be about the *contract*: the exact body shape,
 * the `Idempotency-Key` reuse across retries, the token buckets, and how each Workpeg status maps
 * to a typed result.
 */
import { describe, expect, it } from 'vitest';
import {
  KEY_LIMIT_PER_MINUTE,
  MAX_BODY_BYTES,
  TABLE_LIMIT_PER_MINUTE,
  TokenBucket,
  WorkpegWriter,
  type WriteResult,
} from '../src/workpeg/writer';

interface RecordedRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
}

/** Fake inbound endpoint: a queue of scripted responses, plus the requests it received. */
function fakeInbound(
  scripted: { status: number; body?: unknown; headers?: Record<string, string> }[] = [],
): {
  fetchImpl: typeof fetch;
  requests: RecordedRequest[];
  push: (response: { status: number; body?: unknown; headers?: Record<string, string> }) => void;
} {
  const requests: RecordedRequest[] = [];
  const queue = [...scripted];
  let index = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? {}).forEach((value, name) => {
      headers[name] = value;
    });
    requests.push({
      url: String(input),
      headers,
      body: typeof init?.body === 'string' ? init.body : '',
    });
    const next = queue[Math.min(index, queue.length - 1)] ?? {
      status: 201,
      body: { id: 'row-1', business: 'biz', table: 'trips' },
    };
    index += 1;
    return new Response(
      JSON.stringify(next.body ?? { id: 'row-1', business: 'biz', table: 'trips' }),
      {
        status: next.status,
        headers: { 'content-type': 'application/json', ...(next.headers ?? {}) },
      },
    );
  }) as typeof fetch;
  return {
    fetchImpl,
    requests,
    push: (response) => queue.push(response),
  };
}

/** A writer with a clock the test controls and an instant sleep. */
function makeWriter(options: {
  fetchImpl: typeof fetch;
  keys?: Map<string, string>;
  now?: () => number;
  maxAttempts?: number;
}): WorkpegWriter {
  return new WorkpegWriter({
    keys: options.keys ?? new Map([['trips', 'wpin_test_trips']]),
    fetchImpl: options.fetchImpl,
    now: options.now ?? (() => 0),
    sleep: async () => {
      // Retries must not make the suite slow.
    },
    maxAttempts: options.maxAttempts ?? 3,
  });
}

describe('request shape', () => {
  it('posts exactly {data: {...}} with a bearer key and no Origin header', async () => {
    const inbound = fakeInbound([
      { status: 201, body: { id: 'row-7', business: 'biz-1', table: 'trips' } },
    ]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });

    const result = await writer.write({
      table: 'trips',
      columns: { ref: 'trp_1', title: 'Gorillas' },
      idempotencyKey: 'idem-1',
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.id).toBe('row-7');
      expect(result.business).toBe('biz-1');
    }
    expect(inbound.requests).toHaveLength(1);
    const request = inbound.requests[0];
    expect(request?.url).toBe('https://api.workpeg.com/v1/inbound/rows/');
    expect(request?.headers['authorization']).toBe('Bearer wpin_test_trips');
    expect(request?.headers['idempotency-key']).toBe('idem-1');
    expect(request?.headers['origin']).toBeUndefined();
    // The body is the exact documented shape: a single `data` object, nothing else.
    expect(JSON.parse(request?.body ?? '{}')).toEqual({
      data: { ref: 'trp_1', title: 'Gorillas' },
    });
  });

  it('honours a custom inbound URL', async () => {
    const inbound = fakeInbound([{ status: 201 }]);
    const writer = new WorkpegWriter({
      inboundUrl: 'https://example.test/inbound',
      keys: new Map([['trips', 'wpin_k']]),
      fetchImpl: inbound.fetchImpl,
      now: () => 0,
      sleep: async () => {},
    });
    await writer.write({ table: 'trips', columns: { a: 1 }, idempotencyKey: 'k' });
    expect(inbound.requests[0]?.url).toBe('https://example.test/inbound');
  });

  it('fails with no_key when the table has no inbound key', async () => {
    const inbound = fakeInbound();
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });
    const result = await writer.write({ table: 'invoices', columns: { a: 1 } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('no_key');
      expect(result.retryable).toBe(false);
    }
    expect(inbound.requests).toHaveLength(0);
  });

  it('refuses a body above the 256 KiB cap without calling Workpeg', async () => {
    const inbound = fakeInbound();
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });
    const result = await writer.write({
      table: 'trips',
      columns: { blob: 'x'.repeat(MAX_BODY_BYTES) },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe('too_large');
    expect(inbound.requests).toHaveLength(0);
  });

  it('accepts a body just under the cap', async () => {
    const inbound = fakeInbound([{ status: 201 }]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });
    // 256 KiB minus the JSON envelope overhead.
    const result = await writer.write({
      table: 'trips',
      columns: { blob: 'x'.repeat(MAX_BODY_BYTES - 100) },
    });
    expect(result.ok).toBe(true);
  });

  it('generates a printable idempotency key when the caller omits one', async () => {
    const inbound = fakeInbound([{ status: 201 }]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });
    await writer.write({ table: 'trips', columns: { a: 1 } });
    const key = inbound.requests[0]?.headers['idempotency-key'] ?? '';
    expect(key.length).toBeGreaterThanOrEqual(1);
    expect(key.length).toBeLessThanOrEqual(100);
    expect(key).toMatch(/^[\x20-\x7e]+$/);
  });

  it('replaces an idempotency key that is not printable', async () => {
    const inbound = fakeInbound([{ status: 201 }]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });
    await writer.write({ table: 'trips', columns: { a: 1 }, idempotencyKey: 'bad\nkey' });
    const key = inbound.requests[0]?.headers['idempotency-key'] ?? '';
    expect(key).not.toContain('\n');
    expect(key).not.toBe('bad\nkey');
  });
});

describe('retries with Idempotency-Key', () => {
  it('retries a 429 with the SAME key, so a duplicate cannot be created', async () => {
    const inbound = fakeInbound([
      { status: 429, headers: { 'retry-after': '0' } },
      { status: 201, body: { id: 'row-2', business: 'biz', table: 'trips' } },
    ]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });

    const result = await writer.write({
      table: 'trips',
      columns: { ref: 'trp_2' },
      idempotencyKey: 'stable-key',
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(2);
    expect(inbound.requests).toHaveLength(2);
    expect(inbound.requests[0]?.headers['idempotency-key']).toBe('stable-key');
    expect(inbound.requests[1]?.headers['idempotency-key']).toBe('stable-key');
  });

  it('retries a 5xx with the same key', async () => {
    const inbound = fakeInbound([
      { status: 503 },
      { status: 500 },
      { status: 201, body: { id: 'row-3', business: 'biz', table: 'trips' } },
    ]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });
    const result = await writer.write({
      table: 'trips',
      columns: { a: 1 },
      idempotencyKey: 'k-5xx',
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(3);
    expect(
      new Set(inbound.requests.map((request) => request.headers['idempotency-key'])).size,
    ).toBe(1);
  });

  it('gives up after maxAttempts and reports a retryable failure', async () => {
    const inbound = fakeInbound([{ status: 429 }, { status: 429 }, { status: 429 }]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl, maxAttempts: 3 });
    const result = await writer.write({
      table: 'trips',
      columns: { a: 1 },
      idempotencyKey: 'k-429',
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('rate_limited');
      expect(result.status).toBe(429);
      expect(result.retryable).toBe(true);
      expect(result.attempts).toBe(3);
    }
    expect(inbound.requests).toHaveLength(3);
  });

  it('does NOT retry a 4xx rejection (a bad column will not fix itself)', async () => {
    const inbound = fakeInbound([{ status: 400 }]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });
    const result = await writer.write({
      table: 'trips',
      columns: { a: 1 },
      idempotencyKey: 'k-400',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.retryable).toBe(false);
      expect(result.status).toBe(400);
    }
    expect(inbound.requests).toHaveLength(1);
  });

  it('does NOT retry a 403 (the inbound scope is missing)', async () => {
    const inbound = fakeInbound([{ status: 403 }]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });
    const result = await writer.write({ table: 'trips', columns: { a: 1 } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.retryable).toBe(false);
    expect(inbound.requests).toHaveLength(1);
  });

  it('does NOT retry a 413 (body too large)', async () => {
    const inbound = fakeInbound([{ status: 413 }]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl });
    const result = await writer.write({ table: 'trips', columns: { a: 1 } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('too_large');
      expect(result.retryable).toBe(false);
    }
  });

  it('retries a network failure', async () => {
    let calls = 0;
    const writer = new WorkpegWriter({
      keys: new Map([['trips', 'wpin_k']]),
      now: () => 0,
      sleep: async () => {},
      fetchImpl: (async () => {
        calls += 1;
        if (calls === 1) throw new TypeError('connection reset');
        return new Response(JSON.stringify({ id: 'row-9', business: 'biz', table: 'trips' }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }) as typeof fetch,
    });
    const result = await writer.write({
      table: 'trips',
      columns: { a: 1 },
      idempotencyKey: 'k-net',
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.attempts).toBe(2);
  });

  it('reports network_error after every attempt fails', async () => {
    const writer = new WorkpegWriter({
      keys: new Map([['trips', 'wpin_k']]),
      now: () => 0,
      sleep: async () => {},
      maxAttempts: 2,
      fetchImpl: (async () => {
        throw new TypeError('offline');
      }) as typeof fetch,
    });
    const result = await writer.write({ table: 'trips', columns: { a: 1 } });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('network_error');
      expect(result.retryable).toBe(true);
    }
  });
});

describe('TokenBucket', () => {
  it('allows a full burst then refills continuously', () => {
    const bucket = new TokenBucket(60);
    for (let index = 0; index < 60; index += 1) {
      expect(bucket.tryConsume('k', 0)).toBe(true);
    }
    expect(bucket.tryConsume('k', 0)).toBe(false);
    // 60/min = 1 per second.
    expect(bucket.tryConsume('k', 1000)).toBe(true);
    expect(bucket.tryConsume('k', 1000)).toBe(false);
    expect(bucket.tryConsume('k', 2000)).toBe(true);
  });

  it('keeps buckets per id', () => {
    const bucket = new TokenBucket(2);
    expect(bucket.tryConsume('a', 0)).toBe(true);
    expect(bucket.tryConsume('a', 0)).toBe(true);
    expect(bucket.tryConsume('a', 0)).toBe(false);
    // A different id has its own allowance.
    expect(bucket.tryConsume('b', 0)).toBe(true);
  });

  it('never refills above the capacity', () => {
    const bucket = new TokenBucket(10);
    expect(bucket.available('k', 0)).toBe(10);
    bucket.tryConsume('k', 0);
    expect(bucket.available('k', 60_000)).toBe(10);
  });

  it('reports the wait until the next token', () => {
    const bucket = new TokenBucket(60);
    for (let index = 0; index < 60; index += 1) bucket.tryConsume('k', 0);
    expect(bucket.waitMs('k', 0)).toBe(1000);
    expect(bucket.waitMs('k', 500)).toBe(500);
    expect(bucket.waitMs('k', 1000)).toBe(0);
  });
});

describe('rate limiting', () => {
  it('never exceeds the per-key allowance in a burst', async () => {
    const inbound = fakeInbound(Array.from({ length: 400 }, () => ({ status: 201 })));
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl, now: () => 0 });

    // A frozen clock means the bucket cannot refill: the burst is capped at its capacity.
    for (let index = 0; index < KEY_LIMIT_PER_MINUTE + 20; index += 1) {
      await writer.write({
        table: 'trips',
        columns: { n: index },
        idempotencyKey: `k-${String(index)}`,
        priority: 'high',
      });
    }
    expect(inbound.requests.length).toBe(KEY_LIMIT_PER_MINUTE);
    // Our own cap stays below Workpeg's documented 120/min, so a burst never trips their limiter.
    expect(KEY_LIMIT_PER_MINUTE).toBeLessThan(120);
  });

  it('refills the key allowance after a minute', async () => {
    const inbound = fakeInbound(Array.from({ length: 400 }, () => ({ status: 201 })));
    let clock = 0;
    const writer = new WorkpegWriter({
      keys: new Map([['trips', 'wpin_k']]),
      fetchImpl: inbound.fetchImpl,
      now: () => clock,
      // Sleeping advances the clock: that is what real time does.
      sleep: async (ms) => {
        clock += ms;
      },
      keyLimitPerMinute: 10,
      tableLimitPerMinute: 10,
    });

    for (let index = 0; index < 10; index += 1) {
      await writer.write({ table: 'trips', columns: { n: index }, priority: 'high' });
    }
    expect(inbound.requests.length).toBe(10);
    const before = inbound.requests.length;

    clock = 60_000;
    const after = await writer.write({ table: 'trips', columns: { n: 99 }, priority: 'high' });
    expect(after.ok).toBe(true);
    expect(inbound.requests.length).toBe(before + 1);
  });

  it('caps one table even when the key bucket still has room', async () => {
    const inbound = fakeInbound(Array.from({ length: 400 }, () => ({ status: 201 })));
    const writer = new WorkpegWriter({
      keys: new Map([['trips', 'wpin_a']]),
      fetchImpl: inbound.fetchImpl,
      now: () => 0,
      sleep: async () => {},
      // A generous key allowance isolates the per-table cap.
      keyLimitPerMinute: 500,
      tableLimitPerMinute: TABLE_LIMIT_PER_MINUTE,
    });

    for (let index = 0; index < TABLE_LIMIT_PER_MINUTE + 20; index += 1) {
      await writer.write({
        table: 'trips',
        columns: { n: index },
        idempotencyKey: `k-${String(index)}`,
        priority: 'high',
      });
    }
    expect(inbound.requests.length).toBe(TABLE_LIMIT_PER_MINUTE);
    expect(TABLE_LIMIT_PER_MINUTE).toBeLessThan(240);
  });

  it('refuses rather than blocking a request when the wait exceeds one second', async () => {
    // A small allowance makes the wait between tokens long enough to be a problem in a request:
    // 6 per minute = one token every 10 s, far beyond what a Worker request may spend.
    const inbound = fakeInbound(Array.from({ length: 100 }, () => ({ status: 201 })));
    const writer = new WorkpegWriter({
      keys: new Map([['trips', 'wpin_k']]),
      fetchImpl: inbound.fetchImpl,
      now: () => 0,
      sleep: async () => {},
      keyLimitPerMinute: 6,
      tableLimitPerMinute: 6,
    });

    for (let index = 0; index < 6; index += 1) {
      await writer.write({ table: 'trips', columns: { n: index }, priority: 'high' });
    }
    const blocked = await writer.write({
      table: 'trips',
      columns: { n: 99 },
      idempotencyKey: 'k-blocked',
      priority: 'high',
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) {
      expect(blocked.reason).toBe('rate_limited');
      expect(blocked.status).toBe(429);
      expect(blocked.retryable).toBe(true);
      expect(blocked.message).toMatch(/retry/i);
    }
    // Nothing was sent, so a rate-limited write cannot create a duplicate row.
    expect(inbound.requests.length).toBe(6);
  });

  it('waits the short delay and then sends, when the wait fits the request budget', async () => {
    const inbound = fakeInbound(Array.from({ length: 100 }, () => ({ status: 201 })));
    let clock = 0;
    const sleeps: number[] = [];
    const writer = new WorkpegWriter({
      keys: new Map([['trips', 'wpin_k']]),
      fetchImpl: inbound.fetchImpl,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
      keyLimitPerMinute: 60,
      tableLimitPerMinute: 60,
    });

    for (let index = 0; index < 60; index += 1) {
      await writer.write({ table: 'trips', columns: { n: index }, priority: 'high' });
    }
    const waited = await writer.write({
      table: 'trips',
      columns: { n: 60 },
      idempotencyKey: 'k-waited',
      priority: 'high',
    });
    expect(waited.ok).toBe(true);
    expect(sleeps.at(-1)).toBe(1000);
    expect(inbound.requests.length).toBe(61);
  });

  it('drops a low-priority write when the budget is tight', async () => {
    const inbound = fakeInbound(Array.from({ length: 200 }, () => ({ status: 201 })));
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl, now: () => 0 });

    // Burn the allowance down to the low-priority reserve.
    for (let index = 0; index < KEY_LIMIT_PER_MINUTE - 10; index += 1) {
      await writer.write({
        table: 'trips',
        columns: { n: index },
        idempotencyKey: `k-${String(index)}`,
        priority: 'high',
      });
    }

    const low: WriteResult = await writer.write({
      table: 'trips',
      columns: { n: 'log' },
      idempotencyKey: 'k-low',
      priority: 'low',
    });
    expect(low.ok).toBe(false);
    if (!low.ok) {
      expect(low.reason).toBe('dropped');
      expect(low.retryable).toBe(false);
    }

    // A high-priority write still goes through with the remaining headroom.
    const high = await writer.write({ table: 'trips', columns: { n: 'pay' }, priority: 'high' });
    expect(high.ok).toBe(true);
  });

  it('never drops a high-priority write while it has budget', async () => {
    const inbound = fakeInbound(Array.from({ length: 200 }, () => ({ status: 201 })));
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl, now: () => 0 });
    const result = await writer.write({
      table: 'trips',
      columns: { a: 1 },
      priority: 'high',
    });
    expect(result.ok).toBe(true);
  });
});

describe('writeMany', () => {
  it('writes each row in order and reports each result', async () => {
    const inbound = fakeInbound([
      { status: 201, body: { id: 'a', business: 'b', table: 'trips' } },
      { status: 400 },
      { status: 201, body: { id: 'c', business: 'b', table: 'trips' } },
    ]);
    const writer = makeWriter({ fetchImpl: inbound.fetchImpl, now: () => 0 });
    const results = await writer.writeMany([
      { table: 'trips', columns: { n: 1 }, idempotencyKey: 'm-1' },
      { table: 'trips', columns: { n: 2 }, idempotencyKey: 'm-2' },
      { table: 'trips', columns: { n: 3 }, idempotencyKey: 'm-3' },
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, false, true]);
    expect(inbound.requests).toHaveLength(3);
  });
});

describe('hasKey', () => {
  it('reports whether a table can be written', () => {
    const writer = makeWriter({
      fetchImpl: fakeInbound().fetchImpl,
      keys: new Map([['trips', 'wpin_k']]),
    });
    expect(writer.hasKey('trips')).toBe(true);
    expect(writer.hasKey('invoices')).toBe(false);
  });
});
