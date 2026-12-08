/**
 * RealtimeHub: rooms, broadcasting and the hibernation contract.
 *
 * Sockets are opened through the Worker (`GET /ws`), because authorisation lives there: the
 * operator room needs the sync token and a trip room needs that trip's own token.
 *
 * A room is not quiet: creating a trip starts an orchestrator run, which publishes `agent_log`
 * frames into the operator room and the trip room. So the harness subscribes once, buffers every
 * frame, and the tests wait for the frame they care about by predicate — asserting on "the next
 * frame" would be asserting on whatever the orchestrator happened to emit first.
 */

import { type EventEnvelope, makeEvent, OPERATOR_ROOM } from '@safarios/shared';
import { beforeEach, describe, expect, it } from 'vitest';
import { api, apiJson, hubStub, resetReplica, TEST_SYNC_TOKEN } from './helpers';

interface SocketHarness {
  readonly socket: WebSocket;
  /** Every frame received so far, oldest first. */
  frames(): readonly EventEnvelope[];
  /** Resolves with the first frame matching `predicate` (already received or still to come). */
  waitFor(predicate: (event: EventEnvelope) => boolean, timeoutMs?: number): Promise<EventEnvelope>;
  close(): void;
}

/** Opens a socket through the Worker and buffers its frames. */
async function openSocket(params: { room: string; token: string }): Promise<SocketHarness> {
  const response = await api(
    `/ws?room=${encodeURIComponent(params.room)}&token=${encodeURIComponent(params.token)}`,
    { headers: { Upgrade: 'websocket' } },
  );
  if (response.status !== 101) {
    throw new Error(`upgrade failed with ${String(response.status)}: ${await response.text()}`);
  }
  const socket = response.webSocket;
  if (socket === null) throw new Error('no websocket on a 101 response');

  const received: EventEnvelope[] = [];
  const waiters: {
    predicate: (event: EventEnvelope) => boolean;
    resolve: (event: EventEnvelope) => void;
  }[] = [];

  socket.accept();
  const helloReceived = new Promise<void>((resolve) => {
    socket.addEventListener('message', () => resolve(), { once: true });
  });
  socket.addEventListener('message', (event) => {
    const parsed = JSON.parse(String(event.data)) as EventEnvelope;
    received.push(parsed);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (waiter !== undefined && waiter.predicate(parsed)) {
        waiters.splice(index, 1);
        waiter.resolve(parsed);
      }
    }
  });

  // Wait for the hello frame so every test starts from a known, empty buffer.
  await helloReceived;

  return {
    socket,
    frames: () => received,
    waitFor(predicate, timeoutMs = 3000) {
      const already = received.find(predicate);
      if (already !== undefined) return Promise.resolve(already);
      return new Promise<EventEnvelope>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `timed out; received ${String(received.length)} frame(s): ${received
                .map((frame) => frame.type)
                .join(',')}`,
            ),
          );
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: (event) => {
            clearTimeout(timer);
            resolve(event);
          },
        });
      });
    },
    close() {
      try {
        socket.close();
      } catch {
        // Already closed.
      }
    },
  };
}

/** Publishes a frame into the hub, the way any producer in the Worker does. */
async function publish(event: EventEnvelope): Promise<void> {
  const response = await hubStub().fetch('https://do.internal/publish', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ event }),
  });
  expect(response.status).toBe(200);
}

/** Creates a trip and returns its ref and token. */
async function createTrip(label: string): Promise<{ tripRef: string; tripToken: string }> {
  const response = await apiJson<{ tripRef: string; tripToken: string }>('/api/trips/request', {
    method: 'POST',
    json: { customer: { name: label, email: `${label}@example.com` }, text: 'Gorillas and Kivu.' },
  });
  expect(response.status).toBe(201);
  return response.body;
}

function byId(id: string): (event: EventEnvelope) => boolean {
  return (event) => event.id === id;
}

beforeEach(async () => {
  await resetReplica();
});

describe('hub rooms', () => {
  it('greets a new socket with a hello frame naming the room', async () => {
    const harness = await openSocket({ room: OPERATOR_ROOM, token: TEST_SYNC_TOKEN });
    const hello = await harness.waitFor((event) => event.type === 'notification');
    expect(hello.room).toBe(OPERATOR_ROOM);
    expect(hello.id).toBe('hello');
    harness.close();
  });

  it('delivers a published event to the room it targets', async () => {
    const harness = await openSocket({ room: OPERATOR_ROOM, token: TEST_SYNC_TOKEN });

    await publish(
      makeEvent({
        id: 'evt_test_1',
        ts: '2026-11-17T10:00:00.000Z',
        room: OPERATOR_ROOM,
        type: 'sync_status',
        data: { table: 'trips', mode: 'delta', rows: 3, ok: true, error: null },
      }),
    );

    const received = await harness.waitFor(byId('evt_test_1'));
    expect(received.type).toBe('sync_status');
    expect(received.room).toBe(OPERATOR_ROOM);
    harness.close();
  });

  it('delivers a trip event to both the trip room and the operator room', async () => {
    const trip = await createTrip('ws-trip');
    const operator = await openSocket({ room: OPERATOR_ROOM, token: TEST_SYNC_TOKEN });
    const tripSocket = await openSocket({ room: `trip:${trip.tripRef}`, token: trip.tripToken });

    await publish(
      makeEvent({
        id: 'evt_test_2',
        ts: '2026-11-17T10:00:00.000Z',
        room: `trip:${trip.tripRef}`,
        type: 'incident_opened',
        data: {
          tripRef: trip.tripRef,
          incidentRef: 'inc_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
          type: 'flight_delay',
          status: 'open',
          summary: 'Flight delayed by 4 h.',
        },
      }),
    );

    expect((await operator.waitFor(byId('evt_test_2'))).type).toBe('incident_opened');
    const toTrip = await tripSocket.waitFor(byId('evt_test_2'));
    expect(toTrip.room).toBe(`trip:${trip.tripRef}`);
    operator.close();
    tripSocket.close();
  });

  it('does not deliver an operator-only event to a trip socket', async () => {
    const trip = await createTrip('ws-isolation');
    const tripSocket = await openSocket({ room: `trip:${trip.tripRef}`, token: trip.tripToken });

    await publish(
      makeEvent({
        id: 'evt_operator_only',
        ts: '2026-11-17T10:00:00.000Z',
        room: OPERATOR_ROOM,
        type: 'notification',
        data: { level: 'info', title: 'Operator only', body: 'internal', audience: 'operator' },
      }),
    );

    // The trip socket sees its own run's agent logs, but never the operator-only frame.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(tripSocket.frames().map((frame) => frame.id)).not.toContain('evt_operator_only');
    const rooms = new Set(tripSocket.frames().map((frame) => frame.room));
    expect(rooms.has(OPERATOR_ROOM)).toBe(false);
    tripSocket.close();
  });

  it('does not deliver one trip event to another trip room', async () => {
    const first = await createTrip('ws-a');
    const second = await createTrip('ws-b');
    const firstSocket = await openSocket({ room: `trip:${first.tripRef}`, token: first.tripToken });
    const secondSocket = await openSocket({
      room: `trip:${second.tripRef}`,
      token: second.tripToken,
    });

    await publish(
      makeEvent({
        id: 'evt_other_trip',
        ts: '2026-11-17T10:00:00.000Z',
        room: `trip:${first.tripRef}`,
        type: 'notification',
        data: {
          level: 'info',
          title: 'First trip only',
          body: 'not for the second trip',
          audience: 'tourist',
          tripRef: first.tripRef,
        },
      }),
    );

    expect((await firstSocket.waitFor(byId('evt_other_trip'))).id).toBe('evt_other_trip');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(secondSocket.frames().map((frame) => frame.id)).not.toContain('evt_other_trip');
    firstSocket.close();
    secondSocket.close();
  });

  it('broadcasts to every socket of the same room', async () => {
    const a = await openSocket({ room: OPERATOR_ROOM, token: TEST_SYNC_TOKEN });
    const b = await openSocket({ room: OPERATOR_ROOM, token: TEST_SYNC_TOKEN });

    await publish(
      makeEvent({
        id: 'evt_broadcast',
        ts: '2026-11-17T10:00:00.000Z',
        room: OPERATOR_ROOM,
        type: 'order_created',
        data: {
          orderRef: 'ord_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
          runId: 'run_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
          agent: 'trip_monitor',
          tableAlias: 'trips',
          targetRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
          op: 'update',
          risk: 'low',
          status: 'pending',
          reason: null,
        },
      }),
    );

    expect((await a.waitFor(byId('evt_broadcast'))).type).toBe('order_created');
    expect((await b.waitFor(byId('evt_broadcast'))).type).toBe('order_created');
    a.close();
    b.close();
  });

  it('reports sockets per room', async () => {
    const harness = await openSocket({ room: OPERATOR_ROOM, token: TEST_SYNC_TOKEN });
    const response = await hubStub().fetch('https://do.internal/stats');
    const stats = (await response.json()) as {
      rooms: { room: string; sockets: number }[];
      total: number;
    };
    expect(stats.total).toBeGreaterThanOrEqual(1);
    expect(stats.rooms.find((room) => room.room === OPERATOR_ROOM)?.sockets).toBeGreaterThanOrEqual(
      1,
    );
    harness.close();
  });

  it('answers a ping so a client can prove the socket is alive', async () => {
    const harness = await openSocket({ room: OPERATOR_ROOM, token: TEST_SYNC_TOKEN });
    // The hello frame is already buffered by `openSocket`, so the next raw frame is the pong
    // (which is a bare control frame, not an event envelope).
    const pong = new Promise<string>((resolve) => {
      harness.socket.addEventListener('message', (event) => resolve(String(event.data)), {
        once: true,
      });
      harness.socket.send(JSON.stringify({ type: 'ping' }));
    });
    expect(JSON.parse(await pong)).toMatchObject({ type: 'pong' });
    harness.close();
  });

  it('rejects an upgrade to a room that is not operator or a trip', async () => {
    const response = await hubStub().fetch('https://do.internal/?room=not-a-room', {
      headers: { Upgrade: 'websocket' },
    });
    expect(response.status).toBe(400);
  });
});

describe('/ws authorisation in the Worker', () => {
  it('refuses the operator room with a wrong sync token', async () => {
    const response = await apiJson<{ error: { code: string } }>(
      '/ws?room=operator&token=wrong-token-value',
      { headers: { Upgrade: 'websocket' } },
    );
    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe('forbidden');
  });

  it('refuses the operator room with no token at all', async () => {
    const response = await api('/ws?room=operator&token=', {
      headers: { Upgrade: 'websocket' },
    });
    expect(response.status).toBe(422);
  });

  it('refuses a trip room whose token is wrong', async () => {
    const trip = await createTrip('ws-badtoken');
    const response = await apiJson<{ error: { code: string } }>(
      `/ws?room=trip:${trip.tripRef}&token=${'x'.repeat(43)}`,
      { headers: { Upgrade: 'websocket' } },
    );
    expect(response.status).toBe(403);
  });

  it('refuses a room that is neither operator nor a trip', async () => {
    const response = await apiJson<{ error: { code: string } }>('/ws?room=public&token=x', {
      headers: { Upgrade: 'websocket' },
    });
    expect(response.status).toBe(422);
  });

  it('accepts a trip room with the right token', async () => {
    const trip = await createTrip('ws-goodtoken');
    const response = await api(
      `/ws?room=trip:${trip.tripRef}&token=${encodeURIComponent(trip.tripToken)}`,
      { headers: { Upgrade: 'websocket' } },
    );
    expect(response.status).toBe(101);
    response.webSocket?.accept();
    response.webSocket?.close();
  });

  it('upgrades when the browser sends an Origin, instead of failing on frozen headers', async () => {
    const response = await api(`/ws?room=operator&token=${TEST_SYNC_TOKEN}`, {
      headers: { Upgrade: 'websocket', Origin: 'http://localhost:5173' },
    });
    expect(response.status).toBe(101);
    response.webSocket?.accept();
    response.webSocket?.close();
  });
});
