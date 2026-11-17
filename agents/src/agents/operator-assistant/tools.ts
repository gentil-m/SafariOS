/**
 * Operator Assistant tools (prompt.md §10, agent 5; §10.3 the documented fallback for Workpeg AI).
 *
 * Read-only plus drafts: this agent answers the operator's three MVP commands and **never sends**
 * a reminder, never changes a price and never books anything. The figures are summed in cents here,
 * so the model can only repeat what it was given.
 *
 * The logic mirrors `backend/src/services/operator.ts` (the backend's own implementation) without
 * importing it: `agents/` may not depend on `backend/`.
 */
import { type Cents, formatUsd, isoDateSchema } from '@safarios/shared';
import { z } from 'zod';
import { readTable } from '../../data/rows';
import { loadCatalogue } from '../../domain/catalogue';
import { fail, succeed } from '../../errors';
import type { AgentContext } from '../../ports';
import { addDays } from '../../time';
import { defineTool, type ToolSpec } from '../../tools/define';

/* ------------------------------------------------------------------------- */
/* Schemas                                                                   */
/* ------------------------------------------------------------------------- */

const whoIsFreeInput = z
  .object({
    date: isoDateSchema.optional().describe('Day to check, YYYY-MM-DD; defaults to today.'),
    kind: z
      .enum(['vehicles', 'drivers', 'guides', 'all'])
      .default('all')
      .describe('Resource family to report.'),
  })
  .strict();

const listUnpaidInput = z
  .object({
    as_of: isoDateSchema.optional().describe('Reference date; defaults to today in Kigali.'),
  })
  .strict();

const draftRemindersInput = z
  .object({
    as_of: isoDateSchema.optional().describe('Reference date; defaults to today in Kigali.'),
    invoice_refs: z
      .array(z.string().min(1))
      .max(50)
      .optional()
      .describe('Only draft for these invoices; omit for every overdue one.'),
  })
  .strict();

const reportInput = z
  .object({
    period: z.enum(['today', 'week', 'month', 'all']).default('week'),
  })
  .strict();

/* ------------------------------------------------------------------------- */
/* Handlers                                                                  */
/* ------------------------------------------------------------------------- */

async function whoIsFreeHandler(
  input: { date?: string | undefined; kind: 'vehicles' | 'drivers' | 'guides' | 'all' },
  context: AgentContext,
) {
  const date = input.date ?? context.clock.todayKigali();
  const catalogue = await loadCatalogue(context);

  const busy = new Map<string, Set<string>>([
    ['vehicle', new Set<string>()],
    ['driver', new Set<string>()],
    ['guide', new Set<string>()],
  ]);
  for (const booking of catalogue.bookings) {
    if (booking.status === 'released') continue;
    if (!(booking.date_from <= date && booking.date_to >= date)) continue;
    busy.get(booking.kind)?.add(booking.resource_ref);
  }

  const vehicles =
    input.kind === 'vehicles' || input.kind === 'all'
      ? catalogue.vehicles
          .filter((row) => row.status === 'available')
          .filter((row) => !(busy.get('vehicle') ?? new Set()).has(row.ref))
          .map((row) => ({ ref: row.ref, label: `${row.plate} ${row.model}` }))
      : [];
  const drivers =
    input.kind === 'drivers' || input.kind === 'all'
      ? catalogue.drivers
          .filter((row) => row.status === 'available')
          .filter((row) => !(busy.get('driver') ?? new Set()).has(row.ref))
          .map((row) => ({ ref: row.ref, label: row.name }))
      : [];
  const guides =
    input.kind === 'guides' || input.kind === 'all'
      ? catalogue.guides
          .filter((row) => row.status === 'available')
          .filter((row) => !(busy.get('guide') ?? new Set()).has(row.ref))
          .map((row) => ({ ref: row.ref, label: row.name }))
      : [];

  const parts: string[] = [];
  if (input.kind === 'vehicles' || input.kind === 'all')
    parts.push(`${String(vehicles.length)} vehicle(s)`);
  if (input.kind === 'drivers' || input.kind === 'all')
    parts.push(`${String(drivers.length)} driver(s)`);
  if (input.kind === 'guides' || input.kind === 'all')
    parts.push(`${String(guides.length)} guide(s)`);

  return succeed({
    date,
    kind: input.kind,
    vehicles,
    drivers,
    guides,
    summary: `Free on ${date}: ${parts.join(', ')}.`,
  });
}

/** Overdue/issued invoices, with days late. Shared by `list_unpaid` and `draft_reminders`. */
async function overdueInvoices(context: AgentContext, asOf: string) {
  const [invoices, trips, customers] = await Promise.all([
    readTable(context.replica, 'invoices'),
    readTable(context.replica, 'trips'),
    readTable(context.replica, 'customers'),
  ]);
  const tripByRef = new Map(trips.rows.map((row) => [row.ref, row]));
  const customerByRef = new Map(customers.rows.map((row) => [row.ref, row]));

  return invoices.rows
    .filter(
      (row) =>
        row.status === 'issued' || row.status === 'partially_paid' || row.status === 'overdue',
    )
    .map((row) => {
      const trip = tripByRef.get(row.trip_ref);
      const customer = trip === undefined ? undefined : customerByRef.get(trip.customer_ref);
      const daysLate = Math.max(
        0,
        Math.round(
          (Date.parse(`${asOf}T00:00:00.000Z`) - Date.parse(`${row.due_date}T00:00:00.000Z`)) /
            86_400_000,
        ),
      );
      return {
        invoiceRef: row.ref,
        number: row.number,
        tripRef: row.trip_ref,
        customerName: customer?.name ?? 'the customer',
        amountCents: row.amount_usd,
        dueDate: row.due_date,
        status: row.status,
        daysLate,
      };
    })
    .sort((a, b) => b.daysLate - a.daysLate);
}

async function listUnpaidHandler(input: { as_of?: string | undefined }, context: AgentContext) {
  const asOf = input.as_of ?? context.clock.todayKigali();
  const invoices = await overdueInvoices(context, asOf);
  const total = invoices.reduce((sum, row) => sum + row.amountCents, 0);
  return succeed({
    asOf,
    invoices,
    totalOutstandingCents: total,
    count: invoices.length,
    summary:
      invoices.length === 0
        ? 'No overdue invoice. Nothing to remind.'
        : `${String(invoices.length)} overdue invoice(s), ${formatUsd(total as Cents)} outstanding.`,
  });
}

async function draftRemindersHandler(
  input: { as_of?: string | undefined; invoice_refs?: string[] | undefined },
  context: AgentContext,
) {
  const asOf = input.as_of ?? context.clock.todayKigali();
  const selected = await overdueInvoices(context, asOf);
  const filtered =
    input.invoice_refs === undefined
      ? selected
      : selected.filter((row) => input.invoice_refs?.includes(row.invoiceRef) === true);

  const drafts = filtered.map((row) => ({
    invoiceRef: row.invoiceRef,
    number: row.number,
    customerName: row.customerName,
    amountCents: row.amountCents,
    daysLate: row.daysLate,
    draftReminder: [
      `Hello ${row.customerName},`,
      `a friendly reminder for invoice ${row.number}: ${formatUsd(row.amountCents as Cents)} is still outstanding (${String(row.daysLate)} day(s) past the due date).`,
      'You can pay the deposit from your trip page at any time.',
      'Thank you, Safari OS',
    ].join(' '),
  }));

  return succeed({
    asOf,
    drafts,
    count: drafts.length,
    // Stated in the tool output *and* the prompt, because "drafted" must never become "sent".
    sent: false,
    summary:
      drafts.length === 0
        ? 'Nothing to remind: no overdue invoice.'
        : `${String(drafts.length)} reminder draft(s) prepared. Nothing has been sent.`,
  });
}

async function reportHandler(
  input: { period: 'today' | 'week' | 'month' | 'all' },
  context: AgentContext,
) {
  const [trips, invoices, payments, vehicles, bookings, incidents] = await Promise.all([
    readTable(context.replica, 'trips'),
    readTable(context.replica, 'invoices'),
    readTable(context.replica, 'payments'),
    readTable(context.replica, 'vehicles'),
    readTable(context.replica, 'bookings'),
    readTable(context.replica, 'incidents'),
  ]);

  const today = context.clock.todayKigali();
  const windowStart =
    input.period === 'today'
      ? today
      : input.period === 'week'
        ? addDays(today, -6)
        : input.period === 'month'
          ? addDays(today, -29)
          : null;

  const inWindow = (date: string | null): boolean =>
    windowStart === null || (date !== null && date >= windowStart);

  const tripsInWindow = trips.rows.filter((trip) => inWindow(trip.start_date));
  const revenueCents = payments.rows
    .filter((payment) => payment.status === 'succeeded')
    .filter(
      (payment) => windowStart === null || payment.created_at >= `${windowStart}T00:00:00.000Z`,
    )
    .reduce((sum, payment) => sum + payment.amount_usd, 0);
  const unpaidCents = invoices.rows
    .filter((invoice) => invoice.status !== 'paid' && invoice.status !== 'draft')
    .reduce((sum, invoice) => sum + invoice.amount_usd, 0);

  const busyVehicles = new Set(
    bookings.rows
      .filter((booking) => booking.status !== 'released' && booking.kind === 'vehicle')
      .map((booking) => booking.resource_ref),
  );
  const occupancyPct =
    vehicles.rows.length === 0
      ? 0
      : Math.min(100, Math.round((busyVehicles.size / vehicles.rows.length) * 1000) / 10);
  const openIncidents = incidents.rows.filter((incident) => incident.status !== 'resolved').length;

  const alerts: string[] = [];
  if (openIncidents > 0) alerts.push(`${String(openIncidents)} incident(s) still open.`);
  if (unpaidCents > 0) alerts.push(`${formatUsd(unpaidCents as Cents)} unpaid.`);

  const report = {
    period: input.period,
    tripsCount: tripsInWindow.length,
    confirmedTrips: tripsInWindow.filter((trip) => trip.status === 'confirmed').length,
    revenueCents,
    unpaidCents,
    occupancyPct,
    alerts,
  };

  return succeed({
    report,
    summary: `${labelFor(input.period)}: ${String(report.tripsCount)} trip(s), ${formatUsd(
      revenueCents as Cents,
    )} collected, ${formatUsd(unpaidCents as Cents)} unpaid, fleet occupancy ${String(
      report.occupancyPct,
    )}%.`,
  });
}

function labelFor(period: 'today' | 'week' | 'month' | 'all'): string {
  switch (period) {
    case 'today':
      return 'Today';
    case 'week':
      return 'Last 7 days';
    case 'month':
      return 'Last 30 days';
    case 'all':
      return 'All time';
  }
}

/* ------------------------------------------------------------------------- */
/* The toolset                                                               */
/* ------------------------------------------------------------------------- */

export const operatorAssistantTools: readonly ToolSpec[] = [
  defineTool({
    name: 'who_is_free',
    description:
      'Vehicles, drivers and guides with no booking on one day, with their labels. Read-only.',
    schema: whoIsFreeInput,
    handler: whoIsFreeHandler,
  }),
  defineTool({
    name: 'list_unpaid',
    description: 'Invoices still outstanding, with how many days late they are. Read-only.',
    schema: listUnpaidInput,
    handler: listUnpaidHandler,
  }),
  defineTool({
    name: 'draft_reminders',
    description:
      'Drafts payment reminders for overdue invoices. NOTHING IS EVER SENT: the drafts are shown to the operator, who decides.',
    schema: draftRemindersInput,
    handler: draftRemindersHandler,
  }),
  defineTool({
    name: 'generate_report',
    description:
      'Trips, revenue collected, unpaid amount, fleet occupancy and alerts for a period. Money is summed in cents by this tool.',
    schema: reportInput,
    handler: reportHandler,
  }),
];

/** Convenience for the fallback: the three MVP commands, in the operator's words. */
export function commandOf(text: string): 'who_is_free' | 'remind_unpaid' | 'report' {
  const lower = text.toLowerCase();
  if (/free|libre|disponible|available|qui est/.test(lower)) return 'who_is_free';
  if (/unpaid|remind|rappel|impay|relance/.test(lower)) return 'remind_unpaid';
  return 'report';
}

/** Exported so the fallback can fail loudly on an impossible request rather than answer wrongly. */
export { fail };
