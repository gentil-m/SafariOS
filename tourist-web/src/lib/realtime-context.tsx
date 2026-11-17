/**
 * Live realtime context: one socket (and one polling fallback) for the whole app.
 *
 * Mounted once, inside the trip-session provider. Pages read `status` for the "agents working"
 * indicator and `logLines` for the agent panel. Keeping it here rather than in each page means
 * navigating between Quote and MyTrip never opens a second connection (and never leaves one
 * behind), which is exactly the mistake the Workpeg realtime budget forbids on the Peg side.
 */
import { createContext, type ReactNode, useContext } from 'react';
import { type LiveLogLine, useTripRealtime } from '../hooks/use-trip-realtime';
import { useTripSession } from '../lib/trip-session-context';
import type { RealtimeStatus } from '../lib/ws';

interface RealtimeContextValue {
  status: RealtimeStatus;
  logLines: LiveLogLine[];
}

const RealtimeContext = createContext<RealtimeContextValue>({ status: 'closed', logLines: [] });

export function RealtimeProvider({ children }: { children: ReactNode }) {
  const { session } = useTripSession();
  const value = useTripRealtime(session?.tripRef ?? null, session?.tripToken ?? null);
  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

export function useRealtime(): RealtimeContextValue {
  return useContext(RealtimeContext);
}
