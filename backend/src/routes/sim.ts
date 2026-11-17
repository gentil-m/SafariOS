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
/* Logs and health                                                           */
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
