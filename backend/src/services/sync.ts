/**
 * Sync service — the Peg → backend contract (prompt.md §11, "Sync API", R4).
 *
 * The Peg pushes full snapshots and single-row deltas, reads the orders agents created, and
 * reports what it applied. The order lifecycle is the interesting part:
 *
 *   pending ──claim──▶ applied ──(order-result rejected|failed)──▶ rejected | failed
 *
 * `claim` is an explicit endpoint rather than a lease on `GET`, so two open operator tabs can
 * never apply the same order: the first claim wins, the second gets **409** (R4).
 */

import type { SyncOrder } from '@safarios/shared';
import {
  type AgentOrderRow,
  isTerminalOrderStatus,
  parseOrderPatch,
  TABLES,
  type TableAlias,
  type TripRow,
  toPendingOrder,
} from '@safarios/shared';
import type { OrchestratorClient } from '../do/orchestrator';
import { OrchestratorClient as OrchClient } from '../do/orchestrator';
import { ApiError } from '../lib/errors';
import { safeParseRow } from '../lib/rows';
import { nowIso } from '../lib/time';
import type { EventPublisher } from '../services/events';
import type { ReplicaClient } from '../services/replica-client';

const ORDER_TABLE: TableAlias = 'agent_orders';

export class SyncService {
  private readonly replica: ReplicaClient;
  private readonly events: EventPublisher;
  private readonly orchestrator: OrchestratorClient;

  constructor(deps: {
    replica: ReplicaClient;
    events: EventPublisher;
    orchestrator?: OrchestratorClient;
  }) {
    this.replica = deps.replica;
    this.events = deps.events;
    this.orchestrator = deps.orchestrator ?? new OrchClient(undefined);
  }

  /** Full replace of one table; reports how many rows the replica rejected. */
  async snapshot(table: TableAlias, rows: readonly unknown[]) {
    const result = await this.replica.snapshot(table, rows);
    await this.events.emit({
      type: 'sync_status',
      room: 'operator',
      data: {
        table,
        mode: 'snapshot',
        rows: result.count,
        ok: true,
        error: result.rejected > 0 ? `${String(result.rejected)} row(s) rejected` : null,
      },
    });
    return { ok: true as const, count: result.count, rejected: result.rejected };
  }

  /** One row upserted or deleted. */
  async delta(table: TableAlias, op: 'upsert' | 'delete', row: unknown) {
    await this.replica.delta(table, op, row);
    const counts = await this.replica.counts();
    await this.events.emit({
      type: 'sync_status',
      room: 'operator',
      data: {
        table,
        mode: 'delta',
        rows: counts[table] ?? 0,
        ok: true,
        error: null,
      },
    });
    return { ok: true as const };
  }

  /**
   * Orders for the Peg. A `pending` query also includes `approved` orders (an order the operator
   * approved but the page has not applied yet), matching `isPendingOrder` from the contract.
   */
  async listOrders(status: 'pending' | 'approved' | 'applied' | 'rejected' | 'failed' | 'all') {
    const rows = await this.replica.rows(ORDER_TABLE);
    const orders: SyncOrder[] = [];
    for (const row of rows) {
      const parsed = safeParseRow('agent_orders', row);
      if (!parsed.success) continue;
      const order = parsed.data as AgentOrderRow;
      if (status !== 'all') {
        if (status === 'pending') {
          if (order.status !== 'pending' && order.status !== 'approved') continue;
        } else if (order.status !== status) {
          continue;
        }
      }
      const projected = toSyncOrder(order);
      if (projected !== null) orders.push(projected);
    }
    orders.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { orders };
  }

  /**
   * Claims an order: the first session wins and the order becomes `applied`; a second claim
   * gets **409** with the current status, which is how two tabs are kept from double-applying.
   */
  async claim(orderRef: string, claimedBy: string) {
    const row = await this.replica.getRow(ORDER_TABLE, orderRef);
    if (row === null) throw ApiError.notFound('Order not found.');
    const parsed = safeParseRow('agent_orders', row);
    if (!parsed.success) {
      throw ApiError.conflict('This order row is corrupt and cannot be applied.', { orderRef });
    }
    const order = parsed.data as AgentOrderRow;

    if (isTerminalOrderStatus(order.status)) {
      throw ApiError.conflict('This order has already been claimed or closed.', {
        orderRef,
        status: order.status,
      });
    }

    const now = nowIso();
    const claimed: AgentOrderRow = {
      ...order,
      status: 'applied',
      applied_at: now,
      updated_at: now,
    };
    await this.replica.append(ORDER_TABLE, claimed as unknown as Record<string, unknown>, {
      syncState: 'pending',
    });

    const projected = toSyncOrder(claimed);
    if (projected === null) {
      throw ApiError.conflict('This order cannot be projected for the Peg.', { orderRef });
    }
    await this.events.emit({
      type: 'order_result',
      room: 'operator',
      data: {
        orderRef,
        runId: order.run_id,
        status: 'applied',
        error: null,
      },
    });
    return { order: projected, claimedBy };
  }

  /**
   * The Peg reports the outcome. `applied` is a no-op confirmation (the claim already recorded
   * it); `rejected` and `failed` close the order and feed the orchestrator, so a rejection is
   * visible in the agent log and to the operator (prompt.md §10.1).
   */
  async orderResult(input: {
    orderRef: string;
    status: 'applied' | 'rejected' | 'failed';
    error?: string | undefined;
  }): Promise<{ ok: true }> {
    const row = await this.replica.getRow(ORDER_TABLE, input.orderRef);
    if (row === null) throw ApiError.notFound('Order not found.');
    const parsed = safeParseRow('agent_orders', row);
    if (!parsed.success) throw ApiError.conflict('This order row is corrupt.');
    const order = parsed.data as AgentOrderRow;

    const now = nowIso();
    const updated: AgentOrderRow = {
      ...order,
      status: input.status,
      error: input.error ?? null,
      applied_at: input.status === 'applied' ? (order.applied_at ?? now) : order.applied_at,
      updated_at: now,
    };
    await this.replica.append(ORDER_TABLE, updated as unknown as Record<string, unknown>, {
      syncState: 'pending',
    });

    await this.events.emit({
      type: 'order_result',
      room: 'operator',
      data: {
        orderRef: input.orderRef,
        runId: order.run_id,
        status: input.status,
        error: input.error ?? null,
      },
    });

    if (input.status === 'rejected' || input.status === 'failed') {
      await this.orchestrator.startRun({
        eventId: `order.${input.status}:${input.orderRef}`,
        trigger: input.status === 'rejected' ? 'order.rejected' : 'order.applied',
        tripRef: await this.tripRefForOrder(order),
        payload: {
          orderRef: input.orderRef,
          runId: order.run_id,
          error: input.error ?? null,
        },
      });
      await this.events.notifyOperator({
        level: 'warning',
        title: `Order ${input.status}`,
        body: input.error ?? `${order.agent} order on ${order.table_alias} was ${input.status}.`,
      });
    }
    return { ok: true };
  }

  /** Freshness per table, for the Peg's sync page. */
  async status() {
    return this.replica.syncStatus();
  }

  /** Which trip an order belongs to, for the orchestrator run and the realtime room. */
  private async tripRefForOrder(order: AgentOrderRow): Promise<string | null> {
    if (order.table_alias === 'trips') return order.target_ref;
    if (order.table_alias === 'trip_steps') {
      const row = await this.replica.getRow('trip_steps', order.target_ref);
      if (row === null) return null;
      const parsed = safeParseRow('trip_steps', row);
      return parsed.success ? parsed.data.trip_ref : null;
    }
    for (const table of ['quotes', 'bookings', 'invoices', 'payments', 'incidents'] as const) {
      if (order.table_alias !== table) continue;
      const row = await this.replica.getRow(table, order.target_ref);
      if (row === null) return null;
      const parsed = TABLES[table].rowSchema.safeParse(row);
      if (!parsed.success) return null;
      const tripRef = (parsed.data as { trip_ref?: unknown }).trip_ref;
      return typeof tripRef === 'string' ? tripRef : null;
    }
    return null;
  }

  /** A trip row, for callers that need the full row after a sync. */
  async trip(tripRef: string): Promise<TripRow | null> {
    const row = await this.replica.getRow('trips', tripRef);
    if (row === null) return null;
    const parsed = safeParseRow('trips', row);
    return parsed.success ? (parsed.data as TripRow) : null;
  }
}

/** Projects a stored order row to the API shape; `null` when `patch_json` is corrupt. */
function toSyncOrder(order: AgentOrderRow): SyncOrder | null {
  try {
    const projected = toPendingOrder(order);
    return {
      orderRef: projected.orderRef,
      runId: projected.runId,
      agent: projected.agent,
      op: projected.op,
      tableAlias: projected.tableAlias,
      targetRef: projected.targetRef,
      patch: projected.patch,
      reason: projected.reason,
      risk: projected.risk,
      status: projected.status,
      createdAt: projected.createdAt,
    };
  } catch {
    // A corrupt patch is reported by the order itself when the operator opens it; the Peg must
    // not receive a half-valid order.
    const patch = parseOrderPatch(order);
    void patch;
    return null;
  }
}

/** Validates a row against the table contract before a delta is stored (used by the route). */
export function validateRowForTable(table: TableAlias, row: unknown): unknown {
  const parsed = TABLES[table].rowSchema.safeParse(row);
  if (!parsed.success) {
    throw ApiError.badRequest(`Row does not match the ${table} schema.`, {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map((segment) => String(segment)).join('.'),
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}
