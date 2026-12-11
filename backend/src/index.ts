/**
 * Safari OS backend — Hono app on Cloudflare Workers (prompt.md §4, §11, §18).
 *
 * Structure:
 *   /api/auth/* tourist Google OAuth and onboarding
 *   /api/*      tourist + operator + simulators + logs (public, trip-token or sync-token auth)
 *   /api/telegram/webhook   public Telegram bot (secret header, no menu)
 *   /api/whatsapp/webhook   public WhatsApp bot (Green API Authorization bearer, text only)
 *   /sync/*     Peg → backend (X-Sync-Token)
 *   /ws         realtime upgrade, forwarded to the RealtimeHub Durable Object
 *   /health     liveness + replica freshness
 *
 * Middleware order matters: request id → services → CORS → routes; every error funnels through
 * `onError`, which is the only place that writes an error body (§11).
 */
import { OPERATOR_ROOM, realtimeQuerySchema } from '@safarios/shared';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { AppEnv } from './app-env';
import { type Env, readConfig } from './env';
import { constantTimeEqualsVariable } from './lib/crypto';
import { ApiError, errorResponse } from './lib/errors';
import { INTERNAL_ORIGIN } from './lib/http';
import {
  corsHeaders,
  DEV_LOCAL_SYNC_TOKEN,
  isLocalDevSync,
  readTripToken,
} from './middleware/auth';
import { accommodationRoutes } from './routes/accommodations';
import {
  assistantAdminRoutes,
  assistantMarketplaceRoutes,
  assistantRoutes,
} from './routes/assistants';
import { authRoutes } from './routes/auth';
import { blogRoutes, publicBlogMediaRoutes, publicBlogRoutes } from './routes/blogs';
import { claimRoutes } from './routes/claims';
import { communityRoutes } from './routes/community';
import { economicsRoutes } from './routes/economics';
import { emergencyRoutes } from './routes/emergencies';
import { formRoutes, publicFormRoutes } from './routes/forms';
import { notebookRoutes } from './routes/notebook';
import { operatorRoutes } from './routes/operator';
import { operatorWorkspaceRoutes } from './routes/operator-workspace';
import { reportRoutes } from './routes/reports';
import { healthRoutes, logRoutes, simulatorRoutes } from './routes/sim';
import { syncRoutes } from './routes/sync';
import { telegramRoutes } from './routes/telegram';
import { whatsappRoutes } from './routes/whatsapp';
import { tourismReportRoutes } from './routes/tourism-reports';
import { touristRoutes } from './routes/tourist';
import { translatorRoutes } from './routes/translator';
import { voiceRoutes } from './routes/voice';
import { walletRoutes } from './routes/wallet';
import { workpegRoutes } from './routes/workpeg';
import { buildServices } from './services/index';

export { OrchestratorDO } from './do/orchestrator';
export { RealtimeHub } from './do/realtime-hub';
export { ReplicaDO } from './do/replica';

const app = new Hono<AppEnv>();

/* ------------------------------------------------------------------------- */
/* Per-request wiring                                                        */
/* ------------------------------------------------------------------------- */

/**
 * CORS first: answers `OPTIONS` preflights in <1ms without constructing services or touching KV/D1,
 * and guarantees every non-WebSocket response carries CORS headers even if service wiring fails.
 */
app.use('*', async (c, next) => {
  const cfg = readConfig(c.env);
  const headers = corsHeaders(c.req.raw, cfg.allowedOrigins, cfg.publicRootDomain);
  if (c.req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers });
  }
  await next();
  // A 101 Switching Protocols response owns the WebSocket. workerd freezes its
  // headers; writing CORS onto them throws "Can't modify immutable headers" and
  // the upgrade becomes a 500. Browsers do not require CORS on a WebSocket handshake.
  if (c.res.status === 101) return;
  for (const [name, value] of Object.entries(headers)) c.res.headers.set(name, value);
  return;
});

app.use('*', async (c, next) => {
  c.set('requestId', crypto.randomUUID());
  c.set('services', await buildServices(c.env, c.executionCtx));
  await next();
});

/**
 * `hono/cors` is not used directly because the Peg origin rule is a pattern
 * (`<namespace>.dev.workpeg.com`), not a fixed list; `corsHeaders` owns that policy and the
 * middleware above applies it to every response including errors.
 */
void cors;

/* ------------------------------------------------------------------------- */
/* Health                                                                    */
/* ------------------------------------------------------------------------- */

app.route('/health', healthRoutes);

/* ------------------------------------------------------------------------- */
/* Tourist + operator + simulators + logs                                    */
/* ------------------------------------------------------------------------- */

app.route('/api/auth', authRoutes);
app.route('/api/accommodations', accommodationRoutes);
app.route('/api/assistant', assistantRoutes);
app.route('/api/assistants', assistantMarketplaceRoutes);
app.route('/api/admin/assistants', assistantAdminRoutes);
app.route('/api/forms', formRoutes);
app.route('/api/public/forms', publicFormRoutes);
app.route('/api/blogs', blogRoutes);
app.route('/api/notebook', notebookRoutes);
app.route('/api/tourism-reports', tourismReportRoutes);
app.route('/api/emergencies', emergencyRoutes);
app.route('/api/claims', claimRoutes);
app.route('/api/public/blog', publicBlogRoutes);
app.route('/api/public/community', communityRoutes);
app.route('/api/public/blog-media', publicBlogMediaRoutes);
app.route('/api/telegram', telegramRoutes);
app.route('/api/whatsapp', whatsappRoutes);
app.route('/api/economics', economicsRoutes);
app.route('/api/wallet', walletRoutes);
app.route('/api/reports', reportRoutes);
app.route('/api', touristRoutes);
app.route('/api/translator', translatorRoutes);
app.route('/api/voice', voiceRoutes);
app.route('/api/operator', operatorRoutes);
app.route('/api/operator', operatorWorkspaceRoutes);
app.route('/api/sim', simulatorRoutes);
app.route('/api', logRoutes);

/* ------------------------------------------------------------------------- */
/* Sync (Peg → backend)                                                      */
/* ------------------------------------------------------------------------- */

app.route('/sync', syncRoutes);
app.route('/api/v1/workpeg', workpegRoutes);

/* ------------------------------------------------------------------------- */
/* Realtime upgrade                                                          */
/* ------------------------------------------------------------------------- */

/**
 * `GET /ws?room=operator&token=<sync token>` or `?room=trip:<ref>&token=<tripToken>`.
 *
 * Authorisation is decided here, in the Worker, before the hub ever sees the socket:
 *  - `operator` needs the sync token (the Peg is the only operator client);
 *  - a trip room needs that trip's own token.
 */
app.get('/ws', async (c) => {
  const url = new URL(c.req.url);
  const parsed = realtimeQuerySchema.safeParse({
    room: url.searchParams.get('room') ?? '',
    token: url.searchParams.get('token') ?? '',
  });
  if (!parsed.success) {
    throw new ApiError('validation_failed', 'room and token query parameters are required.');
  }
  const services = c.var.services;
  const room = parsed.data.room;

  if (room === OPERATOR_ROOM) {
    // A WebSocket upgrade cannot set headers from a browser, so the token arrives in the query
    // string. Accepts Workpeg SYNC_TOKEN, a verified Web Admin operator JWT, or the local dev
    // marker token in `ENVIRONMENT=development` + `DEMO_MODE=true`.
    const presented = parsed.data.token;
    const expected = services.config.syncToken;
    const isSyncToken =
      (expected !== null && expected !== '' && constantTimeEqualsVariable(presented, expected)) ||
      (isLocalDevSync(services.config) && presented === DEV_LOCAL_SYNC_TOKEN);
    if (!isSyncToken) {
      let validOperatorJwt = false;
      try {
        await services.operatorAuth.authenticateToken(presented);
        validOperatorJwt = true;
      } catch {
        validOperatorJwt = false;
      }
      if (!validOperatorJwt) {
        if (expected === null || expected === '') {
          throw ApiError.unauthorized('SYNC_TOKEN is not configured on this deployment.');
        }
        throw ApiError.forbidden('This sync token is not valid.');
      }
    }
  } else if (room.startsWith('trip:')) {
    const tripRef = room.slice('trip:'.length);
    const token = readTripToken(c.req.raw, url);
    if (token === null) throw ApiError.unauthorized('Missing trip token.');
    const valid = await services.replica.verifyTripToken(tripRef, token);
    if (!valid) throw ApiError.forbidden('This trip token is not valid.');
  } else {
    throw new ApiError('validation_failed', 'Unknown room.');
  }

  const hub = c.env.HUB;
  if (hub === undefined) throw new ApiError('internal_error', 'Realtime is not configured.');
  const stub = hub.get(hub.idFromName('hub'));
  // Forward the upgrade untouched: the hub tags the socket with the room on `acceptWebSocket`.
  return stub.fetch(`${INTERNAL_ORIGIN}/?room=${encodeURIComponent(room)}`, c.req.raw);
});

/* ------------------------------------------------------------------------- */
/* Errors                                                                    */
/* ------------------------------------------------------------------------- */

app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Unknown route.' } }, 404));

app.onError((error, c) => {
  const response = errorResponse(error);
  if (new URL(c.req.url).pathname.startsWith('/api/accommodations/')) {
    response.headers.set('cache-control', 'no-store');
  }
  // Never leak a stack or a binding value; the request id is enough to correlate a report.
  if (response.status >= 500) {
    console.error(
      JSON.stringify({
        level: 'error',
        requestId: c.var.requestId,
        path: new URL(c.req.url).pathname,
        message: error instanceof Error ? error.message : 'unknown error',
      }),
    );
  }
  const errCfg = c.var.services?.config ?? readConfig(c.env);
  for (const [name, value] of Object.entries(
    corsHeaders(c.req.raw, errCfg.allowedOrigins, errCfg.publicRootDomain),
  )) {
    response.headers.set(name, value);
  }
  return response;
});

export default app satisfies ExportedHandler<Env>;
