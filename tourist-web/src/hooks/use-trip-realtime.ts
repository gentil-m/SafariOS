/**
 * Realtime wiring for one trip: the socket, its polling fallback, and the cache invalidations
 * that keep Quote / Pay / MyTrip honest when an agent changes the trip behind the tourist's back
 * (prompt.md §11, §D of the brief).
 *
 * Event → cache rule (one place, so a page never guesses):
 *  - `trip_updated`, `quote_ready`, `payment_updated`, `booking_updated` → refetch the trip;
 *  - `incident_opened`, `incident_resolved` → refetch the trip **and** today's programme (the
 *    alert itself is rendered from the trip's `incidents`, not from the event, so a page reload
 *    shows the same thing);
 *  - `agent_log` → append to the in-memory agent log (the panel), no refetch: the log line is
 *    already the whole payload, and a refetch per tool call would hammer the backend.
 *
 * A poll tick is treated as "something may have changed": the trip is refetched so a flight delay
 * still appears when the socket is down, which is the demo-critical case.
 */

import type { AgentLogEntry, EventEnvelope } from '@safarios/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { queryKeys } from '../lib/query-keys';
import { createTripRealtime, type RealtimeStatus, type TripRealtime } from '../lib/ws';

/** Live agent log line, appended by the socket or by the polling fallback. */
export interface LiveLogLine {
  id: string;
  agent: string;
  tool: string;
  status: 'ok' | 'error' | 'timeout';
  durationMs: number;
  ts: string;
}

/** How many log lines the panel keeps; older lines are dropped (it is a live view, not history). */
const MAX_LOG_LINES = 40;

function toLogLine(entry: AgentLogEntry): LiveLogLine {
  return {
    id: entry.logRef,
    agent: entry.agent,
    tool: entry.tool,
    status: entry.status,
    durationMs: entry.durationMs,
    ts: entry.ts,
  };
}

export function useTripRealtime(
  tripRef: string | null,
  tripToken: string | null,
): { status: RealtimeStatus; logLines: LiveLogLine[] } {
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<RealtimeStatus>('closed');
  const [logLines, setLogLines] = useState<LiveLogLine[]>([]);
  const clientRef = useRef<TripRealtime | null>(null);

  useEffect(() => {
    setLogLines([]);
    if (tripRef === null || tripToken === null) {
      setStatus('closed');
      return;
    }

    const append = (lines: LiveLogLine[]): void => {
      if (lines.length === 0) return;
      setLogLines((current) => {
        const known = new Set(current.map((line) => line.id));
        const fresh = lines.filter((line) => !known.has(line.id));
        if (fresh.length === 0) return current;
        // Newest first, capped: the panel shows the top lines without scrolling.
        return [...fresh.reverse(), ...current].slice(0, MAX_LOG_LINES);
      });
    };

    const handleEvent = (event: EventEnvelope): void => {
      switch (event.type) {
        case 'agent_log':
          append([
            {
              id: event.id,
              agent: event.data.agent,
              tool: event.data.tool,
              status: event.data.status,
              durationMs: event.data.durationMs,
              ts: event.ts,
            },
          ]);
          return;
        case 'incident_opened':
        case 'incident_resolved':
          void queryClient.invalidateQueries({ queryKey: queryKeys.trip(tripRef) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.today(tripRef) });
          return;
        case 'trip_updated':
        case 'quote_ready':
        case 'payment_updated':
        case 'booking_updated':
          void queryClient.invalidateQueries({ queryKey: queryKeys.trip(tripRef) });
          return;
        case 'notification':
          // Notifications carry no trip state; today's alerts come from the trip view itself.
          void queryClient.invalidateQueries({ queryKey: queryKeys.today(tripRef) });
          return;
        default:
          return;
      }
    };

    const client = createTripRealtime({
      tripRef,
      tripToken,
      onStatus: setStatus,
      onEvent: handleEvent,
      onPolledLogs: (logs) => {
        append(logs.map(toLogLine));
        // Polling cannot carry trip events, so it is treated as a change signal instead.
        void queryClient.invalidateQueries({ queryKey: queryKeys.trip(tripRef) });
      },
    });
    clientRef.current = client;

    return () => {
      client.close();
      clientRef.current = null;
    };
  }, [tripRef, tripToken, queryClient]);

  return { status, logLines };
}
