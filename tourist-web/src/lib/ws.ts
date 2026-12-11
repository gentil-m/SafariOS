/**
 * Realtime client for `/ws` (prompt.md §11, "Realtime"), with a polling fallback.
 *
 * The demo must never depend on the socket working (brief §C), so this module has two
 * independent transports and reports which one is live:
 *
 *  - **WebSocket** `GET /ws?room=trip:<ref>&token=<tripToken>`. Frames are parsed with the shared
 *    `eventEnvelopeSchema`; a malformed frame is dropped, not thrown (a bad frame must not kill a
 *    demo).
 *  - **Polling** `GET /api/agent-logs?since=` every 2 s, started as soon as the socket fails and
 *    stopped when it comes back. Logs are the only thing polling can recover, so the hook above
 *    this module also refreshes the trip whenever a poll returns — that is how a flight delay
 *    still shows up in My Trip when the socket is unavailable.
 *
 * Nothing here is React-aware: the hook in `src/hooks/use-trip-realtime.ts` wires it to the DOM
 * and TanStack Query, and tests can drive the raw client.
 */
import {
  type AgentLogEntry,
  type AgentLogsResponse,
  type EventEnvelope,
  eventEnvelopeSchema,
} from '@safarios/shared';
import { isAccessError, listAgentLogs } from './api';
import { websocketBaseUrl } from './config';
import { isReachable, subscribeConnection } from './connection';

export type RealtimeStatus = 'connecting' | 'connected' | 'polling' | 'closed';

export interface TripRealtimeHandlers {
  /** A frame that matched the shared envelope schema. */
  onEvent: (event: EventEnvelope) => void;
  /** Which transport is carrying data right now. */
  onStatus: (status: RealtimeStatus) => void;
  /**
   * Logs fetched by the polling fallback (newest last). Called on every poll, including with an
   * empty array: the caller uses it as a "something may have changed" tick.
   */
  onPolledLogs: (logs: AgentLogEntry[]) => void;
}

export interface TripRealtime {
  /** Tears both transports down. Idempotent. */
  close: () => void;
  /** Current transport, for a status badge. */
  status: () => RealtimeStatus;
}

export interface TripRealtimeOptions extends TripRealtimeHandlers {
  tripRef: string;
  tripToken: string;
  /** Polling interval; 2 s per the contract. Exposed so tests do not wait. */
  pollIntervalMs?: number;
  /** Base of the exponential reconnect backoff. */
  reconnectBaseMs?: number;
  /** Cap of the reconnect backoff. */
  reconnectMaxMs?: number;
}

const HELLO_EVENT_ID = 'hello';
const MAX_SEEN_IDS = 500;
const POLL_LIMIT = 50;
const POLL_MAX_BACKOFF_MS = 30_000;

/**
 * Small FIFO of event ids already delivered, so a reconnect that replays a frame does not make
 * the UI show a log line twice. Bounded: this is a demo-length buffer, not a history.
 */
function createSeenIds(): { seen: (id: string) => boolean; add: (id: string) => void } {
  const ids = new Set<string>();
  const order: string[] = [];
  return {
    seen: (id) => ids.has(id),
    add: (id) => {
      if (ids.has(id)) return;
      ids.add(id);
      order.push(id);
      if (order.length > MAX_SEEN_IDS) {
        const oldest = order.shift();
        if (oldest !== undefined) ids.delete(oldest);
      }
    },
  };
}

/** Extracts the log entries a response carries, tolerating a body that failed to parse. */
function logsOf(response: AgentLogsResponse): AgentLogEntry[] {
  return response.logs;
}

export function createTripRealtime(options: TripRealtimeOptions): TripRealtime {
  const {
    tripRef,
    tripToken,
    onEvent,
    onStatus,
    onPolledLogs,
    pollIntervalMs = 2000,
    reconnectBaseMs = 500,
    reconnectMaxMs = 15_000,
  } = options;

  let status: RealtimeStatus = 'connecting';
  let closed = false;
  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let since: string | null = null;
  let pollFailures = 0;
  let unreachableUnsub: (() => void) | null = null;
  let accessEnded = false;
  const seen = createSeenIds();

  function detachAndCloseSocket(ws: WebSocket): void {
    if (ws.readyState === WebSocket.CONNECTING) {
      // React Strict Mode unmounts before `open` — avoid noisy "closed before established".
      ws.addEventListener(
        'open',
        () => {
          ws.close();
        },
        { once: true },
      );
      return;
    }
    if (ws.readyState === WebSocket.CLOSING || ws.readyState === WebSocket.CLOSED) {
      return;
    }
    ws.close();
  }

  function setStatus(next: RealtimeStatus): void {
    if (status === next) return;
    status = next;
    onStatus(next);
  }

  /* -- polling ----------------------------------------------------------- */

  function stopPolling(): void {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function endBecauseTripIsGone(): void {
    if (closed || accessEnded) return;
    accessEnded = true;
    stopPolling();
    clearReconnect();
    clearUnreachableWatch();
    const current = socket;
    socket = null;
    if (current !== null && current.readyState !== WebSocket.CLOSED) current.close();
    setStatus('closed');
  }

  function schedulePoll(): void {
    if (closed || accessEnded) return;
    stopPolling();
    const backoff =
      pollFailures === 0
        ? pollIntervalMs
        : Math.min(pollIntervalMs * 2 ** Math.min(pollFailures, 4), POLL_MAX_BACKOFF_MS);
    pollTimer = setTimeout(() => {
      pollTimer = null;
      void pollOnce();
    }, backoff);
  }

  async function pollOnce(): Promise<void> {
    if (closed) return;
    try {
      const response = await listAgentLogs(
        {
          tripRef,
          limit: POLL_LIMIT,
          ...(since === null ? {} : { since }),
        },
        undefined,
        tripToken,
      );
      if (closed) return;
      if (response.nextSince !== null) since = response.nextSince;
      pollFailures = 0;
      onPolledLogs(logsOf(response));
    } catch (error) {
      if (isAccessError(error)) {
        endBecauseTripIsGone();
        return;
      }
      pollFailures += 1;
      // Backend down (e.g. wrangler not started): back off instead of hammering :8787.
    }
    schedulePoll();
  }

  function startPolling(): void {
    if (closed || accessEnded || pollTimer !== null) return;
    setStatus('polling');
    void pollOnce();
  }

  /* -- websocket --------------------------------------------------------- */

  function clearReconnect(): void {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearUnreachableWatch(): void {
    if (unreachableUnsub !== null) {
      unreachableUnsub();
      unreachableUnsub = null;
    }
  }

  /** Avoid hammering WebSocket when fetch already proved the Worker is down. */
  function waitForReachableThenConnect(): void {
    clearReconnect();
    if (closed || unreachableUnsub !== null) return;
    unreachableUnsub = subscribeConnection((reachable) => {
      if (!reachable || closed) return;
      clearUnreachableWatch();
      attempt = 0;
      connect();
    });
  }

  function scheduleReconnect(): void {
    if (closed || accessEnded) return;
    if (!isReachable()) {
      waitForReachableThenConnect();
      return;
    }
    const delay = Math.min(reconnectBaseMs * 2 ** attempt, reconnectMaxMs);
    attempt += 1;
    clearReconnect();
    clearUnreachableWatch();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!isReachable()) {
        waitForReachableThenConnect();
        return;
      }
      connect();
    }, delay);
  }

  function handleFrame(raw: unknown): void {
    if (typeof raw !== 'string') return;
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = eventEnvelopeSchema.safeParse(payload);
    if (!parsed.success) return;
    const event = parsed.data;
    // The hub greets a new socket with a `notification` whose id is literally "hello"; there is
    // nothing to render, but it does prove the subscription is live.
    if (event.id === HELLO_EVENT_ID) return;
    if (seen.seen(event.id)) return;
    seen.add(event.id);
    onEvent(event);
  }

  function connect(): void {
    if (closed || accessEnded) return;
    if (typeof WebSocket === 'undefined') {
      // No WebSocket in this environment (a test runner, an ancient browser): poll from the start.
      startPolling();
      return;
    }
    const url = `${websocketBaseUrl()}/ws?room=${encodeURIComponent(
      `trip:${tripRef}`,
    )}&token=${encodeURIComponent(tripToken)}`;

    let next: WebSocket;
    try {
      next = new WebSocket(url);
    } catch {
      startPolling();
      scheduleReconnect();
      return;
    }
    socket = next;

    next.addEventListener('open', () => {
      if (closed) {
        next.close();
        return;
      }
      attempt = 0;
      stopPolling();
      setStatus('connected');
    });

    next.addEventListener('message', (message: MessageEvent<unknown>) => {
      handleFrame(message.data);
    });

    next.addEventListener('error', () => {
      // `close` always follows an `error`; polling is started there so it runs once.
    });

    next.addEventListener('close', () => {
      if (socket === next) socket = null;
      if (closed || accessEnded) {
        return;
      }
      // The first failure switches to polling immediately: the demo prefers stale-by-2 s over
      // a blank screen, and keeps trying to upgrade back to the socket in the background.
      startPolling();
      scheduleReconnect();
    });
  }

  /* -- lifecycle --------------------------------------------------------- */

  setStatus('connecting');
  // Report the starting transport explicitly: a consumer's own default is "closed", and it must
  // be able to tell "connecting" from "nothing has happened".
  onStatus(status);
  connect();

  return {
    close: () => {
      closed = true;
      clearReconnect();
      clearUnreachableWatch();
      stopPolling();
      if (socket !== null) {
        const closing = socket;
        socket = null;
        detachAndCloseSocket(closing);
      }
      setStatus('closed');
    },
    status: () => status,
  };
}
