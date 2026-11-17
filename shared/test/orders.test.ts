import { describe, expect, it } from 'vitest';
import { asCents } from '../src/money';
import {
  applyPatchToRow,
  autoApplyReason,
  classifyRisk,
  createOrder,
  createOrderInputSchema,
  isAutoApplicable,
  isPendingOrder,
  isTerminalOrderStatus,
  parseOrderPatch,
  parsePatch,
  toPendingOrder,
} from '../src/orders';
import type { OrderSettings } from '../src/settings';
import { agentOrderRow, NOW, ref } from './fixtures';

const autoOn: OrderSettings = { autoApplyLowRiskOrders: true };
const autoOff: OrderSettings = { autoApplyLowRiskOrders: false };

const RUN = 'run_01JBH7Z3ZK8Q4W9N2M5T6R7V8X';
const STEP = 'stp_01JBH7Z3ZK8Q4W9N2M5T6R7V8Y';

/* ------------------------------------------------------------------------- */
/* Creation                                                                  */
/* ------------------------------------------------------------------------- */

describe('orders — createOrder', () => {
  it('builds a schema-valid pending order row', () => {
    const order = createOrder(
      {
        runId: RUN,
        agent: 'trip_monitor',
        op: 'update',
        tableAlias: 'trip_steps',
        targetRef: STEP,
        patch: { start_at: '2026-12-12T10:00:00.000Z' },
        reason: 'Flight delayed 4 hours.',
        risk: 'low',
      },
      { now: NOW },
    );
    expect(order.status).toBe('pending');
    expect(order.source).toBe('agent');
    expect(order.created_at).toBe(NOW);
    expect(order.applied_at).toBeNull();
    expect(order.error).toBeNull();
    expect(order.ref.startsWith('ord_')).toBe(true);
    expect(JSON.parse(order.patch_json)).toEqual({ start_at: '2026-12-12T10:00:00.000Z' });
  });

  it('rejects a run id that is not a run ref', () => {
    expect(() =>
      createOrder(
        {
          runId: 'not-a-ref',
          agent: 'planner',
          op: 'update',
          tableAlias: 'trips',
          targetRef: STEP,
          patch: { title: 'x' },
          reason: null,
          risk: 'low',
        },
        { now: NOW },
      ),
    ).toThrow();
  });

  it('validates its input with zod', () => {
    expect(
      createOrderInputSchema.safeParse({
        runId: RUN,
        agent: 'planner',
        op: 'update',
        tableAlias: 'trips',
        targetRef: STEP,
        patch: {},
        reason: null,
        risk: 'low',
      }).success,
    ).toBe(true);
    expect(
      createOrderInputSchema.safeParse({
        runId: RUN,
        agent: 'planner',
        op: 'drop',
        tableAlias: 'trips',
        targetRef: STEP,
        patch: {},
        reason: null,
        risk: 'low',
      }).success,
    ).toBe(false);
  });
});

/* ------------------------------------------------------------------------- */
/* Status helpers                                                            */
/* ------------------------------------------------------------------------- */

describe('orders — status helpers', () => {
  it('knows pending and terminal statuses', () => {
    expect(isPendingOrder({ status: 'pending' })).toBe(true);
    expect(isPendingOrder({ status: 'approved' })).toBe(true);
    expect(isPendingOrder({ status: 'applied' })).toBe(false);
    expect(isTerminalOrderStatus('applied')).toBe(true);
    expect(isTerminalOrderStatus('rejected')).toBe(true);
    expect(isTerminalOrderStatus('failed')).toBe(true);
    expect(isTerminalOrderStatus('pending')).toBe(false);
  });
});

/* ------------------------------------------------------------------------- */
/* Patch parsing                                                             */
/* ------------------------------------------------------------------------- */

describe('orders — parsePatch', () => {
  it('parses and validates a valid update patch', () => {
    const result = parsePatch(
      'trip_steps',
      JSON.stringify({ start_at: '2026-12-12T10:00:00.000Z', status: 'confirmed' }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.patch).toEqual({ start_at: '2026-12-12T10:00:00.000Z', status: 'confirmed' });
  });

  it('keeps zero-ish values that legitimately appear in a patch', () => {
    const result = parsePatch('vehicles', JSON.stringify({ seats: 4, status: 'maintenance' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.patch['seats']).toBe(4);
  });

  it('rejects invalid JSON with reason syntax', () => {
    const result = parsePatch('trips', '{not json');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('syntax');
    expect(result.message).toContain('not valid JSON');
  });

  it('rejects a JSON array', () => {
    const result = parsePatch('trips', '[1,2,3]');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not_object');
  });

  it('rejects an empty object', () => {
    const result = parsePatch('trips', '{}');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('empty');
  });

  it('rejects an unknown table alias', () => {
    const result = parsePatch('voyages', '{"title":"x"}');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('unknown_table');
    expect(result.message).toContain('voyages');
  });

  it('rejects an unknown column', () => {
    const result = parsePatch('trips', '{"titel":"Gorillas"}');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid');
    expect(result.issues.some((issue) => issue.path === 'titel')).toBe(true);
  });

  it('rejects a wrong value type', () => {
    const result = parsePatch('trips', '{"pax":"two"}');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid');
    expect(result.issues[0]?.path).toBe('pax');
  });

  it('rejects money given as dollars', () => {
    const result = parsePatch('trajets', '{"prix_usd": 180.5}');
    expect(result.ok).toBe(false);
  });

  it('rejects an unknown enum value', () => {
    const result = parsePatch('trips', '{"status":"paid"}');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid');
  });

  it('rejects changing ref or created_at', () => {
    const refResult = parsePatch('trips', JSON.stringify({ ref: ref('trp') }));
    expect(refResult.ok).toBe(false);
    if (refResult.ok) return;
    expect(refResult.message).toContain('ref');

    const createdResult = parsePatch('trips', JSON.stringify({ created_at: NOW }));
    expect(createdResult.ok).toBe(false);
  });

  it('drops updated_at silently (the applier stamps it)', () => {
    const result = parsePatch('trips', JSON.stringify({ title: 'New title', updated_at: NOW }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.patch).toEqual({ title: 'New title' });
  });

  it('does not invent default values for absent columns', () => {
    const result = parsePatch('locations', JSON.stringify({ name: 'Rubavu' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Object.keys(result.patch)).toEqual(['name']);
  });

  it('accepts a patch on every table (column exists test)', () => {
    const samplePatches: Record<string, string> = {
      locations: JSON.stringify({ name: 'Huye' }),
      trajets: JSON.stringify({ actif: false }),
      parks: JSON.stringify({ status: 'closed', closure_reason: 'Landslide' }),
      permit_types: JSON.stringify({ daily_quota: 8 }),
      permit_inventory: JSON.stringify({ held: 3 }),
      activities: JSON.stringify({ start_time: '06:00' }),
      accommodations: JSON.stringify({ rooms_total: 12 }),
      vehicles: JSON.stringify({ status: 'broken' }),
      drivers: JSON.stringify({ status: 'on_trip' }),
      guides: JSON.stringify({ daily_rate_usd: asCents(6_000) }),
      customers: JSON.stringify({ country: 'Belgium' }),
      trips: JSON.stringify({ status: 'confirmed' }),
      trip_steps: JSON.stringify({ seq: 2 }),
      quotes: JSON.stringify({ status: 'superseded' }),
      bookings: JSON.stringify({ status: 'confirmed' }),
      invoices: JSON.stringify({ status: 'paid' }),
      payments: JSON.stringify({ status: 'failed' }),
      channel_messages: JSON.stringify({ processed: true }),
      incidents: JSON.stringify({ status: 'resolved' }),
      agent_orders: JSON.stringify({ status: 'applied' }),
      agent_logs: JSON.stringify({ duration_ms: 900 }),
      settings: JSON.stringify({ value: '20' }),
    };
    for (const [alias, patch] of Object.entries(samplePatches)) {
      const result = parsePatch(alias, patch);
      expect(result.ok, `${alias}: ${JSON.stringify(result)}`).toBe(true);
    }
  });

  it('works through parseOrderPatch on a row', () => {
    const order = agentOrderRow();
    const result = parseOrderPatch(order);
    expect(result.ok).toBe(true);
  });
});

/* ------------------------------------------------------------------------- */
/* Auto-apply policy                                                         */
/* ------------------------------------------------------------------------- */

describe('orders — isAutoApplicable', () => {
  it('applies a low-risk pending order when auto-apply is on', () => {
    expect(isAutoApplicable({ risk: 'low', status: 'pending' }, autoOn)).toBe(true);
  });

  it('never applies a low-risk order when auto-apply is off', () => {
    expect(isAutoApplicable({ risk: 'low', status: 'pending' }, autoOff)).toBe(false);
  });

  it('never auto-applies a high-risk order, even with auto-apply on', () => {
    expect(isAutoApplicable({ risk: 'high', status: 'pending' }, autoOn)).toBe(false);
  });

  it('never re-applies a terminal order', () => {
    expect(isAutoApplicable({ risk: 'low', status: 'applied' }, autoOn)).toBe(false);
    expect(isAutoApplicable({ risk: 'low', status: 'rejected' }, autoOn)).toBe(false);
    expect(isAutoApplicable({ risk: 'low', status: 'failed' }, autoOn)).toBe(false);
  });

  it('allows an approved low-risk order to be applied', () => {
    expect(isAutoApplicable({ risk: 'low', status: 'approved' }, autoOn)).toBe(true);
  });

  it('explains the decision in plain language', () => {
    expect(autoApplyReason({ risk: 'high', status: 'pending' }, autoOn)).toContain('High-risk');
    expect(autoApplyReason({ risk: 'low', status: 'pending' }, autoOff)).toContain('disabled');
    expect(autoApplyReason({ risk: 'low', status: 'pending' }, autoOn)).toContain('automatically');
    expect(autoApplyReason({ risk: 'low', status: 'applied' }, autoOn)).toContain(
      'no longer pending',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* Risk classification                                                       */
/* ------------------------------------------------------------------------- */

describe('orders — classifyRisk', () => {
  it('always makes a delete high risk', () => {
    expect(classifyRisk({ op: 'delete', tableAlias: 'trips', patch: { title: 'x' } })).toBe('high');
  });

  it('makes a money column high risk', () => {
    expect(classifyRisk({ op: 'update', tableAlias: 'trajets', patch: { prix_usd: 20_000 } })).toBe(
      'high',
    );
    expect(classifyRisk({ op: 'update', tableAlias: 'invoices', patch: { amount_usd: 1 } })).toBe(
      'high',
    );
  });

  it('makes a cancellation high risk', () => {
    expect(
      classifyRisk({ op: 'update', tableAlias: 'trips', patch: { status: 'cancelled' } }),
    ).toBe('high');
    expect(
      classifyRisk({ op: 'update', tableAlias: 'bookings', patch: { status: 'released' } }),
    ).toBe('high');
  });

  it('makes finance tables high risk by nature', () => {
    for (const tableAlias of ['quotes', 'invoices', 'payments']) {
      expect(
        classifyRisk({ op: 'update', tableAlias, patch: { explanation: 'x' } }),
        tableAlias,
      ).toBe('high');
    }
  });

  it('keeps a pure reschedule low risk', () => {
    expect(
      classifyRisk({
        op: 'update',
        tableAlias: 'trip_steps',
        patch: { start_at: '2026-12-12T10:00:00.000Z', driver_ref: STEP },
      }),
    ).toBe('low');
  });
});

/* ------------------------------------------------------------------------- */
/* API projection and patch application                                      */
/* ------------------------------------------------------------------------- */

describe('orders — toPendingOrder', () => {
  it('projects a stored row into the camelCase API shape with a validated patch', () => {
    const order = agentOrderRow();
    const pending = toPendingOrder(order);
    expect(pending.orderRef).toBe(order.ref);
    expect(pending.tableAlias).toBe('trip_steps');
    expect(pending.patch).toEqual({
      start_at: '2026-12-12T10:00:00.000Z',
      status: 'confirmed',
    });
    expect(pending.risk).toBe('low');
    expect(pending.status).toBe('pending');
    expect(pending.createdAt).toBe(NOW);
  });

  it('throws on a corrupt patch rather than serving it', () => {
    const order = { ...agentOrderRow(), patch_json: '{"nope": true}' };
    expect(() => toPendingOrder(order)).toThrow(/invalid patch_json/);
  });
});

describe('orders — applyPatchToRow', () => {
  it('merges the patch and stamps updated_at', () => {
    const row = { ref: STEP, updated_at: '2026-12-01T00:00:00.000Z', seq: 1, status: 'planned' };
    const next = applyPatchToRow(row, { seq: 2 }, NOW);
    expect(next).toEqual({ ref: STEP, updated_at: NOW, seq: 2, status: 'planned' });
  });

  it('does not mutate the source row', () => {
    const row = { ref: STEP, updated_at: '2026-12-01T00:00:00.000Z', seq: 1 };
    applyPatchToRow(row, { seq: 2 }, NOW);
    expect(row.seq).toBe(1);
    expect(row.updated_at).toBe('2026-12-01T00:00:00.000Z');
  });
});
