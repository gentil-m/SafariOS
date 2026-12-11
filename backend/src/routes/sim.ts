/**
 * Simulator routes (prompt.md §11, "Simulators") and the log/health routes.
 *
 * The simulators are the demo's plot twists. They accept either a valid `X-Sync-Token` or, with
 * `DEMO_MODE=true`, no token at all — the demo script drives them from a browser tab, which has no
 * sync token (§11). Production runs with `DEMO_MODE=false`.
 */

import { zValidator } from '@hono/zod-validator';
import {
  agentLogsQuerySchema,
  agentLogsResponseSchema,
  channelMessageBodySchema,
  channelMessageResponseSchema,
  flightDelayBodySchema,
  healthResponseSchema,
  parkClosedBodySchema,
  simAckSchema,
  vehicleBreakdownBodySchema,
} from '@safarios/shared';
import { Hono } from 'hono';
import type { AppEnv } from '../app-env';
import { ApiError } from '../lib/errors';
import { INTERNAL_ORIGIN } from '../lib/http';
import { nowIso } from '../lib/time';
import {
  hasSyncToken,
  isLocalDevSync,
  readTripToken,
  requireSimulatorAccess,
} from '../middleware/auth';
import { validationHook } from './validation';

export const simulatorRoutes = new Hono<AppEnv>();

const MAX_RESET_INSTANCES = 200;

simulatorRoutes.use('*', async (c, next) => {
  const { config } = c.var.services;
  requireSimulatorAccess(c.req.raw, {
    syncToken: config.syncToken,
    demoMode: config.demoMode,
    isProduction: config.isProduction,
  });
  await next();
});

/* POST /api/sim/flight-delay --------------------------------------------- */

simulatorRoutes.post(
  '/flight-delay',
  zValidator('json', flightDelayBodySchema, validationHook),
  async (c) => {
    const services = c.var.services;
    await services.replica.ensureSeed();
    const result = await services.simulators.flightDelay(c.req.valid('json'));
    return c.json(simAckSchema.parse(result));
  },
);

/* POST /api/sim/vehicle-breakdown ---------------------------------------- */

simulatorRoutes.post(
  '/vehicle-breakdown',
  zValidator('json', vehicleBreakdownBodySchema, validationHook),
  async (c) => {
    const services = c.var.services;
    await services.replica.ensureSeed();
    const result = await services.simulators.vehicleBreakdown(c.req.valid('json'));
    return c.json(simAckSchema.parse(result));
  },
);

/* POST /api/sim/park-closed --------------------------------------------- */

simulatorRoutes.post(
  '/park-closed',
  zValidator('json', parkClosedBodySchema, validationHook),
  async (c) => {
    const services = c.var.services;
    await services.replica.ensureSeed();
    const result = await services.simulators.parkClosed(c.req.valid('json'));
    return c.json(simAckSchema.parse(result));
  },
);

/* POST /api/sim/channel-message ----------------------------------------- */

simulatorRoutes.post(
  '/channel-message',
  zValidator('json', channelMessageBodySchema, validationHook),
  async (c) => {
    const services = c.var.services;
    await services.replica.ensureSeed();
    const result = await services.simulators.channelMessage(c.req.valid('json'));
    return c.json(channelMessageResponseSchema.parse(result), 201);
  },
);

/* ------------------------------------------------------------------------- */
/* Logs, usage and health                                                    */
/* ------------------------------------------------------------------------- */

export const logRoutes = new Hono<AppEnv>();

/**
 * `GET /api/agent-logs?since=&tripRef=&runId=` — protected operational log feed.
 * Accepts `SYNC_TOKEN` (Workpeg), an operator JWT, or a trip-scoped `tripToken` / authenticated owner.
 */
logRoutes.get(
  '/agent-logs',
  zValidator('query', agentLogsQuerySchema, validationHook),
  async (c) => {
    const services = c.var.services;
    await services.replica.ensureSeed();
    const query = c.req.valid('query');

    const isSyncOrOperator =
      hasSyncToken(c.req.raw, services.config.syncToken, {
        allowLocalDev: isLocalDevSync(services.config),
      }) || (await services.operatorAuth.tryAuthenticate(c.req.raw)) !== null;

    if (!isSyncOrOperator) {
      if (query.tripRef === undefined) {
        throw ApiError.unauthorized(
          'Agent logs require an operator session, SYNC_TOKEN, or a trip-scoped token.',
        );
      }
      const tripToken = readTripToken(c.req.raw, new URL(c.req.url));
      if (tripToken !== null) {
        await services.trips.requireTrip(query.tripRef, tripToken);
      } else {
        const accountRef = await services.auth.authenticate(c.req.raw);
        const account = await services.auth.me(accountRef);
        const owned = await services.trips.listRequestsForAccount(accountRef, account.email);
        if (!owned.some((t) => t.tripRef === query.tripRef)) {
          throw ApiError.forbidden('You do not have access to logs for this trip.');
        }
      }
    }

    const result = await services.agentLogs.list({
      since: query.since,
      tripRef: query.tripRef,
      runId: query.runId,
      limit: query.limit,
    });
    return c.json(agentLogsResponseSchema.parse(result));
  },
);

/* ------------------------------------------------------------------------- */
/* Token usage (the budget guard's read side)                                */
/* ------------------------------------------------------------------------- */

/**
 * `GET /api/agent-usage?tripRef=` — what the model cost on one trip.
 *
 * Behind the sync token (or `DEMO_MODE`), like every simulator: it is operational data for the
 * operator running the demo, not tourist data. Without it the per-run token budget would be a
 * warning nobody can read, and the brief's §F ("report token usage with numbers") would have no way
 * to produce a number outside a test.
 *
 * `tripRef` omitted → the `operator` instance, which only ever holds runs with no trip.
 */
logRoutes.get('/agent-usage', async (c) => {
  const services = c.var.services;
  requireSimulatorAccess(c.req.raw, {
    syncToken: services.config.syncToken,
    demoMode: services.config.demoMode,
    isProduction: services.config.isProduction,
  });
  const tripRef = c.req.query('tripRef') ?? null;
  const stub = services.orchestrator.stubFor(tripRef);
  if (stub === null) return c.json({ totals: null, runs: [] });
  const usage = await stub.fetch(`${INTERNAL_ORIGIN}/usage`, { method: 'GET' });
  if (!usage.ok) return c.json({ totals: null, runs: [] }, 502);
  return c.json((await usage.json()) as unknown);
});

/**
 * `POST /api/orchestrator-run?tripRef=` — one run's record, for the demo and the smoke script.
 *
 * The orchestrator's per-run state is otherwise only reachable from inside the Durable Object: the
 * `runs` table is internal and `/api/agent-logs` only carries the tool calls. A human running the
 * demo (and `scripts/demo-smoke.ts`) needs the *why* — the terminal status, the fallback flag, the
 * message — so this narrow read exists.
 *
 * It is behind the simulator policy (sync token, or `DEMO_MODE`) and it can only **read** one
 * record: no run can be started or mutated here, and the response carries no scratch state.
 */
logRoutes.post('/orchestrator-run', async (c) => {
  const services = c.var.services;
  requireSimulatorAccess(c.req.raw, {
    syncToken: services.config.syncToken,
    demoMode: services.config.demoMode,
    isProduction: services.config.isProduction,
  });
  const tripRef = c.req.query('tripRef') ?? null;
  const payload = (await c.req.json()) as { runId?: unknown };
  const runId = typeof payload.runId === 'string' ? payload.runId : '';
  if (runId === '') return c.json({ run: null }, 400);
  const run = await services.orchestrator.getRun(runId, tripRef);
  return c.json({ run });
});

/**
 * `GET /api/orchestrator-runs?tripRef=` — every run of one trip, newest last.
 *
 * Same demo/admin policy as `/orchestrator-run`, and read-only. The smoke script needs it because a
 * run that fails *before* calling a tool leaves no `agent_logs` row: deriving the run list from the
 * log (the obvious shortcut) silently hides exactly the failure an operator most needs to see.
 */
logRoutes.get('/orchestrator-runs', async (c) => {
  const services = c.var.services;
  requireSimulatorAccess(c.req.raw, {
    syncToken: services.config.syncToken,
    demoMode: services.config.demoMode,
    isProduction: services.config.isProduction,
  });
  const tripRef = c.req.query('tripRef') ?? null;
  return c.json({ runs: await services.orchestrator.listRuns(tripRef) });
});

/**
 * `POST /api/orchestrator-reset` — drops every orchestrator run, so a demo reset leaves nothing
 * `running` behind.
 *
 * Why this route has to exist: the orchestrator keeps its runs in its **own** Durable Object
 * storage, one instance per trip, and `scripts/demo-reset.ts` reseeds the replica from outside the
 * Worker. Without this call a run left mid-flight by a previous demo kept its alarm, fired after
 * the reset, and finished against a trip the reset had already replaced (the A3 defect).
 *
 * It resets every instance the replica can name — each `trips` row of the current state, each
 * trip any run was recorded against, and the `operator` instance — then reports how many runs are
 * still `running` (zero, or the caller has a bug). Body: `{ tripRefs?: string[] }`, to also cover
 * trips the caller knows about but the replica no longer holds.
 */
logRoutes.post('/orchestrator-reset', async (c) => {
  const services = c.var.services;
  requireSimulatorAccess(c.req.raw, {
    syncToken: services.config.syncToken,
    demoMode: services.config.demoMode,
    isProduction: services.config.isProduction,
  });
  const body = (await c.req.json().catch(() => ({}))) as { tripRefs?: unknown };
  const extra = Array.isArray(body.tripRefs)
    ? body.tripRefs.filter((entry): entry is string => typeof entry === 'string')
    : [];

  const [trips, runTrips] = await Promise.all([
    services.replica.rows('trips'),
    services.replica.rows('trip_steps'),
  ]);
  const tripRefs = new Set<string>(extra);
  for (const row of [...trips, ...runTrips]) {
    if (typeof row['ref'] === 'string' && row['ref'].startsWith('trp_')) tripRefs.add(row['ref']);
    if (typeof row['trip_ref'] === 'string') tripRefs.add(row['trip_ref']);
  }

  // A single demo's fleet is bounded by the seed (8 trips): cap the fan-out so a pathological
  // state cannot make one request open hundreds of Durable Object stubs.
  const instances = [...new Set(tripRefs)].slice(0, MAX_RESET_INSTANCES);
  const totals = { instances: 0, runs: 0, running: 0 };
  for (const tripRef of [null, ...instances]) {
    totals.instances += 1;
    await services.orchestrator.resetInstance(tripRef);
  }
  for (const tripRef of [null, ...instances]) {
    for (const run of await services.orchestrator.listRuns(tripRef)) {
      totals.runs += 1;
      if (run.status === 'running' || run.status === 'waiting') totals.running += 1;
    }
  }
  return c.json(totals);
});

export const healthRoutes = new Hono<AppEnv>();

healthRoutes.get('/', async (c) => {
  const services = c.var.services;
  await services.replica.ensureSeed();
  const [status, counts] = await Promise.all([
    services.replica.syncStatus(),
    services.replica.counts(),
  ]);
  return c.json(
    healthResponseSchema.parse({
      ok: true,
      version: services.config.version,
      dataMode: services.config.dataMode,
      demoMode: services.config.demoMode,
      paymentProvider: services.config.paymentProvider,
      tables: status.tables.map((table) => ({
        table: table.table,
        rows: counts[table.table] ?? table.count,
        lastSyncAt: table.lastSyncAt,
      })),
      now: nowIso(),
    }),
  );
});
