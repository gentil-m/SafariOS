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
import { INTERNAL_ORIGIN } from '../lib/http';
import { nowIso } from '../lib/time';
import { requireSimulatorAccess } from '../middleware/auth';
import { validationHook } from './validation';

export const simulatorRoutes = new Hono<AppEnv>();

simulatorRoutes.use('*', async (c, next) => {
  const { config } = c.var.services;
  requireSimulatorAccess(c.req.raw, { syncToken: config.syncToken, demoMode: config.demoMode });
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

/** `GET /api/agent-logs?since=&tripRef=&runId=` — the live view reads the replica (§10.2). */
logRoutes.get(
  '/agent-logs',
  zValidator('query', agentLogsQuerySchema, validationHook),
  async (c) => {
    const services = c.var.services;
    await services.replica.ensureSeed();
    const query = c.req.valid('query');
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
  });
  const tripRef = c.req.query('tripRef') ?? null;
  return c.json({ runs: await services.orchestrator.listRuns(tripRef) });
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
