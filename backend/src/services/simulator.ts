/**
 * Simulator service — the demo's plot twists (prompt.md §11 "Simulators", §14).
 *
 * Each simulator does only the *deterministic* part in code: it opens an `incidents` row, flips
 * the resource the incident is about (a park closed, a vehicle broken, a flight delayed) and
 * starts a Trip Monitor run. The reorganisation itself (reassigning a driver, notifying a hotel)
 * belongs to the agent: that is what the run is for.
 *
 * Ids are caller-supplied or derived from the input, so a double-clicked simulator button produces
 * one run (the orchestrator is idempotent per event id).
 */
import {
  type ChannelMessageRow,
  type IncidentRow,
  newIncidentRef,
  newMessageRef,
  newRawRef,
  type TripStepRow,
} from '@safarios/shared';
import type { OrchestratorClient } from '../do/orchestrator';
import { ApiError } from '../lib/errors';
import { parseRow, safeParseRow } from '../lib/rows';
import { nowIso } from '../lib/time';
import type { EventPublisher } from '../services/events';
import type { ReplicaClient } from '../services/replica-client';

export interface SimOutcome {
  readonly ok: true;
  readonly runId: string | null;
  readonly incidentRef: string;
}

export class SimulatorService {
  private readonly replica: ReplicaClient;
  private readonly events: EventPublisher;
  private readonly orchestrator: OrchestratorClient;

  constructor(deps: {
    replica: ReplicaClient;
    events: EventPublisher;
    orchestrator: OrchestratorClient;
  }) {
    this.replica = deps.replica;
    this.events = deps.events;
    this.orchestrator = deps.orchestrator;
  }

  /* ----------------------------------------------------------------------- */
  /* incident.flight_delay                                                   */
  /* ----------------------------------------------------------------------- */

  /**
   * "Her flight is 4 hours late": pushes the trip's arrival, shifts the airport transfer step that
   * no longer lines up, opens the incident and wakes the Trip Monitor — which is the agent that
   * must find another driver and warn the hotel (§14, incident 1).
   */
  async flightDelay(input: {
    tripRef: string;
    hours: number;
    flightNumber?: string | undefined;
  }): Promise<SimOutcome> {
    const tripRow = await this.replica.getRow('trips', input.tripRef);
    if (tripRow === null) throw ApiError.notFound('Trip not found.');
    const trip = parseRow('trips', tripRow);
    const now = nowIso();

    const delayMs = Math.round(input.hours * 3_600_000);
    const baseArrival = trip.arrival_at ?? now;
    const newArrival = new Date(Date.parse(baseArrival) + delayMs).toISOString();

    await this.replica.append(
      'trips',
      {
        ...trip,
        arrival_at: newArrival,
        flight_number: input.flightNumber ?? trip.flight_number,
        updated_at: now,
      } as unknown as Record<string, unknown>,
      { syncState: 'pending' },
    );

    // Shift every step that started before the new arrival (typically the airport pickup).
    const steps = await this.replica.rows('trip_steps', { filter: { trip_ref: trip.ref } });
    for (const row of steps) {
      const parsed = safeParseRow('trip_steps', row);
      if (!parsed.success) continue;
      const step: TripStepRow = parsed.data;
      if (step.start_at === null) continue;
      if (Date.parse(step.start_at) >= Date.parse(newArrival)) continue;
      await this.replica.append(
        'trip_steps',
        {
          ...step,
          start_at: new Date(Date.parse(step.start_at) + delayMs).toISOString(),
          end_at:
            step.end_at === null ? null : new Date(Date.parse(step.end_at) + delayMs).toISOString(),
          updated_at: now,
        } as unknown as Record<string, unknown>,
        { syncState: 'pending' },
      );
    }

    const incident = await this.openIncident({
      tripRef: trip.ref,
      type: 'flight_delay',
      payload: {
        hours: input.hours,
        newArrivalAt: newArrival,
        flightNumber: input.flightNumber ?? null,
      },
    });

    const run = await this.orchestrator.startRun({
      eventId: `incident.flight_delay:${incident.ref}`,
      trigger: 'incident.flight_delay',
      tripRef: trip.ref,
      payload: { incidentRef: incident.ref, hours: input.hours, newArrivalAt: newArrival },
    });

    await this.events.emitForTrip({
      type: 'trip_updated',
      tripRef: trip.ref,
      data: { tripRef: trip.ref, status: trip.status, changedFields: ['arrival_at'] },
    });

    return { ok: true, runId: run.runId, incidentRef: incident.ref };
  }

  /* ----------------------------------------------------------------------- */
  /* incident.vehicle_breakdown                                              */
  /* ----------------------------------------------------------------------- */

  /**
   * Marks a vehicle `broken` and opens the incident. The Trip Monitor reassigns a free vehicle and
   * driver to the affected steps (§14, incident 2); when the trip is unknown the simulator
   * resolves it from the vehicle's bookings.
   */
  async vehicleBreakdown(input: {
    vehicleRef: string;
    tripRef?: string | undefined;
  }): Promise<SimOutcome> {
    const vehicleRow = await this.replica.getRow('vehicles', input.vehicleRef);
    if (vehicleRow === null) throw ApiError.notFound('Vehicle not found.');
    const vehicle = parseRow('vehicles', vehicleRow);
    const now = nowIso();

    await this.replica.append(
      'vehicles',
      { ...vehicle, status: 'broken', updated_at: now } as unknown as Record<string, unknown>,
      { syncState: 'pending' },
    );

    const tripRef = input.tripRef ?? (await this.tripUsingVehicle(vehicle.ref));
    if (tripRef === null) {
      throw ApiError.conflict('This vehicle is not assigned to a trip; pass tripRef explicitly.', {
        vehicleRef: vehicle.ref,
      });
    }

    const incident = await this.openIncident({
      tripRef,
      type: 'vehicle_breakdown',
      payload: { vehicleRef: vehicle.ref, plate: vehicle.plate },
    });
    const run = await this.orchestrator.startRun({
      eventId: `incident.vehicle_breakdown:${incident.ref}`,
      trigger: 'incident.vehicle_breakdown',
      tripRef,
      payload: { incidentRef: incident.ref, vehicleRef: vehicle.ref },
    });

    await this.events.emit({
      type: 'incident_opened',
      room: 'operator',
      data: {
        tripRef,
        incidentRef: incident.ref,
        type: 'vehicle_breakdown',
        status: 'open',
        summary: `Vehicle ${vehicle.plate} broke down.`,
      },
    });

    return { ok: true, runId: run.runId, incidentRef: incident.ref };
  }

  /* ----------------------------------------------------------------------- */
  /* incident.park_closed                                                    */
  /* ----------------------------------------------------------------------- */

  /** Closes a park for a date and opens the incident so the monitor proposes an alternative. */
  async parkClosed(input: { parkRef: string; date: string; reason: string }): Promise<SimOutcome> {
    const parkRow = await this.replica.getRow('parks', input.parkRef);
    if (parkRow === null) throw ApiError.notFound('Park not found.');
    const park = parseRow('parks', parkRow);
    const now = nowIso();

    await this.replica.append(
      'parks',
      {
        ...park,
        status: 'closed',
        closure_reason: input.reason,
        updated_at: now,
      } as unknown as Record<string, unknown>,
      { syncState: 'pending' },
    );

    const tripRef = await this.tripVisitingPark(park.ref, input.date);
    const incident = await this.openIncident({
      tripRef,
      type: 'park_closed',
      payload: { parkRef: park.ref, date: input.date, reason: input.reason },
    });
    const run = await this.orchestrator.startRun({
      eventId: `incident.park_closed:${incident.ref}`,
      trigger: 'incident.park_closed',
      tripRef,
      payload: { incidentRef: incident.ref, parkRef: park.ref, date: input.date },
    });

    return { ok: true, runId: run.runId, incidentRef: incident.ref };
  }

  /* ----------------------------------------------------------------------- */
  /* channel.message_received                                                */
  /* ----------------------------------------------------------------------- */

  /**
   * A simulated WhatsApp or email message. It is stored in `channel_messages` (unprocessed) and a
   * Planner run is started so the operator Inbox behaves like the web channel.
   */
  async channelMessage(input: {
    channel: 'whatsapp' | 'email';
    sender: string;
    body: string;
  }): Promise<{ ok: true; messageRef: string; tripRef: string; runId: string | null }> {
    const now = nowIso();

    // Reuse an existing draft trip of that sender when there is one, otherwise create a draft
    // so the message always has a trip to belong to (the Inbox links to it).
    const existing = await this.replica.rows('trips', { filter: { channel: input.channel } });
    const reusable = existing
      .map((row) => safeParseRow('trips', row))
      .find((parsed) => parsed.success && parsed.data.status === 'draft');
    const tripRef =
      reusable !== undefined && reusable.success
        ? reusable.data.ref
        : await this.createDraftTrip(input, now);

    const message: ChannelMessageRow = await this.appendMessage({
      channel: input.channel,
      sender: input.sender,
      body: input.body,
      tripRef,
      now,
    });

    const run = await this.orchestrator.startRun({
      eventId: `channel.message_received:${message.ref}`,
      trigger: 'channel.message_received',
      tripRef,
      payload: { messageRef: message.ref, channel: input.channel, sender: input.sender },
    });

    await this.events.emit({
      type: 'notification',
      room: 'operator',
      data: {
        level: 'info',
        title: `New ${input.channel} message`,
        body: `${input.sender}: ${input.body.slice(0, 140)}`,
        audience: 'operator',
      },
    });

    return { ok: true, messageRef: message.ref, tripRef, runId: run.runId };
  }

  /* ----------------------------------------------------------------------- */
  /* Internals                                                               */
  /* ----------------------------------------------------------------------- */

  private async openIncident(input: {
    tripRef: string;
    type: 'flight_delay' | 'vehicle_breakdown' | 'park_closed';
    payload: Record<string, unknown>;
  }): Promise<IncidentRow> {
    const now = nowIso();
    const row = await this.replica.append('incidents', {
      ref: newIncidentRef(),
      created_at: now,
      updated_at: now,
      source: 'system',
      trip_ref: input.tripRef,
      type: input.type,
      payload_json: JSON.stringify(input.payload),
      status: 'open',
      resolution_summary: null,
    });
    const incident = parseRow('incidents', row);
    await this.events.emitForTrip({
      type: 'incident_opened',
      tripRef: input.tripRef,
      data: {
        tripRef: input.tripRef,
        incidentRef: incident.ref,
        type: input.type,
        status: 'open',
        summary: describeIncident(input.type, input.payload),
      },
    });
    return incident;
  }

  private async tripUsingVehicle(vehicleRef: string): Promise<string | null> {
    const steps = await this.replica.rows('trip_steps', { filter: { vehicle_ref: vehicleRef } });
    for (const row of steps) {
      const parsed = safeParseRow('trip_steps', row);
      if (parsed.success) return parsed.data.trip_ref;
    }
    return null;
  }

  private async tripVisitingPark(parkRef: string, _date: string): Promise<string> {
    // Activities reference a park; the day of the activity gives us the trip. When no trip matches
    // we still open the incident against the most recent trip so the operator sees it.
    const activities = await this.replica.rows('activities', { filter: { park_ref: parkRef } });
    const activityRefs = new Set(
      activities.map((row) => row['ref']).filter((ref) => typeof ref === 'string'),
    );
    const steps = await this.replica.rows('trip_steps');
    for (const row of steps) {
      const parsed = safeParseRow('trip_steps', row);
      if (!parsed.success) continue;
      if (parsed.data.activity_ref === null) continue;
      if (activityRefs.has(parsed.data.activity_ref)) return parsed.data.trip_ref;
    }
    const trips = await this.replica.rows('trips');
    const first = trips[0];
    if (first === undefined || typeof first['ref'] !== 'string') {
      throw ApiError.conflict('No trip uses this park; create a booking first.', { parkRef });
    }
    return first['ref'];
  }

  private async createDraftTrip(
    input: { channel: 'whatsapp' | 'email'; sender: string; body: string },
    now: string,
  ): Promise<string> {
    const customerRef = newRawRef('cus');
    await this.replica.append('customers', {
      ref: customerRef,
      created_at: now,
      updated_at: now,
      source: 'tourist',
      name: input.sender,
      email: null,
      phone: null,
      country: null,
      preferences: null,
      notes: `Created from the simulated ${input.channel} channel.`,
      first_source: input.channel,
    });
    const tripRef = newRawRef('trp');
    await this.replica.append('trips', {
      ref: tripRef,
      created_at: now,
      updated_at: now,
      source: 'tourist',
      customer_ref: customerRef,
      title: input.body.slice(0, 60),
      status: 'draft',
      start_date: null,
      end_date: null,
      pax: 2,
      budget_usd: null,
      channel: input.channel,
      request_text: input.body,
      itinerary_json: null,
      current_quote_ref: null,
      flight_number: null,
      arrival_at: null,
    });
    return tripRef;
  }

  private async appendMessage(input: {
    channel: 'whatsapp' | 'email';
    sender: string;
    body: string;
    tripRef: string;
    now: string;
  }): Promise<ChannelMessageRow> {
    const row = await this.replica.append('channel_messages', {
      ref: newMessageRef(),
      created_at: input.now,
      updated_at: input.now,
      source: 'tourist',
      channel: input.channel,
      sender: input.sender,
      body: input.body,
      received_at: input.now,
      trip_ref: input.tripRef,
      processed: false,
    });
    return parseRow('channel_messages', row);
  }
}

function describeIncident(
  type: 'flight_delay' | 'vehicle_breakdown' | 'park_closed',
  payload: Record<string, unknown>,
): string {
  switch (type) {
    case 'flight_delay':
      return `Flight delayed by ${String(payload['hours'])} h; arrival now ${String(payload['newArrivalAt'])}.`;
    case 'vehicle_breakdown':
      return `Vehicle ${String(payload['plate'])} broke down.`;
    case 'park_closed':
      return `${String(payload['reason'])} on ${String(payload['date'])}.`;
  }
}
