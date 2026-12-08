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

export const tripSessionSchema = z.object({
  tripRef: z.string().min(1),
  tripToken: tripTokenSchema,
});
export type TripSession = z.infer<typeof tripSessionSchema>;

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
    return parsed.success ? parsed.data : null;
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
