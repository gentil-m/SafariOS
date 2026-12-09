import type { Itinerary } from '@safarios/shared';
import { describe, expect, it } from 'vitest';
import { syncExistingStepsFromItinerary } from '../src/agents/materialise';

describe('syncExistingStepsFromItinerary', () => {
  it('patches night accommodation when the revision changes the hotel', async () => {
    const orders: { patch: Record<string, unknown> }[] = [];
    const itinerary: Itinerary = {
      templateRef: 'tpl_x',
      templateName: 'Trip',
      startDate: '2026-12-05',
      endDate: '2026-12-10',
      pax: 2,
      days: [
        {
          day: 4,
          date: '2026-12-08',
          steps: [{ kind: 'night', id: 'stp_n4', accommodationRef: 'acc_budget', rooms: 1 }],
        },
      ],
    };
    const synced = await syncExistingStepsFromItinerary({
      tripRef: 'trp_test',
      runId: 'run_01JBH7Z3ZK8Q4W9N2M5T6R7V8Z',
      itinerary,
      existing: [
        {
          ref: 'stp_row',
          trip_ref: 'trp_test',
          day: 4,
          seq: 1,
          kind: 'night',
          accommodation_ref: 'acc_luxury',
          rooms: 1,
        },
      ],
      trajetByRef: new Map(),
      activityByRef: new Map(),
      accommodationByRef: new Map([['acc_budget', { ref: 'acc_budget', name: 'Budget' } as never]]),
      writer: {
        appendRecord: async () => ({ ref: 'stp_created', deduplicated: false }),
        appendOrder: async (order) => {
          orders.push({ patch: order.patch });
          return { ref: 'ord_created', deduplicated: false };
        },
      },
      logger: { log: () => {} },
      nowIso: '2026-01-01T00:00:00.000Z',
    });
    expect(synced).toBe(1);
    expect(orders[0]?.patch['accommodation_ref']).toBe('acc_budget');
  });
});
