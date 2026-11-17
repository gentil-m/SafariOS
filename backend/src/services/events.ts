/**
 * Event publication (prompt.md §11, "Realtime").
 *
 * One place builds the shared envelope (`makeEvent`, so the schema defaults are applied and a
 * producer cannot emit a frame its consumers would reject) and one place publishes it, so a route
 * never hand-writes a frame.
 *
 * Publication never fails a business operation: if the hub is unavailable, the write still
 * stands and the client resyncs over REST.
 */
import {
  type EventEnvelope,
  type EventType,
  makeEvent,
  newRawRef,
  OPERATOR_ROOM,
  type Room,
} from '@safarios/shared';
// `shared/src/events.ts` exposes the producer-side payload type (fields with defaults may be
// omitted). The barrel only re-exports the consumer-side one, and `shared/` is not ours to edit.
import type { EventPayloadInputOf } from '@safarios/shared/events';
import { HUB_ROUTES } from '../do/realtime-hub';
import { callDo } from '../lib/http';
import { nowIso } from '../lib/time';

export class EventPublisher {
  private readonly stub: DurableObjectStub | null;

  constructor(namespace: DurableObjectNamespace | undefined) {
    this.stub = namespace === undefined ? null : namespace.get(namespace.idFromName('hub'));
  }

  /** Builds an envelope without sending it (used when a caller needs the id first). */
  build<T extends EventType>(input: {
    type: T;
    room: Room;
    data: EventPayloadInputOf<T>;
    id?: string;
    ts?: string;
  }): EventEnvelope {
    return makeEvent({
      id: input.id ?? newRawRef('evt'),
      ts: input.ts ?? nowIso(),
      room: input.room,
      type: input.type,
      data: input.data,
    });
  }

  /** Publishes one already-built envelope. */
  async publish(event: EventEnvelope): Promise<void> {
    if (this.stub === null) return;
    try {
      await callDo<{ ok: true }>(this.stub, HUB_ROUTES.publish, { event });
    } catch {
      // Realtime is best effort; REST is the source of truth for a reconnecting client.
    }
  }

  /** Builds and publishes in one call; returns the envelope for logging or tests. */
  async emit<T extends EventType>(input: {
    type: T;
    room: Room;
    data: EventPayloadInputOf<T>;
  }): Promise<EventEnvelope> {
    const event = this.build(input);
    await this.publish(event);
    return event;
  }

  /** Builds a trip-room event and publishes it to the trip room and the operator room. */
  async emitForTrip<T extends EventType>(input: {
    type: T;
    tripRef: string;
    data: EventPayloadInputOf<T>;
  }): Promise<EventEnvelope> {
    return this.emit({
      type: input.type,
      room: `trip:${input.tripRef}` as Room,
      data: input.data,
    });
  }

  /** An operator-only notification. */
  async notifyOperator(input: {
    level: 'info' | 'warning' | 'error';
    title: string;
    body: string;
  }): Promise<void> {
    await this.emit({
      type: 'notification',
      room: OPERATOR_ROOM,
      data: { ...input, audience: 'operator' },
    });
  }

  /** A tourist-facing notification, delivered to the trip room. */
  async notifyTourist(input: {
    tripRef: string;
    level: 'info' | 'warning' | 'error';
    title: string;
    body: string;
  }): Promise<void> {
    await this.emitForTrip({
      type: 'notification',
      tripRef: input.tripRef,
      data: {
        level: input.level,
        title: input.title,
        body: input.body,
        audience: 'tourist',
        tripRef: input.tripRef,
      },
    });
  }
}
