/**
 * Authentication and CORS (prompt.md §11).
 *
 * Three credentials exist in Phase 1, and nothing else authenticates a request:
 *  - the sync token: the Peg (and only the Peg) → backend. Compared in constant time against the
 *    `SYNC_TOKEN` secret, and refused when the secret is not configured. **Accepted in two
 *    places**, because the Peg cannot choose its header: `workpeg.ui`'s `http.*` only exposes
 *    `auth=`, which sends `Authorization: Bearer <value>`, so the Peg necessarily presents the
 *    token as a Bearer credential. Any other caller may use `X-Sync-Token`.
 *  - the trip token: an unguessable opaque string handed to the tourist at creation. Only its
 *    SHA-256 is stored (in the replica), and it is compared in constant time.
 *  - `DEMO_MODE`: the simulators may also be called in demo mode, because the demo script drives
 *    them from a browser tab that has no sync token.
 *
 * CORS: `ALLOWED_ORIGINS` plus the Peg origins `<namespace>.dev.workpeg.com` and
 * `<namespace>.workpeg.com`. The Peg manifest declares no outgoing hosts and the CSP has no
 * `connect-src`, so our CORS headers are the entire contract for the Peg calling us.
 */

import { constantTimeEqualsVariable } from '../lib/crypto';
import { ApiError } from '../lib/errors';

/** Peg origins: dev is `<namespace>.dev.workpeg.com`, prod is `<namespace>.workpeg.com`. */
const WORKPEG_ORIGIN_PATTERN = /^https:\/\/[a-z0-9][a-z0-9-]*\.(dev\.)?workpeg\.com$/;

export function isWorkpegOrigin(origin: string): boolean {
  return WORKPEG_ORIGIN_PATTERN.test(origin);
}

/** True when the origin may call this Worker. */
export function isAllowedOrigin(
  origin: string,
  allowedOrigins: readonly string[],
  publicRootDomain: string | null = null,
): boolean {
  if (allowedOrigins.includes(origin)) return true;
  if (isWorkpegOrigin(origin)) return true;
  // Local development origins: the tourist app and the Peg's `ui serve`.
  if (/^http:\/\/localhost:\d+$/.test(origin)) return true;
  if (/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) return true;
  if (/^http:\/\/assistant\.localhost:\d+$/.test(origin)) return true;
  if (
    publicRootDomain !== null &&
    origin === `https://assistant.${publicRootDomain.toLowerCase().replace(/\.$/, '')}`
  ) {
    return true;
  }
  return false;
}

/** CORS headers for a request, or none when the origin is not allowed. */
export function corsHeaders(
  request: Request,
  allowedOrigins: readonly string[],
  publicRootDomain: string | null = null,
): Record<string, string> {
  const origin = request.headers.get('origin');
  if (origin === null || origin === '') return {};
  if (!isAllowedOrigin(origin, allowedOrigins, publicRootDomain)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    // `authorization` is required: the Peg sends its sync token as a Bearer credential (see the
    // header comment), and without it the browser blocks the request at the preflight.
    'access-control-allow-headers':
      'content-type,x-sync-token,x-trip-token,authorization,verif-hash,x-sync-session',
    'access-control-max-age': '86400',
    'access-control-expose-headers': 'retry-after',
    vary: 'origin',
  };
}

/**
 * Reads the sync token from either accepted location.
 *
 * `X-Sync-Token` is our own convention and stays the documented one for scripts and tests.
 * `Authorization: Bearer` exists for the Peg: `workpeg.ui`'s `http.*` has no way to set a custom
 * header, so a Peg that authenticates at all does it this way. Accepting only the first form
 * would make every authenticated Peg → backend call impossible.
 */
function readSyncToken(request: Request): string | null {
  const header = request.headers.get('x-sync-token');
  if (header !== null && header !== '') return header;
  const authorization = request.headers.get('authorization');
  if (authorization === null) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const bearer = match?.[1]?.trim();
  return bearer === undefined || bearer === '' ? null : bearer;
}

/** Throws `unauthorized` unless the caller presents the configured sync token. */
export function requireSyncToken(request: Request, expected: string | null): void {
  if (expected === null || expected === '') {
    // A deployment without SYNC_TOKEN cannot authenticate anybody: fail closed.
    throw ApiError.unauthorized('SYNC_TOKEN is not configured on this deployment.');
  }
  const presented = readSyncToken(request);
  if (presented === null) {
    throw ApiError.unauthorized('Missing sync token: send X-Sync-Token or Authorization: Bearer.');
  }
  if (!constantTimeEqualsVariable(presented, expected)) {
    throw ApiError.forbidden('The sync token does not match.');
  }
}

/** True when a request carries the sync token (used to allow a demo shortcut). */
export function hasSyncToken(request: Request, expected: string | null): boolean {
  if (expected === null || expected === '') return false;
  const presented = readSyncToken(request);
  return presented !== null && constantTimeEqualsVariable(presented, expected);
}

/**
 * Simulator authorisation: a valid sync token, or `DEMO_MODE` for the browser-driven demo.
 * A demo deployment is expected to be short-lived; production must keep `DEMO_MODE=false`.
 */
export function requireSimulatorAccess(
  request: Request,
  options: { syncToken: string | null; demoMode: boolean },
): void {
  if (options.demoMode) return;
  requireSyncToken(request, options.syncToken);
}

/** Tourist account JWT (login/register), without interpreting sync tokens. */
export function readBearerToken(request: Request): string | null {
  const authorization = request.headers.get('authorization');
  if (authorization === null) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  const bearer = match?.[1]?.trim();
  return bearer === undefined || bearer === '' ? null : bearer;
}

/** The trip token travels in `X-Trip-Token`, or in `?token=` for the WebSocket upgrade. */
export function readTripToken(request: Request, url: URL): string | null {
  const header = request.headers.get('x-trip-token');
  if (header !== null && header !== '') return header;
  const query = url.searchParams.get('token');
  return query === null || query === '' ? null : query;
}
