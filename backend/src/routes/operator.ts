/**
 * Operator route (prompt.md §11, "Operator API"): the documented fallback for Workpeg AI (§10.3).
 *
 * Behind `X-Sync-Token`, because it is the Peg calling it.
 */

import { zValidator } from '@hono/zod-validator';
import { operatorCommandBodySchema, operatorCommandResponseSchema } from '@safarios/shared';
import { Hono } from 'hono';
import type { AppEnv } from '../app-env';
import { requireSyncToken } from '../middleware/auth';
import { validationHook } from './validation';

export const operatorRoutes = new Hono<AppEnv>();

operatorRoutes.post(
  '/commands',
  async (c, next) => {
    requireSyncToken(c.req.raw, c.var.services.config.syncToken);
    await next();
  },
  zValidator('json', operatorCommandBodySchema, validationHook),
  async (c) => {
    const services = c.var.services;
    await services.replica.ensureSeed();
    const command = c.req.valid('json');
    const result = await services.operator.run(command);
    return c.json(operatorCommandResponseSchema.parse(result));
  },
);
