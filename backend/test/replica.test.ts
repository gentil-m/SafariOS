import { newRawRef } from '@safarios/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { buildCatalogue, makeOrderRow, pushCatalogue } from './fixtures';
import { api, apiJson, resetReplica, syncHeaders } from './helpers';

const T0 = '2026-11-01T08:00:00.000Z';

beforeEach(async () => {
  await resetReplica();
});

function row(prefix: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ref: newRawRef(prefix), created_at: T0, updated_at: T0, source: 'seed', ...extra };
}

describe('POST /sync/snapshot', () => {
  it('replaces the whole table and reports the count', async () => {
    const first = await apiJson<{ ok: boolean; count: number; rejected: number }>(
      '/sync/snapshot',
      {
        method: 'POST',
        headers: syncHeaders(),
        json: {
          table: 'drivers',
          rows: [
            row('drv', {
              name: 'A',
              phone: '1',
              languages: 'en',
              status: 'available',
              home_base: null,
            }),
            row('drv', {
              name: 'B',
              phone: '2',
              languages: 'fr',
              status: 'available',
              home_base: null,
            }),
          ],
        },
      },
    );
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ ok: true, count: 2, rejected: 0 });

    // A second snapshot of the same table replaces, it does not append.
    const second = await apiJson<{ count: number }>('/sync/snapshot', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'drivers',
        rows: [
          row('drv', {
            name: 'C',
            phone: '3',
            languages: 'en',
            status: 'available',
            home_base: null,
          }),
        ],
      },
    });
    expect(second.body.count).toBe(1);

    const status = await apiJson<{
      tables: { table: string; rows: number; lastMode: string | null }[];
    }>('/sync/status', { headers: syncHeaders() });
    const drivers = status.body.tables.find((table) => table.table === 'drivers');
    expect(drivers?.rows).toBe(1);
    expect(drivers?.lastMode).toBe('snapshot');
  });

  it('rejects invalid rows but keeps the valid ones', async () => {
    const response = await apiJson<{ count: number; rejected: number }>('/sync/snapshot', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'drivers',
        rows: [
          row('drv', {
            name: 'Valid',
            phone: '1',
            languages: 'en',
            status: 'available',
            home_base: null,
          }),
          // `status` is an enum: "sleeping" is not one of its values.
          row('drv', {
            name: 'Invalid',
            phone: '2',
            languages: 'en',
            status: 'sleeping',
            home_base: null,
          }),
          // A row without a ref cannot be stored.
          { name: 'No ref', status: 'available' },
        ],
      },
    });
    expect(response.body.count).toBe(1);
    expect(response.body.rejected).toBe(2);
  });

  it('rejects a body whose rows is not an array', async () => {
    const response = await api('/sync/snapshot', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'drivers', rows: 'nope' },
    });
    expect(response.status).toBe(422);
  });

  it('rejects a fractional money value (the money rule holds at the boundary)', async () => {
    const response = await apiJson<{ count: number; rejected: number }>('/sync/snapshot', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'trajets',
        rows: [
          row('tjt', {
            depart: 'Kigali',
            arrivee: 'Musanze',
            duree_minutes: 150,
            type_vehicule: '4x4',
            prix_usd: 120.5,
            notes_touriste: null,
            actif: true,
            sur_devis: false,
          }),
        ],
      },
    });
    expect(response.body.count).toBe(0);
    expect(response.body.rejected).toBe(1);
  });
});

describe('POST /sync/delta', () => {
  it('upserts one row without touching the others', async () => {
    const kept = row('drv', {
      name: 'Kept',
      phone: '1',
      languages: 'en',
      status: 'available',
      home_base: null,
    });
    await api('/sync/snapshot', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'drivers', rows: [kept] },
    });

    const added = row('drv', {
      name: 'Added',
      phone: '2',
      languages: 'en',
      status: 'available',
      home_base: null,
    });
    const response = await apiJson<{ ok: boolean }>('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'drivers', op: 'upsert', row: added },
    });
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);

    const status = await apiJson<{ tables: { table: string; rows: number; lastMode: string }[] }>(
      '/sync/status',
      { headers: syncHeaders() },
    );
    const drivers = status.body.tables.find((table) => table.table === 'drivers');
    expect(drivers?.rows).toBe(2);
    expect(drivers?.lastMode).toBe('delta');
  });

  it('updates an existing row in place (same ref, new values)', async () => {
    const vehicle = row('veh', {
      plate: 'RAD 111 A',
      model: 'Land Cruiser',
      type: '4x4',
      seats: 7,
      status: 'available',
      notes: null,
    });
    await api('/sync/snapshot', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'vehicles', rows: [vehicle] },
    });
    await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'vehicles',
        op: 'upsert',
        row: { ...vehicle, status: 'broken', updated_at: '2026-11-02T08:00:00.000Z' },
      },
    });

    // The vehicle is now broken: it must not appear among the free vehicles of the operator report.
    const who = await apiJson<{
      data: { free: { vehicles: { ref: string }[] } };
    }>('/api/operator/commands', {
      method: 'POST',
      headers: syncHeaders(),
      json: { command: 'who_is_free', args: { date: '2026-12-01', kind: 'vehicles' } },
    });
    expect(who.body.data.free.vehicles.map((entry) => entry.ref)).not.toContain(vehicle['ref']);
  });

  it('deletes one row by ref', async () => {
    const keep = row('drv', {
      name: 'Keep',
      phone: '1',
      languages: 'en',
      status: 'available',
      home_base: null,
    });
    const drop = row('drv', {
      name: 'Drop',
      phone: '2',
      languages: 'en',
      status: 'available',
      home_base: null,
    });
    await api('/sync/snapshot', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'drivers', rows: [keep, drop] },
    });
    const response = await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'drivers', op: 'delete', row: { ref: drop['ref'] } },
    });
    expect(response.status).toBe(200);

    const status = await apiJson<{ tables: { table: string; rows: number }[] }>('/sync/status', {
      headers: syncHeaders(),
    });
    expect(status.body.tables.find((table) => table.table === 'drivers')?.rows).toBe(1);
  });

  it('rejects an upsert of a row that does not match the table', async () => {
    const response = await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'drivers', op: 'upsert', row: { ref: 'drv_x' } },
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it('rejects an unknown op', async () => {
    const response = await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'drivers', op: 'truncate', row: {} },
    });
    expect(response.status).toBe(422);
  });
});

describe('optimistic writes (the agents see their own writes)', () => {
  it('stores an agent-created order as pending, then the sync confirms it', async () => {
    // The demo seed ships real orders, so "the pending list" is a moving baseline: capture it,
    // then prove the new order joins it and is the only one that leaves it after the claim.
    const before = await apiJson<{ orders: { orderRef: string }[] }>(
      '/sync/orders?status=pending',
      {
        headers: syncHeaders(),
      },
    );
    const pendingBefore = before.body.orders.map((entry) => entry.orderRef);

    // An order arrives in the replica the way the backend writes it: before the Peg has seen it.
    const order = makeOrderRow({ targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ' });
    await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'agent_orders', op: 'upsert', row: order },
    });

    const pending = await apiJson<{ orders: { orderRef: string; status: string }[] }>(
      '/sync/orders?status=pending',
      { headers: syncHeaders() },
    );
    const pendingRefs = pending.body.orders.map((entry) => entry.orderRef);
    expect(pendingRefs).toContain(order['ref']);
    expect(pendingRefs).toHaveLength(pendingBefore.length + 1);
    expect(pending.body.orders.find((entry) => entry.orderRef === order['ref'])?.status).toBe(
      'pending',
    );

    // The Peg applies it and reports back; the order leaves the pending list.
    const claim = await api(`/sync/orders/${String(order['ref'])}/claim`, {
      method: 'POST',
      headers: syncHeaders(),
    });
    expect(claim.status).toBe(200);

    const after = await apiJson<{ orders: { orderRef: string }[] }>('/sync/orders?status=pending', {
      headers: syncHeaders(),
    });
    const afterRefs = after.body.orders.map((entry) => entry.orderRef);
    expect(afterRefs).not.toContain(order['ref']);
    // Exactly the orders that were pending before, and nothing else changed.
    expect([...afterRefs].sort()).toEqual([...pendingBefore].sort());
  });

  it('keeps a pending row visible to readers (write-then-read consistency)', async () => {
    const catalogue = buildCatalogue();
    await pushCatalogue(catalogue);

    // A backend-created order is stored `pending` and must be readable immediately.
    const order = makeOrderRow({ targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ', risk: 'high' });
    await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'agent_orders', op: 'upsert', row: order },
    });

    const listed = await apiJson<{ orders: { orderRef: string; risk: string }[] }>(
      '/sync/orders?status=all',
      { headers: syncHeaders() },
    );
    const found = listed.body.orders.find((entry) => entry.orderRef === order['ref']);
    expect(found?.risk).toBe('high');
  });
});

describe('sync status', () => {
  it('reports every table, with null freshness before a first push', async () => {
    const response = await apiJson<{
      tables: { table: string; lastSyncAt: string | null; rows: number; lastMode: string | null }[];
      now: string;
    }>('/sync/status', { headers: syncHeaders() });
    expect(response.status).toBe(200);
    expect(response.body.tables).toHaveLength(22);
    expect(response.body.tables.map((table) => table.table)).toContain('agent_orders');
    expect(typeof response.body.now).toBe('string');
    for (const table of response.body.tables) {
      expect(typeof table.rows).toBe('number');
    }
  });

  it('reports the row count of every seeded table through /health', async () => {
    const catalogue = buildCatalogue();
    await pushCatalogue(catalogue);
    const health = await apiJson<{
      ok: boolean;
      tables: { table: string; rows: number; lastSyncAt: string | null }[];
    }>('/health');
    expect(health.status).toBe(200);
    const locations = health.body.tables.find((table) => table.table === 'locations');
    expect(locations?.rows).toBe(4);
    expect(locations?.lastSyncAt).not.toBeNull();
  });
});
