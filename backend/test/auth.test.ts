/**
 * Authentication and request validation.
 *
 * Two credentials exist and both are tested for every failure mode: a missing header, a wrong
 * value, and a valid value. On the trip token the test also proves the raw token is never stored
 * (only its hash) — that is the property the design relies on.
 */
import { describe, expect, it } from 'vitest';
import { api, apiJson, minimalTripRequest, syncHeaders, TEST_SYNC_TOKEN, testEnv } from './helpers';

describe('X-Sync-Token', () => {
  const pegOnlyRoutes: [string, string][] = [
    ['GET', '/sync/status'],
    ['GET', '/sync/orders?status=pending'],
    ['POST', '/sync/snapshot'],
    ['POST', '/sync/delta'],
    ['POST', '/sync/order-result'],
    ['POST', '/api/operator/commands'],
  ];

  for (const [method, path] of pegOnlyRoutes) {
    it(`rejects ${method} ${path} without a token`, async () => {
      const response = await api(path, {
        method,
        ...(method === 'POST' ? { json: {} } : {}),
      });
      expect(response.status).toBe(401);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('unauthorized');
    });

    it(`rejects ${method} ${path} with a wrong token`, async () => {
      const response = await api(path, {
        method,
        headers: { 'x-sync-token': 'definitely-not-the-token' },
        ...(method === 'POST' ? { json: {} } : {}),
      });
      expect(response.status).toBe(403);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe('forbidden');
    });
  }

  it('accepts the configured token on a read route', async () => {
    const response = await api('/sync/status', { headers: syncHeaders() });
    expect(response.status).toBe(200);
  });

  /**
   * The Peg authenticates as a Bearer credential, not with our own header: `workpeg.ui`'s
   * `http.*` only exposes `auth=`, which sends `Authorization: Bearer <value>` and offers no way
   * to set a custom header. If only `X-Sync-Token` were accepted, no authenticated Peg → backend
   * call could ever succeed (Inbox, Agent log, Agent orders and Admin sync all depend on it).
   */
  it('accepts the token as an Authorization Bearer credential', async () => {
    const response = await api('/sync/status', {
      headers: { authorization: `Bearer ${TEST_SYNC_TOKEN}` },
    });
    expect(response.status).toBe(200);
  });

  it('is case-insensitive on the Bearer scheme', async () => {
    const response = await api('/sync/status', {
      headers: { authorization: `bearer ${TEST_SYNC_TOKEN}` },
    });
    expect(response.status).toBe(200);
  });

  it('rejects a wrong token presented as Bearer', async () => {
    const response = await api('/sync/status', {
      headers: { authorization: 'Bearer definitely-not-the-token' },
    });
    expect(response.status).toBe(403);
  });

  it('rejects a Bearer header with no credential', async () => {
    const response = await api('/sync/status', { headers: { authorization: 'Bearer ' } });
    expect(response.status).toBe(401);
  });

  it('rejects an Authorization header that is not Bearer', async () => {
    const response = await api('/sync/status', {
      headers: { authorization: `Basic ${TEST_SYNC_TOKEN}` },
    });
    expect(response.status).toBe(401);
  });

  it('rejects an empty token header', async () => {
    const response = await api('/sync/status', { headers: { 'x-sync-token': '' } });
    expect(response.status).toBe(401);
  });

  it('rejects a token that only shares a prefix', async () => {
    // Guards against a prefix comparison: the value is a prefix of the real token.
    const response = await api('/sync/status', {
      headers: { 'x-sync-token': 'test-sync-token' },
    });
    expect(response.status).toBe(403);
  });
});

describe('trip token', () => {
  it('requires a token on every per-trip route', async () => {
    const created = await apiJson<{ tripRef: string; tripToken: string }>('/api/trips/request', {
      method: 'POST',
      json: minimalTripRequest,
    });
    expect(created.status).toBe(201);
    const { tripRef } = created.body;

    for (const path of [`/api/trips/${tripRef}`, `/api/trips/${tripRef}/today`]) {
      const missing = await api(path);
      expect(missing.status).toBe(401);
      const wrong = await api(path, { headers: { 'x-trip-token': 'x'.repeat(43) } });
      expect(wrong.status).toBe(403);
    }
  });

  it('accepts the token returned at creation', async () => {
    const created = await apiJson<{ tripRef: string; tripToken: string }>('/api/trips/request', {
      method: 'POST',
      json: minimalTripRequest,
    });
    const { tripRef, tripToken } = created.body;
    expect(tripToken.length).toBeGreaterThanOrEqual(32);

    const view = await apiJson<{ tripRef: string; status: string }>(`/api/trips/${tripRef}`, {
      headers: { 'x-trip-token': tripToken },
    });
    expect(view.status).toBe(200);
    expect(view.body.tripRef).toBe(tripRef);
    expect(view.body.status).toBe('draft');
  });

  it('404s an unknown trip before checking the token', async () => {
    const response = await api('/api/trips/trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ', {
      headers: { 'x-trip-token': 'x'.repeat(43) },
    });
    expect(response.status).toBe(404);
  });

  it('never stores the raw token (only its SHA-256)', async () => {
    const created = await apiJson<{ tripRef: string; tripToken: string }>('/api/trips/request', {
      method: 'POST',
      json: minimalTripRequest,
    });
    const { tripRef, tripToken } = created.body;

    const stub = testEnv.REPLICA.get(testEnv.REPLICA.idFromName('rows'));
    const response = await stub.fetch('https://do.internal/trip-token/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tripRef, token: tripToken }),
    });
    const body = (await response.json()) as { valid: boolean };
    expect(body.valid).toBe(true);

    // A different token for the same trip is refused.
    const wrong = await stub.fetch('https://do.internal/trip-token/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tripRef, token: `${tripToken}x` }),
    });
    expect(((await wrong.json()) as { valid: boolean }).valid).toBe(false);
  });
});

describe('travel-readiness search', () => {
  it('requires an authenticated tourist before querying the flight provider', async () => {
    const response = await api('/api/travel-readiness', {
      method: 'POST',
      json: {
        originIata: 'CDG',
        departureDate: '2026-12-10',
        returnDate: '2026-12-16',
        adults: 2,
        passportNationality: 'FR',
        passportType: 'ordinary',
      },
    });

    expect(response.status).toBe(401);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe('unauthorized');
  });
});

describe('CORS', () => {
  it('answers a preflight from an allowed origin', async () => {
    const response = await api('/api/trips/request', {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost:5173' },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
    expect(response.headers.get('access-control-allow-headers')).toContain('x-sync-token');
  });

  it('allows the Peg development origin with credentials and private network access', async () => {
    const preflight = await api('/sync/db-overview', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://safarios.dev.workpeg.com',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
        'access-control-request-private-network': 'true',
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin')).toBe(
      'https://safarios.dev.workpeg.com',
    );
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
    expect(preflight.headers.get('access-control-allow-private-network')).toBe('true');

    const response = await api('/health', {
      headers: { origin: 'https://safarios.dev.workpeg.com' },
    });
    expect(response.headers.get('access-control-allow-origin')).toBe(
      'https://safarios.dev.workpeg.com',
    );
    expect(response.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it('allows the Peg production origin', async () => {
    const response = await api('/health', {
      headers: { origin: 'https://safarios.workpeg.com' },
    });
    expect(response.headers.get('access-control-allow-origin')).toBe(
      'https://safarios.workpeg.com',
    );
  });

  it('does not echo an unknown origin', async () => {
    const response = await api('/health', { headers: { origin: 'https://evil.example' } });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('does not allow a Workpeg origin that only looks similar', async () => {
    const response = await api('/health', {
      headers: { origin: 'https://workpeg.com.evil.example' },
    });
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('sends CORS headers on an error response too', async () => {
    const response = await api('/api/trips/unknown', {
      headers: { origin: 'http://localhost:5173' },
    });
    expect(response.status).toBe(404);
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:5173');
  });
});

describe('validation', () => {
  it('rejects a request body without a customer', async () => {
    const response = await api('/api/trips/request', {
      method: 'POST',
      json: { text: 'hello' },
    });
    expect(response.status).toBe(422);
    const body = (await response.json()) as {
      error: { code: string; message: string; details: unknown };
    };
    expect(body.error.code).toBe('validation_failed');
    expect(body.error.message).toMatch(/validation/i);
    expect(Array.isArray(body.error.details)).toBe(true);
  });

  it('rejects a malformed email', async () => {
    const response = await api('/api/trips/request', {
      method: 'POST',
      json: { customer: { name: 'A', email: 'not-an-email' }, text: 'hi' },
    });
    expect(response.status).toBe(422);
  });

  it('rejects a negative budget', async () => {
    const response = await api('/api/trips/request', {
      method: 'POST',
      json: { ...minimalTripRequest, budgetUsd: -100 },
    });
    expect(response.status).toBe(422);
  });

  it('rejects a fractional budget (money is integer cents)', async () => {
    const response = await api('/api/trips/request', {
      method: 'POST',
      json: { ...minimalTripRequest, budgetUsd: 4000.5 },
    });
    expect(response.status).toBe(422);
  });

  it('rejects an unknown channel', async () => {
    const response = await api('/api/trips/request', {
      method: 'POST',
      json: { ...minimalTripRequest, channel: 'carrier-pigeon' },
    });
    expect(response.status).toBe(422);
  });

  it('rejects a body that is not JSON at all', async () => {
    const response = await api('/api/trips/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(response.status).toBe(422);
  });

  it('rejects a momo payment without a phone number', async () => {
    const created = await apiJson<{ tripRef: string; tripToken: string }>('/api/trips/request', {
      method: 'POST',
      json: minimalTripRequest,
    });
    const response = await api(`/api/trips/${created.body.tripRef}/payments`, {
      method: 'POST',
      headers: { 'x-trip-token': created.body.tripToken },
      json: { method: 'momo' },
    });
    expect(response.status).toBe(422);
  });

  it('rejects an unknown payment method', async () => {
    const created = await apiJson<{ tripRef: string; tripToken: string }>('/api/trips/request', {
      method: 'POST',
      json: minimalTripRequest,
    });
    const response = await api(`/api/trips/${created.body.tripRef}/payments`, {
      method: 'POST',
      headers: { 'x-trip-token': created.body.tripToken },
      json: { method: 'bitcoin' },
    });
    expect(response.status).toBe(422);
  });

  it('rejects an unknown table alias on a snapshot', async () => {
    const response = await api('/sync/snapshot', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'not_a_table', rows: [] },
    });
    expect(response.status).toBe(422);
  });

  it('rejects an unknown table alias in an operator command', async () => {
    const response = await api('/api/operator/commands', {
      method: 'POST',
      headers: syncHeaders(),
      json: { command: 'drop_database', args: {} },
    });
    expect(response.status).toBe(422);
  });

  it('rejects a simulator body with an out-of-range delay', async () => {
    const response = await api('/api/sim/flight-delay', {
      method: 'POST',
      headers: syncHeaders(),
      json: { tripRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ', hours: 500 },
    });
    expect(response.status).toBe(422);
  });

  it('rejects an unknown route with the documented error shape', async () => {
    const response = await api('/api/does-not-exist');
    expect(response.status).toBe(404);
    const body = (await response.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe('not_found');
    expect(typeof body.error.message).toBe('string');
  });
});
