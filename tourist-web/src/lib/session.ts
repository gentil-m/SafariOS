/**
 * Trip session storage.
 *
 * Account login is separate (`safarios.auth` in `auth-session.ts`) and is not required to plan a
 * trip. The `tripToken` returned by `POST /api/trips/request` is the credential for one trip, and
 * it must survive a page reload so a tourist can close the tab and come back (§D of the brief).
 *
 * `localStorage` is used deliberately — not a cookie, not `sessionStorage`:
 *  - it survives a reload *and* a new tab, which is what "come back later" means;
 *  - there is nothing to send automatically to the server, so no CSRF surface is added;
 *  - the token is scoped to this origin and is worthless without the matching trip ref.
 *
 * The stored value is validated on read: a hand-edited or half-written entry must not put the
 * app into a state where every request answers 403.
 */

import { tripTokenSchema } from '@safarios/shared';
import { z } from 'zod';

const STORAGE_KEY = 'safarios.trip';

/**
 * Catalogue trips from `seed-data/data/trips.json`. They are never issued a tourist `tripToken`; a
 * session pointing at one is almost always a test fixture or an old smoke-demo ref in storage.
 */
const SEED_CATALOGUE_TRIP_REFS = new Set([
  'trp_01M3TC5HZ80000000000000001',
  'trp_01M3TC5JYG0000000000000002',
  'trp_01M3TC5KXR0000000000000003',
  'trp_01M3TC5MX00000000000000004',
  'trp_01M3TC5NW80000000000000005',
  'trp_01M3TC5PVG0000000000000006',
  'trp_01M3TC5QTR0000000000000007',
  'trp_01M3TC5RT00000000000000008',
]);

/** Catalogue/demo trip refs that must never be treated as the tourist's active session. */
export function isSeedCatalogueTripRef(tripRef: string): boolean {
  return SEED_CATALOGUE_TRIP_REFS.has(tripRef);
}

export const tripSessionSchema = z.object({
  tripRef: z.string().min(1),
  tripToken: tripTokenSchema,
  /**
   * Set only via `TripSessionProvider.start()` after the tourist creates a trip from the planner.
   * Entries without this flag are treated as stale smoke/demo hand-ins and are cleared on read.
   */
  clientOwned: z.literal(true).optional(),
});
export type TripSession = z.infer<typeof tripSessionSchema>;

/** True when the session was created through the app (not leftover localStorage). */
export function isClientOwnedTripSession(session: TripSession): boolean {
  return session.clientOwned === true;
}

/** Reads the persisted session; `null` when absent, unreadable or malformed. */
export function loadTripSession(): TripSession | null {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    // Private mode with storage disabled: the app still works for the current page.
    return null;
  }
  if (raw === null || raw === '') return null;
  try {
    const parsed = tripSessionSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    if (isSeedCatalogueTripRef(parsed.data.tripRef)) {
      try {
        window.localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Best-effort: ignore the bogus session either way.
      }
      return null;
    }
    if (!isClientOwnedTripSession(parsed.data)) {
      try {
        window.localStorage.removeItem(STORAGE_KEY);
      } catch {
        // Best-effort migrate: treat as no session.
      }
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

export function saveTripSession(session: TripSession): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    // Quota or private mode: the trip still works until the tab is closed. Nothing to report.
  }
}

export function clearTripSession(): void {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing to do: the entry is only a convenience.
  }
}
