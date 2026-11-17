/**
 * The order lifecycle: list → claim → 409 on a second claim → order-result.
 *
 * This is the "claim before apply" rule of R4, the one that keeps two open operator tabs from
 * applying the same order twice. The 409 is asserted on its exact body shape, because the Peg
 * branches on `error.details.status`.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { makeOrderRow } from './fixtures';
import { api, apiJson, resetReplica, syncHeaders } from './helpers';

/**
 * These tests are about the order *lifecycle*, so they need a known order table: the demo seed
 * deliberately ships its own orders (two pending, two applied, one failed) to make the operator
 * pages look real, and a pending count of "1" or "0" is only meaningful once those are gone.
 * Clearing the table through `POST /sync/snapshot` is the documented Peg path — the real Durable
 * Object, not a mock — so each assertion below can stay exact instead of being relaxed to a delta.
 */
beforeEach(async () => {
  await resetReplica();
  const cleared = await api('/sync/snapshot', {
    method: 'POST',
    headers: syncHeaders(),
    json: { table: 'agent_orders', rows: [] },
  });
  expect(cleared.status).toBe(200);
});

async function storeOrder(input: Parameters<typeof makeOrderRow>[0]): Promise<string> {
  const order = makeOrderRow(input);
  const response = await api('/sync/delta', {
    method: 'POST',
    headers: syncHeaders(),
    json: { table: 'agent_orders', op: 'upsert', row: order },
  });
  expect(response.status).toBe(200);
  return String(order['ref']);
}

describe('GET /sync/orders', () => {
  it('returns an empty list when no order exists', async () => {
    const response = await apiJson<{ orders: unknown[] }>('/sync/orders?status=pending', {
      headers: syncHeaders(),
    });
    expect(response.status).toBe(200);
    expect(response.body.orders).toEqual([]);
  });

  it('serves an order in the Peg shape (camelCase, parsed patch)', async () => {
    const orderRef = await storeOrder({
      targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      patch: { status: 'in_progress' },
      risk: 'low',
    });
    const response = await apiJson<{
      orders: {
        orderRef: string;
        runId: string;
        agent: string;
        op: string;
        tableAlias: string;
        targetRef: string;
        patch: Record<string, unknown>;
        risk: string;
        status: string;
        createdAt: string;
      }[];
    }>('/sync/orders?status=pending', { headers: syncHeaders() });

    expect(response.body.orders).toHaveLength(1);
    const order = response.body.orders[0];
    expect(order?.orderRef).toBe(orderRef);
    expect(order?.tableAlias).toBe('trips');
    expect(order?.patch).toEqual({ status: 'in_progress' });
    expect(order?.createdAt).toBeDefined();
  });

  it('includes approved orders in the pending view (not applied yet)', async () => {
    await storeOrder({ targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ', status: 'approved' });
    const response = await apiJson<{ orders: unknown[] }>('/sync/orders?status=pending', {
      headers: syncHeaders(),
    });
    expect(response.body.orders).toHaveLength(1);
  });

  it('rejects an unknown status filter', async () => {
    const response = await api('/sync/orders?status=whatever', { headers: syncHeaders() });
    expect(response.status).toBe(422);
  });
});

describe('POST /sync/orders/:ref/claim', () => {
  it('returns the order and marks it applied', async () => {
    const orderRef = await storeOrder({ targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ' });

    const claim = await apiJson<{ order: { orderRef: string; status: string }; claimedBy: string }>(
      `/sync/orders/${orderRef}/claim`,
      { method: 'POST', headers: syncHeaders({ 'x-sync-session': 'tab-1' }) },
    );
    expect(claim.status).toBe(200);
    expect(claim.body.order.orderRef).toBe(orderRef);
    expect(claim.body.order.status).toBe('applied');
    expect(claim.body.claimedBy).toBe('tab-1');

    // It is no longer pending.
    const pending = await apiJson<{ orders: unknown[] }>('/sync/orders?status=pending', {
      headers: syncHeaders(),
    });
    expect(pending.body.orders).toHaveLength(0);
  });

  it('answers 409 with the documented body on a second claim', async () => {
    const orderRef = await storeOrder({ targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ' });

    const first = await api(`/sync/orders/${orderRef}/claim`, {
      method: 'POST',
      headers: syncHeaders({ 'x-sync-session': 'tab-1' }),
    });
    expect(first.status).toBe(200);

    const second = await apiJson<{
      error: { code: string; message: string; details: { orderRef: string; status: string } };
    }>(`/sync/orders/${orderRef}/claim`, {
      method: 'POST',
      headers: syncHeaders({ 'x-sync-session': 'tab-2' }),
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe('conflict');
    expect(second.body.error.details.orderRef).toBe(orderRef);
    expect(second.body.error.details.status).toBe('applied');
    expect(second.body.error.message.length).toBeGreaterThan(0);
  });

  it('answers 409 for an order that was already rejected', async () => {
    const orderRef = await storeOrder({
      targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      status: 'rejected',
    });
    const response = await api(`/sync/orders/${orderRef}/claim`, {
      method: 'POST',
      headers: syncHeaders(),
    });
    expect(response.status).toBe(409);
  });

  it('404s an unknown order', async () => {
    const response = await api('/sync/orders/ord_01JBH7ZZZZZZZZZZZZZZZZZZZZ/claim', {
      method: 'POST',
      headers: syncHeaders(),
    });
    expect(response.status).toBe(404);
  });

  it('is not reachable without the sync token', async () => {
    const orderRef = await storeOrder({ targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ' });
    const response = await api(`/sync/orders/${orderRef}/claim`, { method: 'POST' });
    expect(response.status).toBe(401);
  });
});

describe('POST /sync/order-result', () => {
  it('records a rejection and publishes it', async () => {
    const orderRef = await storeOrder({ targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ' });
    const response = await apiJson<{ ok: boolean }>('/sync/order-result', {
      method: 'POST',
      headers: syncHeaders(),
      json: { orderRef, status: 'rejected', error: 'Operator refused the new driver.' },
    });
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);

    const rejected = await apiJson<{ orders: { orderRef: string }[] }>(
      '/sync/orders?status=rejected',
      { headers: syncHeaders() },
    );
    expect(rejected.body.orders.map((order) => order.orderRef)).toContain(orderRef);
  });

  it('records a failure', async () => {
    const orderRef = await storeOrder({ targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ' });
    await api('/sync/order-result', {
      method: 'POST',
      headers: syncHeaders(),
      json: { orderRef, status: 'failed', error: 'Workpeg rejected the write.' },
    });
    const failed = await apiJson<{ orders: { orderRef: string }[] }>('/sync/orders?status=failed', {
      headers: syncHeaders(),
    });
    expect(failed.body.orders.map((order) => order.orderRef)).toContain(orderRef);
  });

  it('rejects an unknown status', async () => {
    const response = await api('/sync/order-result', {
      method: 'POST',
      headers: syncHeaders(),
      json: { orderRef: 'ord_x', status: 'maybe' },
    });
    expect(response.status).toBe(422);
  });

  it('404s an unknown order', async () => {
    const response = await api('/sync/order-result', {
      method: 'POST',
      headers: syncHeaders(),
      json: { orderRef: 'ord_01JBH7ZZZZZZZZZZZZZZZZZZZZ', status: 'applied' },
    });
    expect(response.status).toBe(404);
  });
});
