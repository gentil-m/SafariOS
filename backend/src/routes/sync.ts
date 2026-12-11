/**
 * Sync routes (prompt.md §11, "Sync API") — the Peg → backend contract, all behind `X-Sync-Token`.
 *
 * The claim endpoint is the one that makes the option-B architecture safe: two open operator tabs
 * cannot apply the same order, because the first claim closes it and the second gets 409 (R4).
 */

import { zValidator } from '@hono/zod-validator';
import {
  claimOrderResponseSchema,
  deltaBodySchema,
  orderAlreadyClaimedSchema,
  orderResultBodySchema,
  orderResultResponseSchema,
  ordersQuerySchema,
  ordersResponseSchema,
  refParamSchema,
  snapshotBodySchema,
  snapshotResponseSchema,
  syncAckBodySchema,
  syncAckResponseSchema,
  syncExportQuerySchema,
  syncExportResponseSchema,
  syncMergeBodySchema,
  syncMergeResponseSchema,
  syncStatusResponseSchema,
} from '@safarios/shared';
import { Hono } from 'hono';
import type { AppEnv } from '../app-env';
import { ApiError } from '../lib/errors';
import { isLocalDevSync, requireSyncToken } from '../middleware/auth';
import { validationHook } from './validation';

export const syncRoutes = new Hono<AppEnv>();

// Every sync route is Peg-only. In local development (`ENVIRONMENT=development` + `DEMO_MODE=true`),
// the local Workpeg dev origin connects automatically without requiring manual key entry.
syncRoutes.use('*', async (c, next) => {
  requireSyncToken(c.req.raw, c.var.services.config.syncToken, {
    allowLocalDev: isLocalDevSync(c.var.services.config),
  });
  await next();
});

/* POST /sync/snapshot ----------------------------------------------------- */

syncRoutes.post('/snapshot', zValidator('json', snapshotBodySchema, validationHook), async (c) => {
  const services = c.var.services;
  await services.replica.ensureSeed();
  const body = c.req.valid('json');
  const result = await services.sync.snapshot(body.table, body.rows);
  return c.json(snapshotResponseSchema.parse(result));
});

/* POST /sync/merge -------------------------------------------------------- */

syncRoutes.post('/merge', zValidator('json', syncMergeBodySchema, validationHook), async (c) => {
  const services = c.var.services;
  await services.replica.ensureSeed();
  const body = c.req.valid('json');
  const result = await services.sync.merge(body.table, body.rows);
  return c.json(syncMergeResponseSchema.parse(result));
});

/* POST /sync/ack ---------------------------------------------------------- */

syncRoutes.post('/ack', zValidator('json', syncAckBodySchema, validationHook), async (c) => {
  const services = c.var.services;
  await services.replica.ensureSeed();
  const body = c.req.valid('json');
  const result = await services.sync.ack(body.tables);
  return c.json(syncAckResponseSchema.parse(result));
});

/* GET /sync/export -------------------------------------------------------- */

syncRoutes.get('/export', zValidator('query', syncExportQuerySchema, validationHook), async (c) => {
  const services = c.var.services;
  await services.replica.ensureSeed();
  const query = c.req.valid('query');
  const result = await services.sync.exportTables({
    ...(query.tables === undefined ? {} : { tables: query.tables }),
    ...(query.includeSeed === undefined ? {} : { includeSeed: query.includeSeed }),
  });
  c.header('cache-control', 'no-store');
  return c.json(syncExportResponseSchema.parse(result));
});

/* GET /sync/db-overview --------------------------------------------------- */

syncRoutes.get('/db-overview', async (c) => {
  const services = c.var.services;
  await services.replica.ensureSeed();
  const overview = await services.sync.getDbOverview();
  c.header('cache-control', 'no-store');
  return c.json(overview);
});

/* POST /sync/delta -------------------------------------------------------- */

syncRoutes.post('/delta', zValidator('json', deltaBodySchema, validationHook), async (c) => {
  const services = c.var.services;
  await services.replica.ensureSeed();
  const body = c.req.valid('json');

  if (body.op === 'upsert') {
    // The replica validates the row against the table contract; this gives the Peg a clear 400
    // instead of a silent rejected count (a snapshot reports its rejects, a delta does not).
    const parsed = await services.sync.delta(body.table, 'upsert', body.row);
    return c.json(parsed);
  }
  const parsed = await services.sync.delta(body.table, 'delete', body.row);
  return c.json(parsed);
});

/* GET /sync/orders?status=pending ----------------------------------------- */

syncRoutes.get('/orders', zValidator('query', ordersQuerySchema, validationHook), async (c) => {
  const services = c.var.services;
  await services.replica.ensureSeed();
  const query = c.req.valid('query');
  const orders = await services.sync.listOrders(query.status);
  return c.json(ordersResponseSchema.parse(orders));
});

/* POST /sync/orders/:ref/claim ------------------------------------------- */

syncRoutes.post(
  '/orders/:ref/claim',
  zValidator('param', refParamSchema, validationHook),
  async (c) => {
    const services = c.var.services;
    await services.replica.ensureSeed();
    const sessionId = c.req.header('x-sync-session') ?? 'operator-page';
    try {
      const result = await services.sync.claim(c.req.param('ref'), sessionId);
      return c.json(claimOrderResponseSchema.parse(result));
    } catch (error) {
      if (error instanceof ApiError && error.code === 'conflict') {
        const details = error.details;
        const status =
          details !== null && typeof details === 'object' && 'status' in details
            ? String((details as { status: unknown }).status)
            : 'applied';
        return c.json(
          orderAlreadyClaimedSchema.parse({
            error: {
              code: 'conflict',
              message: error.message,
              details: { orderRef: c.req.param('ref'), status },
            },
          }),
          409,
        );
      }
      throw error;
    }
  },
);

/* POST /sync/order-result ------------------------------------------------ */

syncRoutes.post(
  '/order-result',
  zValidator('json', orderResultBodySchema, validationHook),
  async (c) => {
    const services = c.var.services;
    await services.replica.ensureSeed();
    const body = c.req.valid('json');
    const result = await services.sync.orderResult(body);
    return c.json(orderResultResponseSchema.parse(result));
  },
);

/* GET /sync/status ------------------------------------------------------- */

syncRoutes.get('/status', async (c) => {
  const services = c.var.services;
  await services.replica.ensureSeed();
  const status = await services.sync.status();
  return c.json(
    syncStatusResponseSchema.parse({
      tables: status.tables.map((table) => ({
        table: table.table,
        lastSyncAt: table.lastSyncAt,
        rows: table.count,
        pendingRows: table.pendingCount,
        lastMode: table.lastMode,
      })),
      now: status.now,
    }),
  );
});
