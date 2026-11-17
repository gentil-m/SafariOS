/**
 * `EventBus` over `RealtimeHub` (prompt.md §10.2, §11 "Realtime").
 *
 * The agents publish `notification` and `incident_resolved` envelopes themselves (a hotel message, a
 * tourist warning), and the orchestrator publishes `agent_log`. Both must reach the same hub, so
 * this adapter is the one place that talks to it.
 *
 * Contract from the port: **best effort**. A hub hiccup must never fail an agent run — the REST
 * routes stay the source of truth and a reconnecting client resyncs. So this adapter validates the
 * envelope and swallows transport failures, but logs them (a silent failure would hide a broken
 * realtime path during the demo).
 */
import type { EventBus, Logger } from '@safarios/agents';
import { type EventEnvelope, parseEvent } from '@safarios/shared';
import { HUB_ROUTES } from '../../do/realtime-hub';
import { callDo } from '../../lib/http';

export class HubEventBus implements EventBus {
  private readonly namespace: DurableObjectNamespace;
  private readonly logger: Logger | undefined;

  constructor(namespace: DurableObjectNamespace | undefined, logger?: Logger) {
    this.namespace = namespace as DurableObjectNamespace;
    this.logger = logger;
  }

  /** `true` when a hub is bound; a deployment without one still runs (REST only). */
  get available(): boolean {
    return this.namespace !== undefined && this.namespace !== null;
  }

  async emit(event: EventEnvelope): Promise<void> {
    if (this.namespace === undefined || this.namespace === null) return;
    // Validate on the way out, exactly like every other producer: a bad frame is a bug in our
    // code, and the hub would reject it anyway.
    const parsed = parseEvent(event);
    if (parsed === null) {
      this.logger?.log('warn', 'dropped an invalid realtime envelope', { type: event.type });
      return;
    }
    try {
      await callDo<{ ok: true }>(
        this.namespace.get(this.namespace.idFromName('hub')),
        HUB_ROUTES.publish,
        {
          event: parsed,
        },
      );
    } catch (error) {
      this.logger?.log('warn', 'realtime publish failed (best effort)', {
        type: event.type,
        room: event.room,
        message: error instanceof Error ? error.message : 'unknown error',
      });
    }
  }
}

/** An `EventBus` that records instead of publishing — used by the smoke script and the tests. */
export function createRecordingEventBus(): EventBus & { readonly events: EventEnvelope[] } {
  const events: EventEnvelope[] = [];
  return {
    events,
    async emit(event) {
      events.push(event);
    },
  };
}
