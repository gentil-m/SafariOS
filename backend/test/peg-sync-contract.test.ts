/**
 * Peg ↔ backend sync contract (prompt.md §11, RESTE-A-FAIRE §2.1).
 *
 * The Peg cannot run in CI, so these tests pin the HTTP contract the Python pages implement:
 *  - Admin → `POST /sync/snapshot` (full table, Bearer auth)
 *  - Agent orders → claim, apply target via `POST /sync/delta`, then `POST /sync/order-result`
 */
import { describe, expect, it } from 'vitest';
import { buildCatalogue, makeOrderRow, pushCatalogue } from './fixtures';
import { api, apiJson, replicaRows, syncHeaders, TEST_SYNC_TOKEN } from './helpers';

describe('Peg snapshot push contract', () => {
  it('accepts a full table via Authorization Bearer (how Admin push_to_backend calls)', async () => {
    const catalogue = buildCatalogue();
    const bearer = { authorization: `Bearer ${TEST_SYNC_TOKEN}` };

    const response = await apiJson<{ ok: true; count: number; rejected: number }>(
      '/sync/snapshot',
      {
        method: 'POST',
        headers: bearer,
        json: { table: 'locations', rows: catalogue.locations },
      },
    );
    expect(response.status).toBe(200);
    expect(response.body.ok).toBe(true);
    expect(response.body.count).toBe(catalogue.locations.length);
    expect(response.body.rejected).toBe(0);

    const replica = await replicaRows('locations');
    expect(replica).toHaveLength(catalogue.locations.length);
  });
});

describe('agent_orders round trip (backend → Peg actions → replica)', () => {
  it('claim, target delta and order-result converge the replica', async () => {
    const catalogue = buildCatalogue();
    await pushCatalogue(catalogue);

    const vehicleRef = catalogue.refs.vehicle;
    const patch = { status: 'maintenance', notes: 'Peg applied this patch in the demo.' };

    const order = makeOrderRow({
      targetRef: vehicleRef,
      tableAlias: 'vehicles',
      patch,
      risk: 'low',
    });

    await apiJson('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'agent_orders', op: 'upsert', row: order },
    });

    const orderRef = String(order['ref']);
    const pending = await apiJson<{ orders: { orderRef: string }[] }>(
      '/sync/orders?status=pending',
      { headers: syncHeaders() },
    );
    expect(pending.body.orders.map((row) => row.orderRef)).toContain(orderRef);

    const claimed = await api(`/sync/orders/${orderRef}/claim`, {
      method: 'POST',
      headers: syncHeaders(),
      json: { session: 'operator-page' },
    });
    expect(claimed.status).toBe(200);

    const vehicleBefore = (await replicaRows('vehicles')).find((row) => row['ref'] === vehicleRef);
    expect(vehicleBefore?.['status']).not.toBe('maintenance');

    const updatedVehicle = {
      ...vehicleBefore,
      ...patch,
      updated_at: '2026-11-23T12:00:00.000Z',
    };
    const delta = await apiJson<{ ok: boolean }>('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table: 'vehicles', op: 'upsert', row: updatedVehicle },
    });
    expect(delta.status).toBe(200);

    const result = await apiJson<{ ok: boolean }>('/sync/order-result', {
      method: 'POST',
      headers: syncHeaders(),
      json: { orderRef, status: 'applied' },
    });
    expect(result.status).toBe(200);

    const vehicleAfter = (await replicaRows('vehicles')).find((row) => row['ref'] === vehicleRef);
    expect(vehicleAfter?.['status']).toBe('maintenance');
    expect(vehicleAfter?.['notes']).toBe(patch.notes);

    const orderRow = (await replicaRows('agent_orders')).find((row) => row['ref'] === orderRef);
    expect(orderRow?.['status']).toBe('applied');
  });
});
