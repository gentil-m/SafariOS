/**
 * RealtimeHub — WebSocket rooms with the Hibernation API (prompt.md §11, R5).
 *
 * One instance for the business (`idFromName('hub')`). Rooms are plain tags on the WebSocket
 * (`operator` or `trip:<ref>`), so a broadcast wakes only the connections of the target room and
 * an idle hub costs no duration: hibernated sockets live in the Durable Object's memory-free
 * state and `webSocketMessage` resumes the object only when a client actually sends something.
 *
 * Replay policy: none. A client that reconnects resyncs over REST (`GET /api/trips/:ref`,
 * `GET /api/agent-logs?since=`), which is why the hub never stores events.
 */
import type { EventEnvelope, Room } from '@safarios/shared';
import { OPERATOR_ROOM } from '@safarios/shared';
import { callDo, INTERNAL_ORIGIN } from '../lib/http';

export const HUB_ROUTES = {
  publish: '/publish',
  stats: '/stats',
  broadcast: '/broadcast',
} as const;

interface PublishPayload {
  readonly event: EventEnvelope;
}

interface StatsPayload {
  readonly rooms: { room: string; sockets: number }[];
  readonly total: number;
}

export class RealtimeHub implements DurableObject {
  private readonly ctx: DurableObjectState;

  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Public WebSocket upgrade. Authentication happens in the Worker before we get here.
    if (request.headers.get('Upgrade')?.toLowerCase() === 'websocket') {
      return this.accept(url);
    }

    switch (url.pathname) {
      case HUB_ROUTES.publish: {
        const payload = (await request.json()) as PublishPayload;
        this.publish(payload.event);
        return Response.json({ ok: true });
      }
      case HUB_ROUTES.stats:
        return Response.json(this.stats());
      default:
        return Response.json({ error: 'Unknown hub route.' }, { status: 404 });
    }
  }

  /** Upgrades the socket and tags it with its room, so hibernation keeps the subscription. */
  private accept(url: URL): Response {
    const room = this.roomFrom(url);
    if (room === null) {
      return Response.json({ error: 'Missing or invalid room.' }, { status: 400 });
    }
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [room]);
    // A short hello lets a client confirm the subscription without a round trip to REST.
    server.send(
      JSON.stringify({
        id: 'hello',
        type: 'notification',
        ts: new Date().toISOString(),
        room,
        data: {
          level: 'info',
          title: 'Connected',
          body: `Subscribed to ${room}.`,
          audience: 'operator',
        },
      }),
    );
    return new Response(null, { status: 101, webSocket: client });
  }

  private roomFrom(url: URL): Room | null {
    const room = url.searchParams.get('room');
    if (room === null || room === '') return null;
    if (room === OPERATOR_ROOM) return OPERATOR_ROOM;
    if (/^trip:[a-z]{3}_[0-9A-HJKMNP-TV-Z]{26}$/.test(room)) return room as Room;
    return null;
  }

  /** Sends one envelope to every socket of the event's room, and to the operator room. */
  private publish(event: EventEnvelope): void {
    const rooms = event.room === OPERATOR_ROOM ? [OPERATOR_ROOM] : [event.room, OPERATOR_ROOM];
    const payload = JSON.stringify(event);
    for (const room of rooms) {
      for (const socket of this.ctx.getWebSockets(room)) {
        try {
          socket.send(payload);
        } catch {
          // A dead socket is closed by the runtime; one failure must not stop the broadcast.
        }
      }
    }
  }

  private stats(): StatsPayload {
    const rooms = new Map<string, number>();
    const sockets = this.ctx.getWebSockets();
    for (const socket of sockets) {
      for (const tag of this.ctx.getTags(socket)) {
        rooms.set(tag, (rooms.get(tag) ?? 0) + 1);
      }
    }
    return {
      rooms: [...rooms.entries()].map(([room, count]) => ({ room, sockets: count })),
      total: sockets.length,
    };
  }

  /* Hibernation lifecycle ------------------------------------------------- */

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // Clients may send `{"type":"ping"}`; anything else is ignored (the hub is push-only).
    if (typeof message === 'string' && message.includes('ping')) {
      ws.send(JSON.stringify({ type: 'pong', ts: new Date().toISOString() }));
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // Already closed by the peer.
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, 'Socket error');
    } catch {
      // Already closed.
    }
  }
}

/** Typed access to the single hub instance. */
export class HubClient {
  private readonly stub: DurableObjectStub;

  constructor(namespace: DurableObjectNamespace) {
    this.stub = namespace.get(namespace.idFromName('hub'));
  }

  async publish(event: EventEnvelope): Promise<void> {
    await callDo<{ ok: true }>(this.stub, HUB_ROUTES.publish, { event });
  }

  async stats(): Promise<StatsPayload> {
    return callDo<StatsPayload>(this.stub, HUB_ROUTES.stats);
  }

  /** WebSocket URL of a room on this hub, for the Worker's upgrade passthrough. */
  upgradeUrl(room: string, token: string): string {
    return `${INTERNAL_ORIGIN}/?room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`;
  }
}
