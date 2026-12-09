/**
 * Trip session context: the `tripRef` + `tripToken` pair, the only credential this app has.
 *
 * Created once by the Chat page after `POST /api/trips/request`, persisted in `localStorage` so a
 * reload keeps the trip (§D of the brief), and cleared by "start a new trip". Every per-trip call
 * reads the token from here — no component ever holds it in its own state.
 */
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';
import {
  clearTripSession,
  loadTripSession,
  saveTripSession,
  type TripSession,
} from '../lib/session';

interface TripSessionContextValue {
  /** `null` until a trip exists (first visit, or after "start a new trip"). */
  session: TripSession | null;
  /** Stores a freshly created trip. Called once, right after the request. */
  start: (session: Omit<TripSession, 'clientOwned'>) => void;
  /** Forgets the trip and returns the app to the first screen. */
  clear: () => void;
}

const TripSessionContext = createContext<TripSessionContextValue | null>(null);

export function TripSessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<TripSession | null>(() => loadTripSession());

  const start = useCallback((next: Omit<TripSession, 'clientOwned'>) => {
    const owned: TripSession = { ...next, clientOwned: true };
    saveTripSession(owned);
    setSession(owned);
  }, []);

  const clear = useCallback(() => {
    clearTripSession();
    setSession(null);
  }, []);

  const value = useMemo(() => ({ session, start, clear }), [session, start, clear]);

  return <TripSessionContext.Provider value={value}>{children}</TripSessionContext.Provider>;
}

/** The session context; throws when used outside the provider (a wiring bug, not a user state). */
export function useTripSession(): TripSessionContextValue {
  const value = useContext(TripSessionContext);
  if (value === null) throw new Error('useTripSession must be used inside <TripSessionProvider>');
  return value;
}
