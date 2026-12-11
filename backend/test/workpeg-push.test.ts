/**
 * The tourist API's own rows must reach Workpeg in `workpeg` mode (the A2 defect).
 *
 * `TripService.appendRow` claimed in its comment that it persisted to Workpeg; it only wrote the
 * replica. In `local-seed` that is correct and stays correct (the replica is the only store). In
 * `workpeg` mode the operator never saw a tourist's trip in the Peg, which breaks the product.
 *
 * Two tests, one per mode, against the **real** `WorkpegWriterAdapter` and the **real** inbound
 * writer, with `fetch` faked: the assertion is the wire body Workpeg would receive.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createOutboundWriter, WorkpegWriterAdapter } from '../src/agents/adapters/writer';
import { readConfig } from '../src/env';
import { EventPublisher } from '../src/services/events';
import { ReplicaClient } from '../src/services/replica-client';
import { TripService } from '../src/services/trips/service';
import { WorkpegWriter as InboundWriter } from '../src/workpeg/writer';
import { replicaRows, resetReplica, testEnv } from './helpers';

interface SentBody {
  readonly data: Record<string, unknown>;
}

/** A fake inbound endpoint that records every body and answers 201. */
function fakeInbound(): {
  fetchImpl: typeof fetch;
  sent: { body: SentBody; key: string | null }[];
} {
  const sent: { body: SentBody; key: string | null }[] = [];
  const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? {});
    sent.push({
      body: JSON.parse(String(init?.body ?? '{}')) as SentBody,
      key: headers.get('idempotency-key'),
    });
    return new Response(JSON.stringify({ id: 'wp-row', business: 'biz', table: 'trips' }), {
      status: 201,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetchImpl, sent };
}

/** A writer over one inbound key per table, mirroring to Workpeg. */
function workpegWriter(fetchImpl: typeof fetch, keys: readonly string[]) {
  return new WorkpegWriterAdapter({
    replica: new ReplicaClient(testEnv.REPLICA),
    inbound: new InboundWriter({
      keys: new Map(keys.map((table) => [table, `wpin_${table}`])),
      fetchImpl,
      now: () => 0,
      sleep: async () => {},
    }),
    mirrorToWorkpeg: true,
  });
}

/** The body the route hands the service (the zod defaults applied: `channel: 'web'`, `pax: 2`). */
const REQUEST_BODY = {
  customer: { name: 'Sarah Miller', email: 'sarah@example.com' },
  text: '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000.',
  channel: 'web',
  pax: 2,
} as const;

function tripService(writer: WorkpegWriterAdapter): TripService {
  const replica = new ReplicaClient(testEnv.REPLICA);
  return new TripService({
    replica,
    events: new EventPublisher(testEnv.HUB),
    config: readConfig(testEnv),
    env: testEnv,
    writer,
  });
}

beforeEach(async () => {
  await resetReplica();
  // Every test drives the service directly; nothing here starts a run, so a stub orchestrator keeps
  // the assertions about the replica and the Peg only.
});

describe('a trip row reaches Workpeg when there is a Peg', () => {
  it('adds completed tourist accounts to the Peg CRM once, without private payment data', async () => {
    const inbound = fakeInbound();
    const service = tripService(workpegWriter(inbound.fetchImpl, ['customers']));
    const user = {
      accountRef: 'cus_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      email: 'tourist.account@example.com',
      fullName: 'Alex Tourist',
      country: 'FR',
      phone: '+33123456789',
      createdAt: '2026-12-01T10:00:00.000Z',
      onboardingCompleted: true,
    };

    await service.syncTouristCustomer(user);

    const customer = (await replicaRows('customers')).find((row) => row['ref'] === user.accountRef);
    expect(customer).toMatchObject({
      ref: user.accountRef,
      email: user.email,
      name: user.fullName,
      country: user.country,
      phone: user.phone,
      first_source: 'web',
    });
    const sentCustomer = inbound.sent.find((entry) => entry.body.data['ref'] === user.accountRef);
    expect(sentCustomer?.key).toBe(user.accountRef);
    expect(sentCustomer?.body.data).not.toHaveProperty('last4');

    // Login/callback retries find the existing customer instead of adding it twice.
    await service.syncTouristCustomer(user);
    expect(
      (await replicaRows('customers')).filter((row) => row['ref'] === user.accountRef),
    ).toHaveLength(1);
    expect(inbound.sent.filter((entry) => entry.body.data['ref'] === user.accountRef)).toHaveLength(
      1,
    );
  });

  it('does not add an account to the CRM before onboarding is complete', async () => {
    const inbound = fakeInbound();
    const service = tripService(workpegWriter(inbound.fetchImpl, ['customers']));

    await service.syncTouristCustomer({
      accountRef: 'cus_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      email: 'unfinished.account@example.com',
      fullName: 'Unfinished Tourist',
      country: 'FR',
      phone: null,
      createdAt: '2026-12-01T10:00:00.000Z',
      onboardingCompleted: false,
    });

    expect(
      (await replicaRows('customers')).some(
        (row) => row['email'] === 'unfinished.account@example.com',
      ),
    ).toBe(false);
    expect(inbound.sent).toHaveLength(0);
  });

  it('pushes the trips row it stored, with the row ref as the Idempotency-Key', async () => {
    const inbound = fakeInbound();
    const service = tripService(workpegWriter(inbound.fetchImpl, ['customers', 'trips']));

    const outcome = await service.requestTrip(REQUEST_BODY);

    const tripBody = inbound.sent.find((entry) => entry.body.data['ref'] === outcome.tripRef);
    expect(tripBody).toBeDefined();
    // The whole row travels: the Peg's table is the source of truth, so a partial row is useless.
    expect(tripBody?.body.data['title']).toContain('6 days in Rwanda');
    expect(tripBody?.body.data['pax']).toBe(2);
    expect(tripBody?.body.data['status']).toBe('draft');
    // Idempotent on `ref`: a retried request cannot create a second trip in the Peg.
    expect(tripBody?.key).toBe(outcome.tripRef);
  });

  it('keeps the local write when Workpeg refuses the row', async () => {
    // No inbound key for `trips`: the adapter reports `no_key` and the row must still exist locally,
    // because a tourist's request must never fail on a remote problem.
    const inbound = fakeInbound();
    const service = tripService(workpegWriter(inbound.fetchImpl, ['customers']));

    const outcome = await service.requestTrip(REQUEST_BODY);

    const replica = new ReplicaClient(testEnv.REPLICA);
    const stored = await replica.getRow('trips', outcome.tripRef);
    expect(stored).not.toBeNull();
    // Nothing was sent for `trips` (no key), and the request still succeeded.
    expect(inbound.sent.some((entry) => entry.body.data['ref'] === outcome.tripRef)).toBe(false);
  });

  it('does not re-push a row the Peg already holds (a synced write)', async () => {
    const inbound = fakeInbound();
    const service = tripService(workpegWriter(inbound.fetchImpl, ['customers', 'trips']));
    const outcome = await service.requestTrip(REQUEST_BODY);
    const sentBefore = inbound.sent.length;

    // The Peg is authoritative for a row it already has: an inbound write may only ADD, so pushing
    // a `synced` rewrite would duplicate it. `acceptQuote` rewrites rows this way.
    const replica = new ReplicaClient(testEnv.REPLICA);
    const trip = await replica.getRow('trips', outcome.tripRef);
    expect(trip).not.toBeNull();
    await service.appendRow('trips', { ...trip, title: 'Confirmed' }, { syncState: 'synced' });
    expect(inbound.sent.length).toBe(sentBefore);
  });
});

describe('a replica-only deployment pushes nothing', () => {
  it('local-seed mode has no outbound writer at all', async () => {
    const inbound = fakeInbound();
    // `createOutboundWriter` is the one factory that decides: `local-seed` ⇒ replica only.
    const writer = createOutboundWriter({
      env: { ...testEnv, DATA_MODE: 'local-seed' },
      config: readConfig({ ...testEnv, DATA_MODE: 'local-seed' }),
      replica: new ReplicaClient(testEnv.REPLICA),
      inboundKeys: new Map(),
    });
    const outcome = await writer.pushRow('trips', { ref: 'trp_01M3TC5ZZZZ000000000000000' });
    expect(outcome.status).toBe('local');
    expect(inbound.sent).toHaveLength(0);
  });

  it('workpeg mode builds a writer that would send', async () => {
    const inbound = fakeInbound();
    const writer = createOutboundWriter({
      env: { ...testEnv, DATA_MODE: 'workpeg' },
      config: readConfig({ ...testEnv, DATA_MODE: 'workpeg' }),
      replica: new ReplicaClient(testEnv.REPLICA),
      inboundKeys: new Map([['intake', 'wpin_intake']]),
      fetchImpl: inbound.fetchImpl,
    });
    // A tourist's trip must reach the Peg: as an intake row the operator applies.
    const outcome = await writer.pushRow('trips', {
      ref: 'trp_01M3TC5ZZZZ000000000000000',
      title: 'A trip from the tourist app',
    });
    expect(outcome.status).toBe('sent');
    expect(inbound.sent).toHaveLength(1);
    expect(inbound.sent[0]?.body.data['target']).toBe('trips');
    expect(inbound.sent[0]?.body.data['target_ref']).toBe('trp_01M3TC5ZZZZ000000000000000');
    expect(inbound.sent[0]?.key).toBe('trips:trp_01M3TC5ZZZZ000000000000000');
  });

  it('reports the reason when the table has no inbound key', async () => {
    const writer = createOutboundWriter({
      env: { ...testEnv, DATA_MODE: 'workpeg' },
      config: readConfig({ ...testEnv, DATA_MODE: 'workpeg' }),
      replica: new ReplicaClient(testEnv.REPLICA),
      inboundKeys: new Map(),
      fetchImpl: fakeInbound().fetchImpl,
    });
    const outcome = await writer.pushRow('accommodations', { ref: 'acc_x' });
    expect(outcome.status).toBe('failed');
    expect(outcome.reason).toBe('no_key');
  });
});

describe('deployed writer: single intake table', () => {
  function intakeWriter(inbound: ReturnType<typeof fakeInbound>) {
    return createOutboundWriter({
      env: { ...testEnv, DATA_MODE: 'workpeg' },
      config: readConfig({ ...testEnv, DATA_MODE: 'workpeg' }),
      replica: new ReplicaClient(testEnv.REPLICA),
      inboundKeys: new Map([['intake', 'wpin_intake']]),
      fetchImpl: inbound.fetchImpl,
    });
  }

  it('sends every row as an intake envelope, never to its own table', async () => {
    const inbound = fakeInbound();
    const row = { ref: 'inv_01INTAKE', number: 'INV-1', amount_cents: 12000, status: 'open' };
    const outcome = await intakeWriter(inbound).pushRow('invoices', row);

    expect(outcome.status).toBe('sent');
    expect(inbound.sent).toHaveLength(1);
    const data = inbound.sent[0]?.body.data ?? {};
    expect(data['target']).toBe('invoices');
    expect(data['target_ref']).toBe('inv_01INTAKE');
    expect(data['status']).toBe('new');
    expect(data['source']).toBe('backend');
    expect(JSON.parse(String(data['payload']))).toEqual(row);
    // The body is exactly `{ data }`: the key is for the intake table only, no table selector.
    expect(Object.keys(inbound.sent[0]?.body ?? {})).toEqual(['data']);
    expect(inbound.sent[0]?.key).toBe('invoices:inv_01INTAKE');
  });

  it('does not offer agent logs to the operator', async () => {
    const inbound = fakeInbound();
    const outcome = await intakeWriter(inbound).pushRow('agent_logs', { ref: 'log_1' });
    expect(outcome.status).toBe('local');
    expect(inbound.sent).toHaveLength(0);
  });
});
