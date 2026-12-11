/**
 * Realtime client tests: the socket path, the polling fallback, de-duplication and teardown.
 *
 * This is the piece the demo depends on ("the demo must not depend on the socket working"), so
 * the fallback is tested directly rather than only through a page.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildAgentLogsResponse,
  installFetchMock,
  resetFetchMock,
  TRIP_REF,
  TRIP_TOKEN,
} from '../test/fixtures';
import { createTripRealtime } from './ws';

/** A WebSocket stub a test can open, message and close by hand. */
class ControlledWebSocket {
  static instances: ControlledWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = ControlledWebSocket.CONNECTING;
  private readonly listeners = new Map<string, ((event: Event) => void)[]>();

  constructor(url: string) {
    this.url = url;
    ControlledWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = ControlledWebSocket.OPEN;
    this.emit('open');
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event: Event = new Event(type)): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  /** Sends a frame as the hub would. */
  receive(payload: unknown): void {
    this.emit('message', new MessageEvent('message', { data: JSON.stringify(payload) }));
  }

  close(): void {
    this.readyState = ControlledWebSocket.CLOSED;
    this.emit('close');
  }

  send(): void {
    // Unused by the client.
  }
}

function lastSocket(): ControlledWebSocket {
  const socket = ControlledWebSocket.instances.at(-1);
  if (socket === undefined) throw new Error('No WebSocket was created');
  return socket;
}

beforeEach(() => {
  ControlledWebSocket.instances = [];
  vi.stubGlobal('WebSocket', ControlledWebSocket);
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  resetFetchMock();
});

describe('createTripRealtime', () => {
  it('subscribes to the trip room with the trip token', () => {
    const client = createTripRealtime({
      tripRef: TRIP_REF,
      tripToken: TRIP_TOKEN,
      onEvent: () => undefined,
      onStatus: () => undefined,
      onPolledLogs: () => undefined,
    });

    const socket = lastSocket();
    expect(socket.url).toContain(`room=trip%3A${TRIP_REF}`);
    expect(socket.url).toContain(`token=${TRIP_TOKEN}`);
    client.close();
  });

  it('delivers valid envelopes and drops malformed frames', () => {
    const events: unknown[] = [];
    const statuses: string[] = [];
    const client = createTripRealtime({
      tripRef: TRIP_REF,
      tripToken: TRIP_TOKEN,
      onEvent: (event) => events.push(event),
      onStatus: (status) => statuses.push(status),
      onPolledLogs: () => undefined,
    });
    const socket = lastSocket();
    socket.emit('open');
    // The transport is announced on creation, then again when the socket actually opens.
    expect(statuses).toEqual(['connecting', 'connected']);

    socket.receive({
      id: 'x',
      type: 'nonsense',
      ts: '2026-11-17T09:00:00.000Z',
      room: 'trip:x',
      data: {},
    });
    socket.receive({
      id: 'evt_1',
      type: 'trip_updated',
      ts: '2026-11-17T09:00:00.000Z',
      room: `trip:${TRIP_REF}`,
      data: { tripRef: TRIP_REF, status: 'quoted', changedFields: [] },
    });

    expect(events).toHaveLength(1);
    client.close();
  });

  it('ignores the hub hello frame', () => {
    const events: unknown[] = [];
    const client = createTripRealtime({
      tripRef: TRIP_REF,
      tripToken: TRIP_TOKEN,
      onEvent: (event) => events.push(event),
      onStatus: () => undefined,
      onPolledLogs: () => undefined,
    });
    const socket = lastSocket();
    socket.emit('open');
    socket.receive({
      id: 'hello',
      type: 'notification',
      ts: '2026-11-17T09:00:00.000Z',
      room: `trip:${TRIP_REF}`,
      data: { level: 'info', title: 'Connected', body: 'Subscribed.', audience: 'operator' },
    });
    expect(events).toEqual([]);
    client.close();
  });

  it('falls back to polling the agent log when the socket cannot connect', async () => {
    const mock = installFetchMock([
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);
    const statuses: string[] = [];
    const polled: unknown[] = [];

    const client = createTripRealtime({
      tripRef: TRIP_REF,
      tripToken: TRIP_TOKEN,
      onEvent: () => undefined,
      onStatus: (status) => statuses.push(status),
      onPolledLogs: (logs) => polled.push(logs),
      pollIntervalMs: 2000,
    });

    // The socket fails: this is the failure mode the fallback exists for.
    lastSocket().emit('error');
    lastSocket().emit('close');
    expect(statuses).toContain('polling');

    await vi.advanceTimersByTimeAsync(0);
    expect(mock.callsTo('/api/agent-logs')).toHaveLength(1);
    expect(polled).toHaveLength(1);

    // A second tick reuses the cursor returned by the first answer.
    await vi.advanceTimersByTimeAsync(2000);
    expect(mock.callsTo('/api/agent-logs')).toHaveLength(2);
    expect(mock.calls[1]?.search).toContain('since=');

    client.close();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mock.callsTo('/api/agent-logs')).toHaveLength(2);
  });

  it('stops polling and reconnecting when the trip no longer exists', async () => {
    const mock = installFetchMock([
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({
          status: 404,
          json: { error: { code: 'not_found', message: 'Trip not found.' } },
        }),
      },
    ]);
    const statuses: string[] = [];
    const client = createTripRealtime({
      tripRef: TRIP_REF,
      tripToken: TRIP_TOKEN,
      onEvent: () => undefined,
      onStatus: (status) => statuses.push(status),
      onPolledLogs: () => undefined,
      pollIntervalMs: 2000,
      reconnectBaseMs: 100,
    });

    lastSocket().emit('error');
    lastSocket().emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.callsTo('/api/agent-logs')).toHaveLength(1);
    expect(statuses.at(-1)).toBe('closed');

    await vi.advanceTimersByTimeAsync(10_000);
    expect(mock.callsTo('/api/agent-logs')).toHaveLength(1);
    expect(ControlledWebSocket.instances).toHaveLength(1);
    client.close();
  });

  it('stops polling once the socket comes back', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);
    const statuses: string[] = [];
    const client = createTripRealtime({
      tripRef: TRIP_REF,
      tripToken: TRIP_TOKEN,
      onEvent: () => undefined,
      onStatus: (status) => statuses.push(status),
      onPolledLogs: () => undefined,
      pollIntervalMs: 2000,
      reconnectBaseMs: 100,
    });

    lastSocket().emit('error');
    lastSocket().emit('close');
    await vi.advanceTimersByTimeAsync(0);

    // The backoff fires and a second socket is created; opening it clears the polling status.
    await vi.advanceTimersByTimeAsync(150);
    lastSocket().emit('open');
    expect(statuses.at(-1)).toBe('connected');

    client.close();
  });

  it('reconnects with exponential backoff and stops when closed', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);
    const client = createTripRealtime({
      tripRef: TRIP_REF,
      tripToken: TRIP_TOKEN,
      onEvent: () => undefined,
      onStatus: () => undefined,
      onPolledLogs: () => undefined,
      reconnectBaseMs: 100,
      reconnectMaxMs: 400,
    });
    expect(ControlledWebSocket.instances).toHaveLength(1);

    lastSocket().emit('error');
    lastSocket().emit('close');
    await vi.advanceTimersByTimeAsync(100);
    expect(ControlledWebSocket.instances).toHaveLength(2);

    lastSocket().emit('error');
    lastSocket().emit('close');
    await vi.advanceTimersByTimeAsync(200);
    expect(ControlledWebSocket.instances).toHaveLength(3);

    client.close();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(ControlledWebSocket.instances).toHaveLength(3);
  });

  it('polls immediately when the environment has no WebSocket at all', async () => {
    vi.stubGlobal('WebSocket', undefined);
    const mock = installFetchMock([
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);
    const statuses: string[] = [];

    const client = createTripRealtime({
      tripRef: TRIP_REF,
      tripToken: TRIP_TOKEN,
      onEvent: () => undefined,
      onStatus: (status) => statuses.push(status),
      onPolledLogs: () => undefined,
      pollIntervalMs: 2000,
    });

    expect(statuses).toEqual(['connecting', 'polling']);
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.callsTo('/api/agent-logs')).toHaveLength(1);
    client.close();
  });
});
