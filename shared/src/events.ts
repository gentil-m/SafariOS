/**
 * Realtime envelope and payloads (prompt.md section 11, "Realtime").
 *
 * Envelope: `{ id, type, ts, room, data }`. Rooms are the literal `operator` or a trip room
 * named `trip:<ref>`. `type` is one of the eleven values of section 11; `data` is a
 * zod-discriminated union keyed on the same `type`, so a subscriber narrows the payload with
 * a single `switch`.
 *
 * The envelope is what the backend publishes (RealtimeHub → WebSocket/SSE/polling) and what
 * the Peg and the tourist app consume; it is platform-agnostic, no Worker types here.
 */
import { z } from 'zod';
import { type Cents, centsSchema } from './money';
import { isoDateTimeSchema, refSchema } from './schema/common';
import {
  bookingStatusSchema,
  incidentStatusSchema,
  orderStatusSchema,
  paymentStatusSchema,
  tripStatusSchema,
} from './schema/tables';

/* ------------------------------------------------------------------------- */
/* Event types and rooms                                                     */
/* ------------------------------------------------------------------------- */

export const EVENT_TYPES = [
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
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export const eventTypeSchema = z.enum(EVENT_TYPES);

/** The two room families. `operator` is a literal; trip rooms are `trip:<ref>`. */
export const OPERATOR_ROOM = 'operator';
export type Room = 'operator' | `trip:${string}`;

export const roomSchema = z
  .string()
  .refine((value) => value === OPERATOR_ROOM || /^trip:trp_[0-9A-HJKMNP-TV-Z]{26}$/.test(value), {
    message: 'Room must be "operator" or "trip:<tripRef>"',
  })
  .transform((value) => value as Room);

/** Builds a trip room from a trip ref. */
export function tripRoom(tripRef: string): Room {
  return `trip:${tripRef}`;
}

/* ------------------------------------------------------------------------- */
/* Payloads                                                                  */
/* ------------------------------------------------------------------------- */

/** Agent action log entry (section 10.2). */
export const agentLogPayloadSchema = z.object({
  runId: refSchema,
  agent: z.string().min(1),
  tool: z.string().min(1),
  status: z.enum(['ok', 'error', 'timeout']),
  durationMs: z.number().int().min(0),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  /** Trip the call relates to, when there is one. */
  tripRef: refSchema.optional(),
});
export type AgentLogPayload = z.infer<typeof agentLogPayloadSchema>;

/** An order row was added by an agent. */
export const orderCreatedPayloadSchema = z.object({
  orderRef: refSchema,
  runId: refSchema,
  agent: z.string().min(1),
  tableAlias: z.string().min(1),
  targetRef: z.string().min(1),
  op: z.enum(['update', 'delete']),
  risk: z.enum(['low', 'high']),
  status: orderStatusSchema,
  reason: z.string().nullable(),
});
export type OrderCreatedPayload = z.infer<typeof orderCreatedPayloadSchema>;

/** The Peg applied (or refused) an order. */
export const orderResultPayloadSchema = z.object({
  orderRef: refSchema,
  runId: refSchema,
  status: z.enum(['applied', 'rejected', 'failed']),
  error: z.string().nullable().optional(),
  tripRef: refSchema.optional(),
});
export type OrderResultPayload = z.infer<typeof orderResultPayloadSchema>;

/** A trip row changed. */
export const tripUpdatedPayloadSchema = z.object({
  tripRef: refSchema,
  status: tripStatusSchema,
  /** Changed column names, for a cheap "what changed" badge in the UI. */
  changedFields: z.array(z.string()).default([]),
});
export type TripUpdatedPayload = z.infer<typeof tripUpdatedPayloadSchema>;

/** A new quote version is ready for the tourist. */
export const quoteReadyPayloadSchema = z.object({
  tripRef: refSchema,
  quoteRef: refSchema,
  version: z.number().int().min(1),
  totalCents: centsSchema,
  depositCents: centsSchema,
  touristNotes: z.array(z.string()).default([]),
});
export type QuoteReadyPayload = z.infer<typeof quoteReadyPayloadSchema>;

/** A payment changed state. */
export const paymentUpdatedPayloadSchema = z.object({
  tripRef: refSchema,
  paymentRef: refSchema,
  status: paymentStatusSchema,
  amountCents: centsSchema,
  method: z.enum(['momo', 'card', 'cash', 'bank']),
  provider: z.enum(['simulator', 'flutterwave', 'saspay', 'manual']),
});
export type PaymentUpdatedPayload = z.infer<typeof paymentUpdatedPayloadSchema>;

/** A booking hold was created, confirmed or released. */
export const bookingUpdatedPayloadSchema = z.object({
  tripRef: refSchema,
  bookingRef: refSchema,
  kind: z.enum(['room', 'permit', 'vehicle', 'driver', 'guide']),
  resourceRef: z.string().min(1),
  status: bookingStatusSchema,
  dateFrom: z.string(),
  dateTo: z.string(),
});
export type BookingUpdatedPayload = z.infer<typeof bookingUpdatedPayloadSchema>;

/** An incident was opened by the Trip Monitor or a simulator. */
export const incidentOpenedPayloadSchema = z.object({
  tripRef: refSchema,
  incidentRef: refSchema,
  type: z.enum(['flight_delay', 'vehicle_breakdown', 'park_closed']),
  status: incidentStatusSchema,
  summary: z.string(),
});
export type IncidentOpenedPayload = z.infer<typeof incidentOpenedPayloadSchema>;

/** An incident was resolved (or escalated to the operator). */
export const incidentResolvedPayloadSchema = z.object({
  tripRef: refSchema,
  incidentRef: z.string().min(1),
  status: z.enum(['resolved', 'needs_operator']),
  resolutionSummary: z.string().nullable(),
});
export type IncidentResolvedPayload = z.infer<typeof incidentResolvedPayloadSchema>;

/** Free-form notification for the operator or the tourist. */
export const notificationPayloadSchema = z.object({
  level: z.enum(['info', 'warning', 'error']),
  title: z.string().min(1),
  body: z.string(),
  /** Audience of the message; `tourist` notifications also go to the trip room. */
  audience: z.enum(['operator', 'tourist']).default('operator'),
  tripRef: refSchema.optional(),
});
export type NotificationPayload = z.infer<typeof notificationPayloadSchema>;

/** Sync progress report between the Peg and the backend. */
export const syncStatusPayloadSchema = z.object({
  table: z.string().min(1),
  /** `snapshot` for a full replace, `delta` for one row. */
  mode: z.enum(['snapshot', 'delta']),
  rows: z.number().int().min(0),
  ok: z.boolean(),
  error: z.string().nullable().optional(),
});
export type SyncStatusPayload = z.infer<typeof syncStatusPayloadSchema>;

/* ------------------------------------------------------------------------- */
/* Envelope                                                                  */
/* ------------------------------------------------------------------------- */

const envelopeBase = {
  /** Unique event id (ULID-derived ref), used for de-duplication by consumers. */
  id: z.string().min(1),
  /** Server timestamp, ISO 8601 UTC. */
  ts: isoDateTimeSchema,
  room: z.string().min(1),
};

/**
 * Discriminated payload union, keyed on `type`. Each member is a full envelope so
 * `safeParse` of an incoming frame gives a narrowed `data`.
 */
export const eventEnvelopeSchema = z.discriminatedUnion('type', [
  z.object({ ...envelopeBase, type: z.literal('agent_log'), data: agentLogPayloadSchema }),
  z.object({ ...envelopeBase, type: z.literal('order_created'), data: orderCreatedPayloadSchema }),
  z.object({ ...envelopeBase, type: z.literal('order_result'), data: orderResultPayloadSchema }),
  z.object({ ...envelopeBase, type: z.literal('trip_updated'), data: tripUpdatedPayloadSchema }),
  z.object({ ...envelopeBase, type: z.literal('quote_ready'), data: quoteReadyPayloadSchema }),
  z.object({
    ...envelopeBase,
    type: z.literal('payment_updated'),
    data: paymentUpdatedPayloadSchema,
  }),
  z.object({
    ...envelopeBase,
    type: z.literal('booking_updated'),
    data: bookingUpdatedPayloadSchema,
  }),
  z.object({
    ...envelopeBase,
    type: z.literal('incident_opened'),
    data: incidentOpenedPayloadSchema,
  }),
  z.object({
    ...envelopeBase,
    type: z.literal('incident_resolved'),
    data: incidentResolvedPayloadSchema,
  }),
  z.object({ ...envelopeBase, type: z.literal('notification'), data: notificationPayloadSchema }),
  z.object({ ...envelopeBase, type: z.literal('sync_status'), data: syncStatusPayloadSchema }),
]);

export type EventEnvelope = z.infer<typeof eventEnvelopeSchema>;
export type EventEnvelopeOf<T extends EventType> = Extract<EventEnvelope, { type: T }>;
export type EventPayloadOf<T extends EventType> = EventEnvelopeOf<T>['data'];

/**
 * Payload as a producer writes it: fields with a schema default (`touristNotes`,
 * `audience`, `changedFields`) may be omitted; `makeEvent` and the parser fill them in.
 */
export type EventPayloadInputOf<T extends EventType> = z.input<EventEnvelopeOf<T>['data']>;

/**
 * Builds a typed envelope. `id` and `ts` are passed in so this stays pure and testable
 * (no clock, no randomness). The envelope is validated on the way out, so schema defaults
 * (`touristNotes`, `audience`, `changedFields`) are applied and a producer cannot emit a
 * frame its own consumers would reject.
 */
export function makeEvent<T extends EventType>(input: {
  id: string;
  ts: string;
  room: Room;
  type: T;
  data: EventPayloadInputOf<T>;
}): EventEnvelopeOf<T> {
  const parsed = eventEnvelopeSchema.parse({
    id: input.id,
    ts: input.ts,
    room: input.room,
    type: input.type,
    data: input.data,
  });
  return parsed as EventEnvelopeOf<T>;
}

/** Parses an incoming frame; returns `null` instead of throwing on malformed data. */
export function parseEvent(value: unknown): EventEnvelope | null {
  const parsed = eventEnvelopeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Total on a quote event, typed as cents for consumers that sum money. */
export function quoteTotal(event: EventEnvelopeOf<'quote_ready'>): Cents {
  return event.data.totalCents;
}
