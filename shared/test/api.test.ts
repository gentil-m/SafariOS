import { describe, expect, it } from 'vitest';
import {
  API_ERROR_CODES,
  API_ERROR_STATUS,
  apiError,
  apiErrorSchema,
  paginationQuerySchema,
  validationError,
} from '../src/api/common';
import { operatorCommandBodySchema } from '../src/api/operator';
import {
  agentLogsQuerySchema,
  channelMessageBodySchema,
  flightDelayBodySchema,
  healthResponseSchema,
  parkClosedBodySchema,
  realtimeQuerySchema,
  vehicleBreakdownBodySchema,
} from '../src/api/sim';
import {
  claimOrderResponseSchema,
  deltaBodySchema,
  orderAlreadyClaimedSchema,
  orderResultBodySchema,
  ordersQuerySchema,
  snapshotBodySchema,
  syncOrderSchema,
} from '../src/api/sync';
import {
  acceptQuoteBodySchema,
  assistantQuestionBodySchema,
  createPaymentBodySchema,
  tripRequestBodySchema,
  tripViewSchema,
} from '../src/api/tourist';

const TRIP = 'trp_01JBH7Z3ZK8Q4W9N2M5T6R7V8Y';

describe('api — errors', () => {
  it('has a status for every code', () => {
    for (const code of API_ERROR_CODES) {
      expect(API_ERROR_STATUS[code], code).toBeGreaterThanOrEqual(400);
    }
  });

  it('builds the canonical error object', () => {
    const body = apiError('route_not_offered', 'Route not offered', { from: 'Kigali', to: 'Goma' });
    expect(body).toEqual({
      error: {
        code: 'route_not_offered',
        message: 'Route not offered',
        details: { from: 'Kigali', to: 'Goma' },
      },
    });
    expect(apiErrorSchema.safeParse(body).success).toBe(true);
  });

  it('omits details when there are none', () => {
    expect(apiError('not_found', 'Trip not found')).toEqual({
      error: { code: 'not_found', message: 'Trip not found' },
    });
  });

  it('maps a ZodError to a validation error with field paths', () => {
    const parsed = tripRequestBodySchema.safeParse({ customer: { name: '' }, text: '' });
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const body = validationError(parsed.error);
    expect(body.error.code).toBe('validation_failed');
    const details = body.error.details as { path: string; message: string }[];
    expect(details.length).toBeGreaterThan(0);
    expect(details.some((item) => item.path.startsWith('customer'))).toBe(true);
  });
});

describe('api — query helpers', () => {
  it('coerces and bounds pagination', () => {
    expect(paginationQuerySchema.parse({})).toEqual({ limit: 50, offset: 0 });
    expect(paginationQuerySchema.parse({ limit: '10', offset: '5' })).toEqual({
      limit: 10,
      offset: 5,
    });
    expect(paginationQuerySchema.safeParse({ limit: '1000' }).success).toBe(false);
  });
});

describe('api — tourist', () => {
  it('accepts a minimal trip request and defaults the channel', () => {
    const parsed = tripRequestBodySchema.parse({
      customer: { name: 'Sarah Miller', email: 'sarah@example.com' },
      text: '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000.',
    });
    expect(parsed.channel).toBe('web');
    expect(parsed.pax).toBeUndefined();
  });

  it('rejects a malformed email and a non-integer budget', () => {
    expect(
      tripRequestBodySchema.safeParse({
        customer: { name: 'Sarah', email: 'not-an-email' },
        text: 'hi',
      }).success,
    ).toBe(false);
    expect(
      tripRequestBodySchema.safeParse({
        customer: { name: 'Sarah', email: 's@example.com' },
        text: 'hi',
        budgetUsd: 4000.5,
      }).success,
    ).toBe(false);
  });

  it('requires a phone for momo payments and card metadata for card', () => {
    expect(createPaymentBodySchema.safeParse({ method: 'card' }).success).toBe(false);
    expect(createPaymentBodySchema.safeParse({ method: 'momo' }).success).toBe(false);
    expect(
      createPaymentBodySchema.safeParse({ method: 'momo', phone: '+250788000000' }).success,
    ).toBe(true);
    expect(
      createPaymentBodySchema.safeParse({
        method: 'card',
        card: {
          cardholderName: 'Sarah Miller',
          last4: '4242',
          expMonth: '12',
          expYear: '28',
          billing: { street: '1 KG 9 Ave', city: 'Kigali', postal: '00000', country: 'RW' },
        },
      }).success,
    ).toBe(true);
  });

  it('validates the accept-quote and assistant bodies', () => {
    expect(acceptQuoteBodySchema.safeParse({ quoteRef: 'quo_x' }).success).toBe(true);
    expect(acceptQuoteBodySchema.safeParse({}).success).toBe(false);
    expect(
      assistantQuestionBodySchema.safeParse({ question: 'What time is pickup?' }).success,
    ).toBe(true);
    expect(assistantQuestionBodySchema.safeParse({ question: '' }).success).toBe(false);
  });

  it('parses a full TripView', () => {
    const view = {
      tripRef: TRIP,
      title: 'Gorillas + Lake Kivu',
      status: 'quoted',
      pax: 2,
      startDate: '2026-12-12',
      endDate: '2026-12-17',
      budgetCents: 400_000,
      itinerary: null,
      quote: {
        quoteRef: 'quo_01JBH7Z3ZK8Q4W9N2M5T6R7V8A',
        version: 1,
        status: 'sent',
        currency: 'USD',
        subtotalCents: 18_000,
        marginCents: 2_700,
        taxCents: 3_726,
        totalCents: 24_426,
        depositCents: 7_328,
        lines: [
          {
            kind: 'transfer',
            label: 'Kigali → Musanze',
            partnerCostCents: 18_000,
            detail: '150 min, 4x4, 1 vehicle',
            touristNotes: ['2h30 drive.'],
          },
        ],
        touristNotes: ['2h30 drive.'],
        explanation: null,
      },
      touristNotes: ['2h30 drive.'],
      steps: [],
      contacts: {
        operatorName: 'Safari OS',
        operatorPhone: null,
        operatorEmail: null,
        driver: null,
        guide: null,
      },
      bookings: [],
      incidents: [],
      updatedAt: '2026-12-11T05:00:00.000Z',
    };
    expect(tripViewSchema.safeParse(view).success).toBe(true);
  });
});

describe('api — sync', () => {
  it('accepts a snapshot body with opaque rows', () => {
    expect(snapshotBodySchema.safeParse({ table: 'trips', rows: [{ ref: TRIP }] }).success).toBe(
      true,
    );
    expect(snapshotBodySchema.safeParse({ table: 'voyages', rows: [] }).success).toBe(false);
  });

  it('accepts a delta body for upsert and delete', () => {
    expect(
      deltaBodySchema.safeParse({ table: 'trips', op: 'upsert', row: { ref: TRIP } }).success,
    ).toBe(true);
    expect(deltaBodySchema.safeParse({ table: 'trips', op: 'delete', row: TRIP }).success).toBe(
      true,
    );
    expect(deltaBodySchema.safeParse({ table: 'trips', op: 'truncate', row: {} }).success).toBe(
      false,
    );
  });

  it('defaults the orders query to pending', () => {
    expect(ordersQuerySchema.parse({})).toEqual({ status: 'pending', limit: 50 });
  });

  it('parses an order result body', () => {
    expect(orderResultBodySchema.safeParse({ orderRef: 'ord_x', status: 'applied' }).success).toBe(
      true,
    );
    expect(orderResultBodySchema.safeParse({ orderRef: 'ord_x', status: 'pending' }).success).toBe(
      false,
    );
  });

  it('declares the sync order shape the Peg applies', () => {
    const order = {
      orderRef: 'ord_01JBH7Z3ZK8Q4W9N2M5T6R7V8B',
      runId: 'run_01JBH7Z3ZK8Q4W9N2M5T6R7V8Z',
      agent: 'trip_monitor',
      op: 'update',
      tableAlias: 'trip_steps',
      targetRef: 'stp_01JBH7Z3ZK8Q4W9N2M5T6R7V8C',
      patch: { status: 'confirmed' },
      reason: 'Flight delayed.',
      risk: 'low',
      status: 'pending',
      createdAt: '2026-12-11T05:00:00.000Z',
    };
    expect(syncOrderSchema.safeParse(order).success).toBe(true);
  });

  it('declares the claim step and its 409 conflict body', () => {
    const order = {
      orderRef: 'ord_01JBH7Z3ZK8Q4W9N2M5T6R7V8B',
      runId: 'run_01JBH7Z3ZK8Q4W9N2M5T6R7V8Z',
      agent: 'trip_monitor',
      op: 'update',
      tableAlias: 'trip_steps',
      targetRef: 'stp_01JBH7Z3ZK8Q4W9N2M5T6R7V8C',
      patch: { status: 'confirmed' },
      reason: null,
      risk: 'low',
      status: 'applied',
      createdAt: '2026-12-11T05:00:00.000Z',
    };
    expect(claimOrderResponseSchema.safeParse({ order, claimedBy: 'peg-session-1' }).success).toBe(
      true,
    );
    expect(
      orderAlreadyClaimedSchema.safeParse({
        error: {
          code: 'conflict',
          message: 'Order already claimed',
          details: { orderRef: order.orderRef, status: 'applied' },
        },
      }).success,
    ).toBe(true);
    // A claim response without a session id is rejected: the Peg must echo who owns it.
    expect(claimOrderResponseSchema.safeParse({ order }).success).toBe(false);
  });
});

describe('api — operator', () => {
  it('discriminates the three MVP commands', () => {
    expect(
      operatorCommandBodySchema.safeParse({ command: 'who_is_free', args: { date: '2026-12-12' } })
        .success,
    ).toBe(true);
    expect(operatorCommandBodySchema.safeParse({ command: 'remind_unpaid' }).success).toBe(true);
    expect(
      operatorCommandBodySchema.safeParse({ command: 'report', args: { period: 'week' } }).success,
    ).toBe(true);
    expect(operatorCommandBodySchema.safeParse({ command: 'refund_everything' }).success).toBe(
      false,
    );
  });

  it('requires a date for who_is_free', () => {
    expect(operatorCommandBodySchema.safeParse({ command: 'who_is_free', args: {} }).success).toBe(
      false,
    );
  });
});

describe('api — simulators, logs, health, realtime', () => {
  it('validates the four simulators', () => {
    expect(flightDelayBodySchema.safeParse({ tripRef: TRIP, hours: 4 }).success).toBe(true);
    expect(flightDelayBodySchema.safeParse({ tripRef: TRIP, hours: -1 }).success).toBe(false);
    expect(vehicleBreakdownBodySchema.safeParse({ vehicleRef: 'veh_x' }).success).toBe(true);
    expect(parkClosedBodySchema.safeParse({ parkRef: 'prk_x', date: '2026-12-13' }).success).toBe(
      true,
    );
    expect(parkClosedBodySchema.parse({ parkRef: 'prk_x', date: '2026-12-13' }).reason).toBe(
      'Closed by weather',
    );
    expect(
      channelMessageBodySchema.safeParse({
        channel: 'whatsapp',
        sender: '+250788000000',
        body: 'Hello',
      }).success,
    ).toBe(true);
    expect(
      channelMessageBodySchema.safeParse({ channel: 'sms', sender: 'x', body: 'y' }).success,
    ).toBe(false);
  });

  it('validates the agent log query', () => {
    expect(agentLogsQuerySchema.parse({})).toEqual({ limit: 100 });
    expect(agentLogsQuerySchema.safeParse({ since: 'nope' }).success).toBe(false);
  });

  it('parses a health payload', () => {
    const health = {
      ok: true,
      version: '0.0.0',
      dataMode: 'local-seed',
      demoMode: true,
      paymentProvider: 'simulator',
      tables: [{ table: 'trips', rows: 8, lastSyncAt: null }],
      now: '2026-12-11T05:00:00.000Z',
    };
    expect(healthResponseSchema.safeParse(health).success).toBe(true);
  });

  it('validates the realtime handshake', () => {
    expect(realtimeQuerySchema.safeParse({ room: 'operator', token: 'abc' }).success).toBe(true);
    expect(realtimeQuerySchema.safeParse({ room: 'operator' }).success).toBe(false);
  });
});
