/**
 * Runtime configuration (prompt.md §12: `VITE_*` values are public by definition).
 *
 * Both values are optional so `vite dev` works with no `.env.local`: an empty API base falls
 * back to the page's own origin. In local dev that is `http://localhost:5173`, and Vite proxies
 * `/api`, `/health` and `/ws` to wrangler on :8787. Production static assets on the same host as
 * the Worker use the same empty-base pattern.
 */

/** Trailing slashes are trimmed so every path can be written as `/api/...`. */
function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

/** Origin of the Hono Worker. `''` means "same origin as the app". */
export const API_BASE_URL: string = trimTrailingSlash(import.meta.env.VITE_API_BASE_URL ?? '');

/** Realtime endpoint. Derived from the API origin when it is not set explicitly. */
export function websocketBaseUrl(): string {
  const configured = import.meta.env.VITE_WS_URL;
  if (configured !== undefined && configured.trim() !== '') return trimTrailingSlash(configured);
  if (API_BASE_URL !== '') {
    return API_BASE_URL.replace(/^http/, 'ws');
  }
  // Same-origin deployment: reuse the page's scheme and host.
  const scheme = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${window.location.host}`;
}
