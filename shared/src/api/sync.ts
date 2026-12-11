/**
 * Sync API contracts (prompt.md section 11, "Sync API"): the Peg pushes its Tables snapshot
 * and deltas to the backend, and reads the agent orders it must apply.
 *
 * Authenticated by the `X-Sync-Token` header. Rows travel as opaque objects validated against
 * the table's own schema by the backend (the shared schema lives in `../schema/tables.ts`), so
 * a stale Peg cannot corrupt the replica.
 */
import { z } from 'zod';
import { isoDateTimeSchema } from '../schema/common';
import { tableAliasSchema } from '../schema/tables';
import { okSchema } from './common';

/* ------------------------------------------------------------------------- */
/* POST /sync/snapshot                                                       */
/* ------------------------------------------------------------------------- */

export const snapshotBodySchema = z.object({
  table: tableAliasSchema,
  /** Full content of the table at push time; replaces the replica table. */
  rows: z.array(z.unknown()),
});
export type SnapshotBody = z.infer<typeof snapshotBodySchema>;

export const snapshotResponseSchema = z.object({
  ok: z.literal(true),
  count: z.number().int().min(0),
  /** Rows the replica rejected (valid list, kept so the Peg can show them). */
  rejected: z.number().int().min(0).default(0),
});
export type SnapshotResponse = z.infer<typeof snapshotResponseSchema>;

/* ------------------------------------------------------------------------- */
/* POST /sync/delta                                                          */
/* ------------------------------------------------------------------------- */

export const deltaBodySchema = z.object({
  table: tableAliasSchema,
  op: z.enum(['upsert', 'delete']),
  /** For `delete`, the ref of the row; otherwise the full row. */
  row: z.unknown(),
});
export type DeltaBody = z.infer<typeof deltaBodySchema>;

export const deltaResponseSchema = okSchema;
export type DeltaResponse = z.infer<typeof deltaResponseSchema>;

/* ------------------------------------------------------------------------- */
/* GET /sync/orders?status=pending                                           */
/* ------------------------------------------------------------------------- */

export const ordersQuerySchema = z.object({
  status: z
    .enum(['pending', 'approved', 'applied', 'rejected', 'failed', 'all'])
    .default('pending'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type OrdersQuery = z.infer<typeof ordersQuerySchema>;

/** One order as the Peg applies it. Re-declared here so the API module is self-contained. */
export const syncOrderSchema = z.object({
  orderRef: z.string().min(1),
  runId: z.string().min(1),
  agent: z.string().min(1),
  op: z.enum(['update', 'delete']),
  tableAlias: tableAliasSchema,
  targetRef: z.string().min(1),
  /** Validated against the target table's schema by the backend before being served. */
  patch: z.record(z.string(), z.unknown()),
  reason: z.string().nullable(),
  risk: z.enum(['low', 'high']),
  status: z.enum(['pending', 'approved', 'applied', 'rejected', 'failed']),
  createdAt: isoDateTimeSchema,
});
export type SyncOrder = z.infer<typeof syncOrderSchema>;

export const ordersResponseSchema = z.object({
  orders: z.array(syncOrderSchema),
});
export type OrdersResponse = z.infer<typeof ordersResponseSchema>;

/* ------------------------------------------------------------------------- */
/* POST /sync/orders/:ref/claim                                              */
/* ------------------------------------------------------------------------- */

/**
 * Claim an order before applying it: the first session to claim gets the order and marks it
 * `applied`; any other open operator tab gets **409**. This is an explicit endpoint rather
 * than a lease on `GET`, so two tabs can never apply the same order twice.
 */
export const claimOrderResponseSchema = z.object({
  order: syncOrderSchema,
  /** Session id that now owns the order, echoed for the Peg's own bookkeeping. */
  claimedBy: z.string().min(1),
});
export type ClaimOrderResponse = z.infer<typeof claimOrderResponseSchema>;

/** 409 body returned when the order was already claimed. */
export const orderAlreadyClaimedSchema = z.object({
  error: z.object({
    code: z.literal('conflict'),
    message: z.string().min(1),
    details: z.object({ orderRef: z.string().min(1), status: z.string().min(1) }),
  }),
});
export type OrderAlreadyClaimed = z.infer<typeof orderAlreadyClaimedSchema>;

/* ------------------------------------------------------------------------- */
/* POST /sync/order-result                                                   */
/* ------------------------------------------------------------------------- */

export const orderResultBodySchema = z.object({
  orderRef: z.string().min(1),
  status: z.enum(['applied', 'rejected', 'failed']),
  error: z.string().optional(),
});
export type OrderResultBody = z.infer<typeof orderResultBodySchema>;

export const orderResultResponseSchema = okSchema;
export type OrderResultResponse = z.infer<typeof orderResultResponseSchema>;

/* ------------------------------------------------------------------------- */
/* GET /sync/status                                                          */
/* ------------------------------------------------------------------------- */

export const tableSyncStatusSchema = z.object({
  table: tableAliasSchema,
  /** Last successful sync, `null` when the table was never pushed. */
  lastSyncAt: isoDateTimeSchema.nullable(),
  rows: z.number().int().min(0),
  pendingRows: z.number().int().min(0).default(0),
  lastMode: z.enum(['snapshot', 'delta']).nullable(),
});
export type TableSyncStatus = z.infer<typeof tableSyncStatusSchema>;

export const syncStatusResponseSchema = z.object({
  tables: z.array(tableSyncStatusSchema),
  /** Server time, so the Peg can detect clock skew. */
  now: isoDateTimeSchema,
});
export type SyncStatusResponse = z.infer<typeof syncStatusResponseSchema>;

/* ------------------------------------------------------------------------- */
/* GET /sync/export — Backend -> Peg pull for bidirectional sync             */
/* ------------------------------------------------------------------------- */

export const syncExportQuerySchema = z.object({
  /** Comma-separated table aliases; omitted returns the default operational tables. */
  tables: z.string().optional(),
  /** Include synthetic `source=seed` rows (default true so dev syncs match cleanly). */
  includeSeed: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  /** When true, return only rows whose `sync_state` is `pending` (not yet acked by Workpeg). */
  onlyPending: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});
export type SyncExportQuery = z.infer<typeof syncExportQuerySchema>;

export const syncExportResponseSchema = z.object({
  tables: z.record(z.string(), z.array(z.record(z.string(), z.unknown()))),
  counts: z.record(z.string(), z.number().int().min(0)),
  reconciledTourists: z.number().int().min(0).default(0),
  now: isoDateTimeSchema,
});
export type SyncExportResponse = z.infer<typeof syncExportResponseSchema>;

/* ------------------------------------------------------------------------- */
/* POST /sync/merge — Non-destructive Peg -> Backend merge                   */
/* ------------------------------------------------------------------------- */

export const syncMergeBodySchema = z.object({
  table: tableAliasSchema,
  rows: z.array(z.unknown()),
});
export type SyncMergeBody = z.infer<typeof syncMergeBodySchema>;

export const syncMergeResponseSchema = z.object({
  ok: z.literal(true),
  merged: z.number().int().min(0),
  skippedOlder: z.number().int().min(0).default(0),
  rejected: z.number().int().min(0).default(0),
  total: z.number().int().min(0),
});
export type SyncMergeResponse = z.infer<typeof syncMergeResponseSchema>;

/* ------------------------------------------------------------------------- */
/* POST /sync/ack — Peg confirms pulled refs so pendingRows drops to 0       */
/* ------------------------------------------------------------------------- */

export const syncAckBodySchema = z.object({
  tables: z.record(z.string(), z.array(z.string().min(1)).max(1000)),
});
export type SyncAckBody = z.infer<typeof syncAckBodySchema>;

export const syncAckResponseSchema = z.object({
  ok: z.literal(true),
  acked: z.number().int().min(0),
});
export type SyncAckResponse = z.infer<typeof syncAckResponseSchema>;
