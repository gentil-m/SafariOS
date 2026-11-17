import { describe, expect, it } from 'vitest';
import {
  EVENT_TYPES,
  type EventEnvelope,
  eventEnvelopeSchema,
  makeEvent,
  OPERATOR_ROOM,
  parseEvent,
  quoteTotal,
  roomSchema,
  tripRoom,
} from '../src/events';
import { asCents } from '../src/money';

const TS = '2026-12-11T05:00:00.000Z';
const ID = 'evt_01JBH7Z3ZK8Q4W9N2M5T6R7V8X';
const TRIP = 'trp_01JBH7Z3ZK8Q4W9N2M5T6R7V8Y';
const RUN = 'run_01JBH7Z3ZK8Q4W9N2M5T6R7V8Z';

describe('events — rooms', () => {
  it('accepts the operator room and trip rooms', () => {
    expect(roomSchema.parse(OPERATOR_ROOM)).toBe('operator');
    expect(roomSchema.parse(`trip:${TRIP}`)).toBe(`trip:${TRIP}`);
    expect(tripRoom(TRIP)).toBe(`trip:${TRIP}`);
  });

  it('rejects anything else', () => {
    expect(roomSchema.safeParse('operators').success).toBe(false);
    expect(roomSchema.safeParse('trip:').success).toBe(false);
    expect(roomSchema.safeParse('trip:not-a-ref').success).toBe(false);
  });
});

describe('events — envelope', () => {
  it('declares exactly the eleven types of section 11', () => {
    expect(EVENT_TYPES).toHaveLength(11);
    expect([...EVENT_TYPES]).toEqual([
      'agent_log',
      'order_created',
      'order_result',
      'trip_updated',
      'quote_ready',
      'payment_updated',
      'booking_updated',
      'incident_opened',
      'incident_resolved',
      'notification',
      'sync_status',
    ]);
  });

  it('builds and parses an agent_log event', () => {
    const event = makeEvent({
      id: ID,
      ts: TS,
      room: OPERATOR_ROOM,
      type: 'agent_log',
      data: {
        runId: RUN,
        agent: 'planner',
        tool: 'get_trajet',
        status: 'ok',
        durationMs: 12,
        input: { from: 'Kigali', to: 'Musanze' },
        output: { offered: true },
      },
    });
    expect(event.type).toBe('agent_log');
    const parsed = parseEvent(JSON.parse(JSON.stringify(event)));
    expect(parsed).toEqual(event);
  });

  it('builds a quote_ready event with cents amounts', () => {
    const event = makeEvent({
      id: ID,
      ts: TS,
      room: tripRoom(TRIP),
      type: 'quote_ready',
      data: {
        tripRef: TRIP,
        quoteRef: 'quo_01JBH7Z3ZK8Q4W9N2M5T6R7V8A',
        version: 2,
        totalCents: asCents(400_000),
        depositCents: asCents(120_000),
        touristNotes: ['Long drive: water and breaks.'],
      },
    });
    expect(quoteTotal(event)).toBe(400_000);
    expect(parseEvent(event)).toEqual(event);
  });

  it('parses every event type (each payload is exercised once)', () => {
    const events: unknown[] = [
      makeEvent({
        id: ID,
        ts: TS,
        room: OPERATOR_ROOM,
        type: 'agent_log',
        data: { runId: RUN, agent: 'planner', tool: 't', status: 'ok', durationMs: 1 },
      }),
      makeEvent({
        id: ID,
        ts: TS,
        room: OPERATOR_ROOM,
        type: 'order_created',
        data: {
          orderRef: 'ord_01JBH7Z3ZK8Q4W9N2M5T6R7V8B',
          runId: RUN,
          agent: 'trip_monitor',
          tableAlias: 'trip_steps',
          targetRef: 'stp_01JBH7Z3ZK8Q4W9N2M5T6R7V8C',
          op: 'update',
          risk: 'low',
          status: 'pending',
          reason: 'Flight delayed.',
        },
      }),
      makeEvent({
        id: ID,
        ts: TS,
        room: OPERATOR_ROOM,
        type: 'order_result',
        data: { orderRef: 'ord_01JBH7Z3ZK8Q4W9N2M5T6R7V8B', runId: RUN, status: 'applied' },
      }),
      makeEvent({
        id: ID,
        ts: TS,
        room: tripRoom(TRIP),
        type: 'trip_updated',
        data: { tripRef: TRIP, status: 'confirmed', changedFields: ['status'] },
      }),
      makeEvent({
        id: ID,
        ts: TS,
        room: tripRoom(TRIP),
        type: 'quote_ready',
        data: {
          tripRef: TRIP,
          quoteRef: 'quo_01JBH7Z3ZK8Q4W9N2M5T6R7V8A',
          version: 1,
          totalCents: asCents(100),
          depositCents: asCents(30),
        },
      }),
      makeEvent({
        id: ID,
        ts: TS,
        room: tripRoom(TRIP),
        type: 'payment_updated',
        data: {
          tripRef: TRIP,
          paymentRef: 'pay_01JBH7Z3ZK8Q4W9N2M5T6R7V8D',
          status: 'succeeded',
          amountCents: asCents(120_000),
          method: 'momo',
          provider: 'simulator',
        },
      }),
      makeEvent({
        id: ID,
        ts: TS,
        room: tripRoom(TRIP),
        type: 'booking_updated',
        data: {
          tripRef: TRIP,
          bookingRef: 'bkg_01JBH7Z3ZK8Q4W9N2M5T6R7V8E',
          kind: 'room',
          resourceRef: 'acc_01JBH7Z3ZK8Q4W9N2M5T6R7V8F',
          status: 'held',
          dateFrom: '2026-12-12',
          dateTo: '2026-12-13',
        },
      }),
      makeEvent({
        id: ID,
        ts: TS,
        room: tripRoom(TRIP),
        type: 'incident_opened',
        data: {
          tripRef: TRIP,
          incidentRef: 'inc_01JBH7Z3ZK8Q4W9N2M5T6R7V8G',
          type: 'flight_delay',
          status: 'open',
          summary: 'Flight KL 0547 delayed 4 hours.',
        },
      }),
      makeEvent({
        id: ID,
        ts: TS,
        room: tripRoom(TRIP),
        type: 'incident_resolved',
        data: {
          tripRef: TRIP,
          incidentRef: 'inc_01JBH7Z3ZK8Q4W9N2M5T6R7V8G',
          status: 'resolved',
          resolutionSummary: 'Transfer shifted, driver reassigned.',
        },
      }),
      makeEvent({
        id: ID,
        ts: TS,
        room: OPERATOR_ROOM,
        type: 'notification',
        data: { level: 'info', title: 'Quote sent', body: 'Quote v2 sent to Sarah.' },
      }),
      makeEvent({
        id: ID,
        ts: TS,
        room: OPERATOR_ROOM,
        type: 'sync_status',
        data: { table: 'trips', mode: 'snapshot', rows: 8, ok: true },
      }),
    ];
    for (const event of events) {
      const parsed = parseEvent(event);
      expect(parsed, JSON.stringify(event)).not.toBeNull();
    }
  });

  it('returns null instead of throwing on malformed frames', () => {
    expect(parseEvent(null)).toBeNull();
    expect(parseEvent({})).toBeNull();
    expect(parseEvent({ id: ID, ts: TS, room: OPERATOR_ROOM, type: 'nope', data: {} })).toBeNull();
    expect(
      parseEvent({
        id: ID,
        ts: 'not-a-date',
        room: OPERATOR_ROOM,
        type: 'notification',
        data: { level: 'info', title: 'x', body: 'y' },
      }),
    ).toBeNull();
  });

  it('rejects a payload of the wrong type', () => {
    const wrong = {
      id: ID,
      ts: TS,
      room: OPERATOR_ROOM,
      type: 'quote_ready',
      data: { tripRef: TRIP, quoteRef: 'x', version: 0, totalCents: 10, depositCents: 1 },
    };
    expect(eventEnvelopeSchema.safeParse(wrong).success).toBe(false);
  });

  it('narrows on the type discriminant', () => {
    const event: EventEnvelope = makeEvent({
      id: ID,
      ts: TS,
      room: OPERATOR_ROOM,
      type: 'notification',
      data: {
        level: 'warning',
        title: 'Sync late',
        body: 'No sync for 5 minutes.',
        audience: 'operator',
      },
    });
    if (event.type === 'notification') {
      expect(event.data.level).toBe('warning');
    } else {
      throw new Error('expected a notification');
    }
  });
});
