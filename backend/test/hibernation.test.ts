/**
 * Hibernation: a WebSocket survives a Durable Object eviction.
 *
 * This lives in its own file because `evictDurableObject` waits for in-flight requests to drain,
 * including sockets other tests in the same file left open. One file, one socket, one eviction —
 * and the assertion is the property the Hibernation API exists for: the object's in-memory state
 * is gone, the socket is still open, and a broadcast still reaches it.
 */
import { evictDurableObject } from 'cloudflare:test';
import { type EventEnvelope, makeEvent, OPERATOR_ROOM } from '@safarios/shared';
import { describe, expect, it, vi } from 'vitest';
import { api, hubStub, TEST_SYNC_TOKEN } from './helpers';

describe('WebSocket hibernation', () => {
  it('keeps the socket open across an eviction and still delivers a broadcast', async () => {
    const response = await api(`/ws?room=operator&token=${TEST_SYNC_TOKEN}`, {
      headers: { Upgrade: 'websocket' },
    });
    expect(response.status).toBe(101);
    const socket = response.webSocket;
    if (socket === null) throw new Error('no websocket on a 101 response');

    const frames: EventEnvelope[] = [];
    let closed: number | null = null;
    socket.accept();
    socket.addEventListener('message', (event) => {
      frames.push(JSON.parse(String(event.data)) as EventEnvelope);
    });
    socket.addEventListener('close', (event) => {
      closed = event.code;
    });

    // Wait for the hello frame, proving the socket is live before the eviction.
    await vi.waitFor(() => {
      expect(frames.length).toBeGreaterThanOrEqual(1);
    });
    expect(frames[0]?.id).toBe('hello');

    expect(socket.readyState).toBe(WebSocket.OPEN);
    await evictDurableObject(hubStub());
    // The object was torn down; the socket is not the object's memory, so it stays open.
    expect(closed).toBeNull();
    expect(socket.readyState).toBe(WebSocket.OPEN);

    const publish = await hubStub().fetch('https://do.internal/publish', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        event: makeEvent({
          id: 'evt_after_eviction',
          ts: '2026-11-17T10:00:00.000Z',
          room: OPERATOR_ROOM,
          type: 'notification',
          data: {
            level: 'info',
            title: 'After eviction',
            body: 'The hub woke up for this broadcast.',
            audience: 'operator',
          },
        }),
      }),
    });
    expect(publish.status).toBe(200);

    await vi.waitFor(() => {
      expect(frames.map((frame) => frame.id)).toContain('evt_after_eviction');
    });
    socket.close();
  }, 20_000);
});
