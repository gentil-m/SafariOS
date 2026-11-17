/**
 * The order applier (prompt.md §10.1 "Human validation (R6)", R4).
 *
 * An agent never changes a row: it adds an `agent_orders` row describing the change. Something must
 * then *apply* that row, and in the documented architecture that something is the open operator
 * page (the Peg). In `local-seed` mode — the demo's fallback data mode, and the only mode the
 * Workers test runtime runs in — there is no Peg, so nothing would ever apply anything: an incident
 * would stay `open` forever and a shifted transfer would never move. That is not a shortcut of the
 * demo, it is a hole in the loop, and this service is the smallest honest way to close it.
 *
 * The rules are exactly the contract's, not new ones:
 *  - **only low-risk orders** are applied without a human, and only when
 *    `settings.auto_apply_low_risk_orders === true` (`isAutoApplicable`);
 *  - a **high-risk** order (price change, cancellation, delete, anything on a money column) stays
 *    `pending` for the operator — the demo shows it waiting, which is the truth;
 *  - `ref` and `created_at` are immutable (`parsePatch` rejects them), and `updated_at` is stamped
 *    by the applier, never by the agent;
 *  - applying twice is a no-op (`isTerminalOrderStatus`).
 *
 * `POST /sync/orders/:ref/claim` remains the operator's path and is untouched: this applier exists
 * only for deployments where the operator page is not the one applying. It is off by default
 * (`ORDER_APPLIER=operator`) and switched on explicitly (`ORDER_APPLIER=local`), so a deployment
 * that has a Peg cannot end up with two appliers racing.
 */

import {
  type AgentOrderRow,
  applyPatchToRow,
  isAutoApplicable,
  isTerminalOrderStatus,
  type OrderSettings,
  parseOrderPatch,
  readRuntimeSettings,
  TABLES,
  tableAliasSchema,
} from '@safarios/shared';
import { parseRows } from '../lib/rows';
import { nowIso } from '../lib/time';
import type { EventPublisher } from './events';
import type { ReplicaClient } from './replica-client';

export type OrderApplierMode = 'operator' | 'local';

export interface ApplyResult {
  readonly applied: readonly string[];
  readonly skipped: readonly { readonly orderRef: string; readonly reason: string }[];
  readonly failed: readonly { readonly orderRef: string; readonly reason: string }[];
}

export class OrderApplier {
  private readonly replica: ReplicaClient;
  private readonly events: EventPublisher;

  constructor(deps: { replica: ReplicaClient; events: EventPublisher }) {
    this.replica = deps.replica;
    this.events = deps.events;
  }

  /** Applies every order that the contract allows to be applied without a human. */
  async applyPending(): Promise<ApplyResult> {
    const settings = await this.orderSettings();
    const rows = await this.replica.rows('agent_orders');
    const applied: string[] = [];
    const skipped: { orderRef: string; reason: string }[] = [];
    const failed: { orderRef: string; reason: string }[] = [];

    for (const row of parseRows('agent_orders', rows)) {
      const order = row as AgentOrderRow;
      if (isTerminalOrderStatus(order.status)) continue;
      if (!isAutoApplicable(order, settings)) {
        skipped.push({
          orderRef: order.ref,
          reason:
            order.risk === 'high'
              ? 'high risk: the operator must approve it'
              : 'auto-apply is disabled in settings',
        });
        continue;
      }

      const outcome = await this.applyOne(order);
      if (outcome.ok) applied.push(order.ref);
      else failed.push({ orderRef: order.ref, reason: outcome.reason });
    }

    return { applied, skipped, failed };
  }

  /**
   * Applies one order: validates the patch against the target table, writes the new row into the
   * replica (`pending`, because it is now an optimistic write like any other), then marks the
   * order applied. A patch the contract refuses marks the order `failed` with the reason, so the
   * operator sees it instead of an order that silently never applies.
   */
  private async applyOne(
    order: AgentOrderRow,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const patch = parseOrderPatch(order);
    if (!patch.ok) {
      await this.closeOrder(order, 'failed', patch.message);
      return { ok: false, reason: patch.message };
    }
    // `agent_orders.table_alias` is a free text column in the contract; the alias registry is what
    // decides whether it names a real table, so an order pointing at a typo fails here.
    const alias = tableAliasSchema.safeParse(order.table_alias);
    if (!alias.success) {
      const reason = `unknown table alias "${order.table_alias}"`;
      await this.closeOrder(order, 'failed', reason);
      return { ok: false, reason };
    }

    if (order.op === 'delete') {
      await this.replica.remove(alias.data, order.target_ref);
      await this.closeOrder(order, 'applied', null);
      return { ok: true };
    }

    const target = await this.replica.getRow(alias.data, order.target_ref);
    if (target === null) {
      const reason = `target ${order.target_ref} of ${order.table_alias} does not exist`;
      await this.closeOrder(order, 'failed', reason);
      return { ok: false, reason };
    }

    const now = nowIso();
    const next = applyPatchToRow({ ...target }, patch.patch, now);
    // The applier validates the merged row before storing it: a patch that produced an invalid row
    // (a status the contract does not know, a broken reference shape) must fail loudly here.
    const validated = TABLES[alias.data].rowSchema.safeParse(next);
    if (!validated.success) {
      const reason = `merged ${order.table_alias} row is invalid: ${validated.error.issues
        .map((issue) => `${issue.path.map(String).join('.')}: ${issue.message}`)
        .join('; ')}`;
      await this.closeOrder(order, 'failed', reason);
      return { ok: false, reason };
    }

    await this.replica.append(alias.data, validated.data as unknown as Record<string, unknown>, {
      syncState: 'pending',
    });
    await this.closeOrder(order, 'applied', null);

    await this.events.emit({
      type: 'order_result',
      room: 'operator',
      data: { orderRef: order.ref, runId: order.run_id, status: 'applied', error: null },
    });
    return { ok: true };
  }

  /** Moves the order to a terminal status. Never touches the target row again. */
  private async closeOrder(
    order: AgentOrderRow,
    status: 'applied' | 'failed',
    error: string | null,
  ): Promise<void> {
    const now = nowIso();
    const next: AgentOrderRow = {
      ...order,
      status,
      error,
      applied_at: status === 'applied' ? (order.applied_at ?? now) : order.applied_at,
      updated_at: now,
    };
    await this.replica.append('agent_orders', next as unknown as Record<string, unknown>, {
      syncState: 'pending',
    });
  }

  private async orderSettings(): Promise<OrderSettings> {
    const rows = await this.replica.rows('settings');
    const decoded = readRuntimeSettings(
      rows
        .filter(
          (row): row is { key: string; value: string } =>
            typeof row['key'] === 'string' && typeof row['value'] === 'string',
        )
        .map((row) => ({ key: row['key'], value: row['value'] })),
    );
    return { autoApplyLowRiskOrders: decoded.autoApplyLowRiskOrders };
  }
}
