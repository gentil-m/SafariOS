/**
 * Agent orders — the ONLY way agents may change an existing row (prompt.md section 4, R4).
 *
 * An agent never updates or deletes a Workpeg row directly. It adds an `agent_orders` row
 * describing the change; the open operator page reads pending orders and applies them in the
 * operator's session. High-risk orders always wait for a click; low-risk ones are applied
 * automatically only when `settings.auto_apply_low_risk_orders === true` (decision of
 * 17 Nov 2026 in PLAN.md).
 *
 * This module is the validation layer between the LLM and the operator page:
 *  - `createOrder` builds a complete, schema-valid order row;
 *  - `parsePatch` safely JSON-parses `patch_json` and validates it against the target table's
 *    zod schema (a patch can never smuggle an unknown column or a wrong type through);
 *  - `isAutoApplicable` is the single predicate the Peg and the backend share.
 */
import { z } from 'zod';
import { newOrderRef, runRefSchema } from './ids';
import { isoDateTimeSchema } from './schema/common';
import {
  type AgentOrderRow,
  agentOrdersTable,
  type OrderOp,
  type OrderRisk,
  type OrderStatus,
  orderOpSchema,
  orderRiskSchema,
  orderStatusSchema,
  TABLE_ALIASES,
  TABLES,
  type TableAlias,
  tableAliasSchema,
} from './schema/tables';
import type { OrderSettings } from './settings';

/* ------------------------------------------------------------------------- */
/* Types                                                                     */
/* ------------------------------------------------------------------------- */

/** What the agent says it wants. `ref`, timestamps and status are filled by `createOrder`. */
export interface CreateOrderInput {
  readonly runId: string;
  readonly agent: string;
  readonly op: OrderOp;
  readonly tableAlias: TableAlias;
  readonly targetRef: string;
  /** Columns to change (update) or an optional identity echo (delete). Stringified here. */
  readonly patch: Record<string, unknown>;
  readonly reason: string | null;
  readonly risk: OrderRisk;
  /** Defaults to `pending`. */
  readonly status?: OrderStatus;
}

/** A patch that parsed and validated against the target table. */
export interface PatchSuccess {
  readonly ok: true;
  readonly tableAlias: TableAlias;
  /** Validated column values, snake_case keys, without `ref`/`created_at`. */
  readonly patch: Readonly<Record<string, unknown>>;
}

export interface PatchFailure {
  readonly ok: false;
  /** `syntax` = not JSON; `not_object` = JSON but not an object; `invalid` = schema mismatch. */
  readonly reason: 'syntax' | 'not_object' | 'unknown_table' | 'empty' | 'invalid';
  readonly message: string;
  /** Field-level issues, when the reason is `invalid`. */
  readonly issues: readonly { path: string; message: string }[];
}

export type PatchResult = PatchSuccess | PatchFailure;

/* ------------------------------------------------------------------------- */
/* Order schema & creation                                                   */
/* ------------------------------------------------------------------------- */

/** Columns an order must never change: they identify the row. */
export const IMMUTABLE_COLUMNS = ['ref', 'created_at'] as const;

/** Input validator for `createOrder` (the tool boundary validates with zod). */
export const createOrderInputSchema = z.object({
  runId: z.string().min(1),
  agent: z.string().min(1),
  op: orderOpSchema,
  tableAlias: tableAliasSchema,
  targetRef: z.string().min(1),
  patch: z.record(z.string(), z.unknown()),
  reason: z.string().nullable(),
  risk: orderRiskSchema,
  status: orderStatusSchema.optional(),
});

/**
 * Builds a complete `agent_orders` row. `patch` is stringified into `patch_json`, the shape
 * Workpeg stores (section 7 asks for "a stringified JSON object").
 */
export function createOrder(
  input: CreateOrderInput,
  meta: { ref?: string; now: string },
): AgentOrderRow {
  const ref = meta.ref ?? newOrderRef();
  const row: AgentOrderRow = {
    ref,
    created_at: meta.now,
    updated_at: meta.now,
    source: 'agent',
    run_id: runRefSchema.parse(input.runId),
    agent: input.agent,
    op: input.op,
    table_alias: input.tableAlias,
    target_ref: input.targetRef,
    patch_json: JSON.stringify(input.patch),
    reason: input.reason,
    risk: input.risk,
    status: input.status ?? 'pending',
    error: null,
    applied_at: null,
  };
  return agentOrdersTable.rowSchema.parse(row);
}

/** Terminal statuses: an order in one of these is never applied again. */
export const TERMINAL_ORDER_STATUSES: readonly OrderStatus[] = ['applied', 'rejected', 'failed'];

export function isTerminalOrderStatus(status: OrderStatus): boolean {
  return TERMINAL_ORDER_STATUSES.includes(status);
}

/** True when the order is still waiting for the operator page. */
export function isPendingOrder(order: Pick<AgentOrderRow, 'status'>): boolean {
  return order.status === 'pending' || order.status === 'approved';
}

/* ------------------------------------------------------------------------- */
/* Patch parsing                                                             */
/* ------------------------------------------------------------------------- */

/**
 * Safely JSON-parses `patch_json` and validates it against the target table's row schema.
 * The patch is a *partial* row: every provided column must exist, have the right type and
 * pass the same refinements as a stored row; `ref` and `created_at` are rejected.
 */
export function parsePatch(tableAlias: string, patchJson: string): PatchResult {
  const aliasResult = tableAliasSchema.safeParse(tableAlias);
  if (!aliasResult.success) {
    return {
      ok: false,
      reason: 'unknown_table',
      message: `Unknown table alias "${tableAlias}" (known: ${TABLE_ALIASES.join(', ')}).`,
      issues: [],
    };
  }
  const alias = aliasResult.data;

  let payload: unknown;
  try {
    payload = JSON.parse(patchJson);
  } catch (error) {
    return {
      ok: false,
      reason: 'syntax',
      message: `patch_json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      issues: [],
    };
  }

  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      reason: 'not_object',
      message: 'patch_json must be a JSON object of columns to update.',
      issues: [],
    };
  }

  const record = payload as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) {
    return {
      ok: false,
      reason: 'empty',
      message: 'patch_json has no column to update.',
      issues: [],
    };
  }

  const immutable = keys.filter((key) => (IMMUTABLE_COLUMNS as readonly string[]).includes(key));
  if (immutable.length > 0) {
    return {
      ok: false,
      reason: 'invalid',
      message: `Cannot change immutable column(s): ${immutable.join(', ')}.`,
      issues: immutable.map((path) => ({ path, message: 'Column is immutable.' })),
    };
  }

  // `TABLES` is a plain object, safe to import statically; `tableFor` keeps the lookup in one place.
  const table = tableFor(alias);

  // Reject unknown columns explicitly, with the offending name as path: zod reports strict
  // failures at the object root, which is useless to the Planner.
  const knownColumns = new Set(table.columns.map((meta) => meta.name));
  const unknown = Object.keys(record).filter((key) => !knownColumns.has(key));
  if (unknown.length > 0) {
    return {
      ok: false,
      reason: 'invalid',
      message: `Unknown column(s) for ${alias}: ${unknown.join(', ')}.`,
      issues: unknown.map((path) => ({ path, message: 'Column does not exist in this table.' })),
    };
  }

  // `updated_at` is stamped by the applier, never by the agent.
  const { updated_at: _ignoredUpdatedAt, ...candidate } = record;
  void _ignoredUpdatedAt;
  const schema = table.rowSchema.partial().omit({ ref: true, created_at: true, updated_at: true });
  const parsed = schema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'invalid',
      message: `patch_json does not match the ${alias} schema.`,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map((segment) => String(segment)).join('.'),
        message: issue.message,
      })),
    };
  }

  // `.default()` fields would invent values; keep only what the agent actually sent.
  const validated: Record<string, unknown> = {};
  for (const key of Object.keys(candidate)) {
    if (Object.hasOwn(parsed.data as Record<string, unknown>, key)) {
      validated[key] = (parsed.data as Record<string, unknown>)[key];
    }
  }

  return { ok: true, tableAlias: alias, patch: validated };
}

/** Convenience: `parsePatch` on an order row. */
export function parseOrderPatch(
  order: Pick<AgentOrderRow, 'table_alias' | 'patch_json'>,
): PatchResult {
  return parsePatch(order.table_alias, order.patch_json);
}

/** Registry lookup, kept in one place so `parsePatch` never imports it inside the body. */
function tableFor(alias: TableAlias) {
  return TABLES[alias];
}

/* ------------------------------------------------------------------------- */
/* Auto-apply policy                                                         */
/* ------------------------------------------------------------------------- */

/**
 * The single predicate deciding whether the operator page may apply an order without a
 * click: LOW risk AND `settings.auto_apply_low_risk_orders === true` AND the order is still
 * pending. High-risk orders (price change, cancellation, delete) always need approval — even
 * when auto-apply is on.
 */
export function isAutoApplicable(
  order: Pick<AgentOrderRow, 'risk' | 'status'>,
  settings: OrderSettings,
): boolean {
  return order.risk === 'low' && settings.autoApplyLowRiskOrders === true && isPendingOrder(order);
}

/** Human-readable explanation of why an order needs (or does not need) approval. */
export function autoApplyReason(
  order: Pick<AgentOrderRow, 'risk' | 'status'>,
  settings: OrderSettings,
): string {
  if (!isPendingOrder(order)) return 'Order is no longer pending.';
  if (order.risk === 'high') return 'High-risk order: the operator must approve it.';
  if (settings.autoApplyLowRiskOrders !== true) {
    return 'Low-risk order but auto-apply is disabled: the operator must approve it.';
  }
  return 'Low-risk order: applied automatically by the open operator page.';
}

/* ------------------------------------------------------------------------- */
/* Risk classification                                                       */
/* ------------------------------------------------------------------------- */

/** Columns whose change always means money → high risk. */
const MONEY_COLUMN = /(_usd|prix|amount|total|margin|tax|deposit)$/;

/**
 * Deterministic risk classification, so the LLM cannot talk itself into a low-risk price
 * change: deletes, status cancellations and any money column are high risk.
 */
export function classifyRisk(input: {
  op: OrderOp;
  tableAlias: string;
  patch: Readonly<Record<string, unknown>>;
}): OrderRisk {
  if (input.op === 'delete') return 'high';
  const keys = Object.keys(input.patch);
  if (keys.some((key) => MONEY_COLUMN.test(key))) return 'high';
  const status = input.patch['status'];
  if (typeof status === 'string' && ['cancelled', 'released', 'rejected'].includes(status)) {
    return 'high';
  }
  if (
    input.tableAlias === 'quotes' ||
    input.tableAlias === 'invoices' ||
    input.tableAlias === 'payments'
  ) {
    return 'high';
  }
  return 'low';
}

/* ------------------------------------------------------------------------- */
/* Sync API payloads                                                         */
/* ------------------------------------------------------------------------- */

/** Order as returned by `GET /sync/orders?status=pending` (camelCase, validated patch). */
export const pendingOrderSchema = z.object({
  orderRef: z.string().min(1),
  runId: z.string().min(1),
  agent: z.string().min(1),
  op: orderOpSchema,
  tableAlias: tableAliasSchema,
  targetRef: z.string().min(1),
  patch: z.record(z.string(), z.unknown()),
  reason: z.string().nullable(),
  risk: orderRiskSchema,
  status: orderStatusSchema,
  createdAt: isoDateTimeSchema,
});
export type PendingOrder = z.infer<typeof pendingOrderSchema>;

/** Converts a stored order row into the API shape, failing if `patch_json` is corrupt. */
export function toPendingOrder(order: AgentOrderRow): PendingOrder {
  const patch = parseOrderPatch(order);
  if (!patch.ok) {
    throw new Error(`Order ${order.ref} has an invalid patch_json: ${patch.message}`);
  }
  return {
    orderRef: order.ref,
    runId: order.run_id,
    agent: order.agent,
    op: order.op,
    tableAlias: patch.tableAlias,
    targetRef: order.target_ref,
    patch: patch.patch,
    reason: order.reason,
    risk: order.risk,
    status: order.status,
    createdAt: order.created_at,
  };
}

/** Applies a validated patch to a row: returns the new row, `updated_at` handled by caller. */
export function applyPatchToRow<T extends Record<string, unknown>>(
  row: T,
  patch: Readonly<Record<string, unknown>>,
  now: string,
): T {
  const next: Record<string, unknown> = { ...row, ...patch };
  if (Object.hasOwn(row, 'updated_at')) next['updated_at'] = now;
  return next as T;
}
