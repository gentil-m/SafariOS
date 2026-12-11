/**
 * Peg ↔ backend sync contract (prompt.md §11, RESTE-A-FAIRE §2.1).
 *
 * The Peg cannot run in CI, so these tests pin the HTTP contract the Python pages implement:
 *  - Admin → `POST /sync/snapshot` (full table, Bearer auth)
 *  - Agent orders → claim, apply target via `POST /sync/delta`, then `POST /sync/order-result`
 */
import { newCustomerRef, newTripRef } from '@safarios/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { signSession } from '../src/services/auth/session';
import { buildCatalogue, makeOrderRow, pushCatalogue } from './fixtures';
import {
  api,
  apiJson,
  replicaRows,
  resetReplica,
  syncHeaders,
  TEST_SYNC_TOKEN,
  testEnv,
} from './helpers';
import { ensureAuthDbSchema } from './support/auth-db';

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

describe('Bidirectional sync (/sync/export, /sync/merge) & operator tourists directory', () => {
  beforeAll(async () => {
    await ensureAuthDbSchema(testEnv.AUTH_DB);
  });

  it('exports SafariOS trips & reconciles D1 tourist_accounts without wiping on merge', async () => {
    await resetReplica();
    const now = new Date().toISOString();
    const accountRef = newCustomerRef();
    const email = 'sync-tourist@example.com';

    await testEnv.AUTH_DB.prepare('DELETE FROM tourist_accounts WHERE account_ref = ?')
      .bind(accountRef)
      .run();
    await testEnv.AUTH_DB.prepare(
      `INSERT INTO tourist_accounts (
        account_ref, email_normalized, email, password_hash, full_name, country_code,
        city, phone, preferred_language, onboarding_completed_at, offer_tier, created_at, updated_at
      ) VALUES (?, ?, ?, 'hash', 'Aline Mukamana', 'RW', 'Kigali', '+250788000111', 'fr', ?, 'premium', ?, ?)`,
    )
      .bind(accountRef, email, email, now, now, now)
      .run();

    // 1. Tourist submits a trip request in SafariOS.
    const created = await apiJson<{ tripRef: string; tripToken: string }>('/api/trips/request', {
      method: 'POST',
      json: {
        channel: 'web',
        text: '3-day Volcanoes gorilla trek from Kigali for 2 travellers',
        pax: 2,
        customer: { name: 'Aline Mukamana', email, country: 'RW' },
      },
    });
    expect(created.status).toBe(201);
    const tripRef = created.body.tripRef;

    // 2. Workpeg Peg pulls GET /sync/export?tables=customers,trips&includeSeed=false
    const exported = await apiJson<{
      tables: Record<string, Record<string, unknown>[]>;
      counts: Record<string, number>;
      reconciledTourists: number;
    }>('/sync/export?tables=customers,trips&includeSeed=false', {
      headers: { authorization: `Bearer ${TEST_SYNC_TOKEN}` },
    });
    expect(exported.status).toBe(200);
    expect(exported.body.tables['trips']?.some((t) => t['ref'] === tripRef)).toBe(true);
    expect(exported.body.tables['customers']?.some((c) => c['email'] === email)).toBe(true);

    // The Peg's realtime poll uses onlyPending=true; it must answer 200 and include the new trip.
    const pending = await apiJson<{ tables: Record<string, Record<string, unknown>[]> }>(
      '/sync/export?tables=customers,trips&includeSeed=false&onlyPending=true',
      { headers: { authorization: `Bearer ${TEST_SYNC_TOKEN}` } },
    );
    expect(pending.status).toBe(200);
    expect(pending.body.tables['trips']?.some((t) => t['ref'] === tripRef)).toBe(true);

    // 3. Workpeg Peg merges a phone trip via POST /sync/merge (including empty-string optional
    //    fields as Workpeg UI forms emit them) — must NOT delete the SafariOS trip!
    const phoneTripRef = newTripRef();
    const merged = await apiJson<{ ok: true; merged: number; skippedOlder: number; total: number }>(
      '/sync/merge',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${TEST_SYNC_TOKEN}` },
        json: {
          table: 'trips',
          rows: [
            {
              ref: phoneTripRef,
              created_at: now,
              updated_at: now,
              source: 'operator',
              customer_ref: accountRef,
              title: 'Phone booking: Akagera day safari',
              status: 'draft',
              start_date: '2026-12-20',
              end_date: '',
              pax: 4,
              budget_usd: 120000,
              channel: 'phone',
              request_text: 'Called office directly',
              itinerary_json: '',
              current_quote_ref: '',
              flight_number: '',
              arrival_at: '',
            },
          ],
        },
      },
    );
    expect(merged.status).toBe(200);
    expect(merged.body.merged).toBe(1);

    const allTrips = await replicaRows('trips');
    expect(allTrips.some((t) => t['ref'] === tripRef)).toBe(true);
    expect(allTrips.some((t) => t['ref'] === phoneTripRef)).toBe(true);

    // 4. Operator workspace lists tourists, enriched trips, and sync status.
    const adminRef = 'opr_sync_admin_1';
    await testEnv.AUTH_DB.prepare('DELETE FROM operator_accounts WHERE operator_ref = ?')
      .bind(adminRef)
      .run();
    await testEnv.AUTH_DB.prepare(
      `INSERT INTO operator_accounts (
        operator_ref, email_normalized, email, full_name, role, status, password_hash, created_at, updated_at
      ) VALUES (?, 'sync-admin@safarios.test', 'sync-admin@safarios.test', 'Sync Admin', 'admin', 'active', 'hash', ?, ?)`,
    )
      .bind(adminRef, now, now)
      .run();
    const opJwt = await signSession(testEnv.AUTH_JWT_SECRET ?? '', {
      sub: adminRef,
      email: 'sync-admin@safarios.test',
      accountType: 'operator',
      role: 'admin',
    });

    const touristsRes = await apiJson<{
      tourists: { customerRef: string; email: string | null; tripsCount: number }[];
    }>('/api/operator/tourists', {
      headers: { authorization: `Bearer ${opJwt}` },
    });
    expect(touristsRes.status).toBe(200);
    expect(touristsRes.body.tourists.some((t) => t.email === email)).toBe(true);

    const tripsRes = await apiJson<{
      trips: { tripRef: string; customerName: string; customerEmail: string | null }[];
    }>('/api/operator/trips', {
      headers: { authorization: `Bearer ${opJwt}` },
    });
    expect(tripsRes.status).toBe(200);
    const foundTrip = tripsRes.body.trips.find((t) => t.tripRef === tripRef);
    expect(foundTrip?.customerName).toBe('Aline Mukamana');
    expect(foundTrip?.customerEmail).toBe(email);

    const syncStatusRes = await apiJson<{
      dataMode: string;
      syncTokenConfigured: boolean;
      d1TouristAccountsCount: number;
      tables: { table: string; rows: number; pendingRows: number }[];
    }>('/api/operator/sync-status', {
      headers: { authorization: `Bearer ${opJwt}` },
    });
    expect(syncStatusRes.status).toBe(200);
    expect(syncStatusRes.body.syncTokenConfigured).toBe(true);
    expect(syncStatusRes.body.d1TouristAccountsCount).toBeGreaterThanOrEqual(1);

    // 5. Workpeg Peg acknowledges pulled refs via POST /sync/ack — pendingRows drops to 0.
    const tripsBeforeAck = syncStatusRes.body.tables.find((t) => t.table === 'trips');
    expect(tripsBeforeAck?.pendingRows).toBeGreaterThanOrEqual(1);

    const ackRes = await apiJson<{ ok: true; acked: number }>('/sync/ack', {
      method: 'POST',
      headers: { authorization: `Bearer ${TEST_SYNC_TOKEN}` },
      json: { tables: { trips: [tripRef] } },
    });
    expect(ackRes.status).toBe(200);
    expect(ackRes.body.acked).toBe(1);

    const syncStatusAfterAck = await apiJson<{
      tables: { table: string; rows: number; pendingRows: number }[];
    }>('/api/operator/sync-status', {
      headers: { authorization: `Bearer ${opJwt}` },
    });
    const tripsAfterAck = syncStatusAfterAck.body.tables.find((t) => t.table === 'trips');
    expect(tripsAfterAck?.pendingRows).toBe(0);

    // 6. GET /sync/db-overview exposes both real ReplicaDO rows and D1 database tables directly to Workpeg.
    const overviewRes = await apiJson<{
      replica: { trips: Record<string, unknown>[]; customers: Record<string, unknown>[] };
      db: { tourist_accounts: Record<string, unknown>[] };
      summary: { trips: number; touristAccounts: number };
    }>('/sync/db-overview', {
      headers: { authorization: `Bearer ${TEST_SYNC_TOKEN}` },
    });
    expect(overviewRes.status).toBe(200);
    expect(overviewRes.body.replica.trips.some((t) => t['ref'] === tripRef)).toBe(true);
    expect(overviewRes.body.replica.trips.every((t) => t['source'] !== 'seed')).toBe(true);
    expect(overviewRes.body.db.tourist_accounts.some((a) => a['email'] === email)).toBe(true);
    expect(overviewRes.body.summary.trips).toBeGreaterThanOrEqual(1);

    // 7. Web Admin operator JWT is accepted on /ws?room=operator for real-time updates.
    const wsRes = await api(`/ws?room=operator&token=${encodeURIComponent(opJwt)}`, {
      headers: { upgrade: 'websocket' },
    });
    expect(wsRes.status).toBe(101);
    wsRes.webSocket?.accept();
    wsRes.webSocket?.close();
  });
});
