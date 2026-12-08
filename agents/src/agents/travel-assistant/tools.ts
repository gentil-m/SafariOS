/**
 * Travel Assistant tools (prompt.md §10, agent 6). **Read-only, by construction**: there is no
 * write tool here and no writer is reached, so the tourist-facing agent cannot book, cancel or
 * change anything even if the model tries.
 */

import { formatUsd } from '@safarios/shared';
import { z } from 'zod';
import { readOne, readTable } from '../../data/rows';
import { loadTrip } from '../../domain/catalogue';
import { fail, succeed } from '../../errors';
import type { AgentContext } from '../../ports';
import { kigaliDate } from '../../time';
import { defineTool, type ToolSpec } from '../../tools/define';
import { searchRouteServicesTool } from '../route-services-tool';

const tripInput = z.object({}).strict();
const todayInput = z
  .object({
    date: z.string().min(10).optional().describe('Day to read, YYYY-MM-DD; defaults to today.'),
  })
  .strict();
const contactsInput = z.object({}).strict();
const notesInput = z.object({}).strict();

async function requireTrip(context: AgentContext) {
  if (context.tripRef === null) return null;
  return loadTrip(context, context.tripRef);
}

async function getTripHandler(_input: Record<string, never>, context: AgentContext) {
  const bundle = await requireTrip(context);
  if (bundle === null) return fail('invalid_state', 'No trip in this conversation.');

  const quote =
    bundle.trip.current_quote_ref === null
      ? null
      : (bundle.quotes.find((row) => row.ref === bundle.trip.current_quote_ref) ?? null);

  return succeed({
    tripRef: bundle.trip.ref,
    title: bundle.trip.title,
    status: bundle.trip.status,
    startDate: bundle.trip.start_date,
    endDate: bundle.trip.end_date,
    pax: bundle.trip.pax,
    flightNumber: bundle.trip.flight_number,
    arrivalAt: bundle.trip.arrival_at,
    quote:
      quote === null
        ? null
        : {
            quoteRef: quote.ref,
            version: quote.version,
            status: quote.status,
            totalCents: quote.total_usd,
            depositCents: quote.deposit_usd,
            explanation: quote.explanation,
          },
    bookings: bundle.bookings.map((booking) => ({
      kind: booking.kind,
      resourceRef: booking.resource_ref,
      dateFrom: booking.date_from,
      dateTo: booking.date_to,
      status: booking.status,
    })),
    incidents: bundle.invoices.length === 0 ? [] : undefined,
  });
}

async function getTodayScheduleHandler(
  input: { date?: string | undefined },
  context: AgentContext,
) {
  const bundle = await requireTrip(context);
  if (bundle === null) return fail('invalid_state', 'No trip in this conversation.');
  const date = input.date ?? context.clock.todayKigali();

  const [activities, accommodations, drivers, guides, vehicles, incidents] = await Promise.all([
    readTable(context.replica, 'activities'),
    readTable(context.replica, 'accommodations'),
    readTable(context.replica, 'drivers'),
    readTable(context.replica, 'guides'),
    readTable(context.replica, 'vehicles'),
    readTable(context.replica, 'incidents', { filter: { trip_ref: bundle.trip.ref } }),
  ]);
  const activityByRef = new Map(activities.rows.map((row) => [row.ref, row]));
  const accommodationByRef = new Map(accommodations.rows.map((row) => [row.ref, row]));
  const driverByRef = new Map(drivers.rows.map((row) => [row.ref, row]));
  const guideByRef = new Map(guides.rows.map((row) => [row.ref, row]));
  const vehicleByRef = new Map(vehicles.rows.map((row) => [row.ref, row]));

  const steps = bundle.steps.filter(
    (step) => step.start_at !== null && kigaliDate(step.start_at) === date,
  );

  if (steps.length === 0) {
    return succeed({
      date,
      steps: [],
      alerts: [],
      message: `Nothing is planned for ${date}.`,
    });
  }

  return succeed({
    date,
    steps: steps.map((step) => ({
      stepRef: step.ref,
      kind: step.kind,
      startAt: step.start_at,
      endAt: step.end_at,
      status: step.status,
      title:
        step.kind === 'activity'
          ? (activityByRef.get(step.activity_ref ?? '')?.name ?? 'Activity')
          : step.kind === 'night'
            ? (accommodationByRef.get(step.accommodation_ref ?? '')?.name ?? 'Hotel')
            : `Transfer to ${step.trajet_ref ?? 'the next stop'}`,
      driver: step.driver_ref === null ? null : (driverByRef.get(step.driver_ref) ?? null),
      guide: step.guide_ref === null ? null : (guideByRef.get(step.guide_ref) ?? null),
      vehicle: step.vehicle_ref === null ? null : (vehicleByRef.get(step.vehicle_ref) ?? null),
      rooms: step.rooms,
    })),
    alerts: incidents.rows
      .filter((incident) => incident.status !== 'resolved')
      .map(
        (incident) =>
          incident.resolution_summary ?? `An incident is being handled (${incident.type}).`,
      ),
  });
}

async function getContactsHandler(_input: Record<string, never>, context: AgentContext) {
  const bundle = await requireTrip(context);
  if (bundle === null) return fail('invalid_state', 'No trip in this conversation.');

  const [drivers, guides] = await Promise.all([
    readTable(context.replica, 'drivers'),
    readTable(context.replica, 'guides'),
  ]);
  const driverRef = bundle.steps.find((step) => step.driver_ref !== null)?.driver_ref ?? null;
  const guideRef = bundle.steps.find((step) => step.guide_ref !== null)?.guide_ref ?? null;
  const driver =
    driverRef === null ? null : (drivers.rows.find((row) => row.ref === driverRef) ?? null);
  const guide =
    guideRef === null ? null : (guides.rows.find((row) => row.ref === guideRef) ?? null);

  return succeed({
    operator: { name: 'Safari OS', phone: null, email: null },
    driver: driver === null ? null : { name: driver.name, phone: driver.phone },
    guide: guide === null ? null : { name: guide.name, phone: guide.phone },
  });
}

async function getNotesHandler(_input: Record<string, never>, context: AgentContext) {
  const bundle = await requireTrip(context);
  if (bundle === null) return fail('invalid_state', 'No trip in this conversation.');

  const customer = await readOne(context.replica, 'customers', bundle.trip.customer_ref);
  const quote =
    bundle.trip.current_quote_ref === null
      ? null
      : (bundle.quotes.find((row) => row.ref === bundle.trip.current_quote_ref) ?? null);

  const touristNotes: string[] = [];
  if (quote?.tourist_notes_json !== null && quote !== null) {
    try {
      const parsed: unknown = JSON.parse(quote.tourist_notes_json);
      if (Array.isArray(parsed)) {
        for (const note of parsed) if (typeof note === 'string') touristNotes.push(note);
      }
    } catch {
      // A corrupt notes column is not worth failing the tourist's question over.
    }
  }

  return succeed({
    tripRef: bundle.trip.ref,
    requestText: bundle.trip.request_text,
    preferences: customer?.preferences ?? null,
    notes: customer?.notes ?? null,
    touristNotes,
    totalCents: quote?.total_usd ?? null,
    quoteExplanation: quote?.explanation ?? null,
    totalUsd: quote === null ? null : formatUsd(quote.total_usd),
  });
}

export const travelAssistantTools: readonly ToolSpec[] = [
  defineTool({
    name: 'get_trip',
    description: 'The trip: dates, status, pax, flight, quote summary and bookings. Read-only.',
    schema: tripInput,
    handler: getTripHandler,
  }),
  defineTool({
    name: 'get_today_schedule',
    description:
      "Today's programme (or a given day), with the driver, guide and vehicle. Read-only.",
    schema: todayInput,
    handler: getTodayScheduleHandler,
  }),
  defineTool({
    name: 'get_contacts',
    description: "The operator's, the driver's and the guide's phone numbers. Read-only.",
    schema: contactsInput,
    handler: getContactsHandler,
  }),
  defineTool({
    name: 'get_tourist_notes',
    description: 'The operator notes and route notes attached to this trip. Read-only.',
    schema: notesInput,
    handler: getNotesHandler,
  }),
  searchRouteServicesTool,
];
