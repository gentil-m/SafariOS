/**
 * Operator assistant service — the documented backend fallback (prompt.md §10.3, §19).
 *
 * The three MVP commands are answered deterministically from the replica. No LLM is involved:
 * "who is free" is a set difference on bookings, "remind unpaid" drafts text (never sends), and
 * "report" sums money in cents. That is what R7 asks of anything that touches money.
 */
import {
  type BookingRow,
  type Cents,
  type DriverRow,
  type FreeResources,
  formatUsd,
  type GuideRow,
  type InvoiceRow,
  type OperatorCommandBody,
  type OperatorCommandResponse,
  type Report,
  type TripRow,
  type UnpaidInvoice,
  type VehicleRow,
} from '@safarios/shared';
import { parseRow, safeParseRow } from '../lib/rows';
import { addDaysToDate, daysBetween, kigaliDateOf } from '../lib/time';
import type { ReplicaClient } from './replica-client';

/** Resources of one family are "free" when no active booking covers the date. */
function freeOf<T extends { ref: string }>(
  rows: readonly T[],
  bookedRefs: ReadonlySet<string>,
  label: (row: T) => string,
  eligible: (row: T) => boolean,
): { ref: string; label: string }[] {
  return rows
    .filter((row) => eligible(row) && !bookedRefs.has(row.ref))
    .map((row) => ({ ref: row.ref, label: label(row) }));
}

export class OperatorService {
  private readonly replica: ReplicaClient;

  constructor(deps: { replica: ReplicaClient }) {
    this.replica = deps.replica;
  }

  async run(command: OperatorCommandBody): Promise<OperatorCommandResponse> {
    switch (command.command) {
      case 'who_is_free':
        return this.whoIsFree(command.args.date, command.args.kind);
      case 'remind_unpaid':
        return this.remindUnpaid(command.args.asOf ?? kigaliDateOf());
      case 'report':
        return this.report(command.args.period);
    }
  }

  /* ----------------------------------------------------------------------- */
  /* who_is_free                                                             */
  /* ----------------------------------------------------------------------- */

  /**
   * Free vehicles, drivers and guides for one date. A resource is busy when a `held` or
   * `confirmed` booking covers the date (inclusive of `date_from`, exclusive of `date_to`), which
   * matches the occupancy convention of `shared/src/itinerary.ts`.
   */
  async whoIsFree(
    date: string,
    kind: 'vehicles' | 'drivers' | 'guides' | 'all',
  ): Promise<OperatorCommandResponse> {
    const [bookings, vehicles, drivers, guides] = await Promise.all([
      this.replica.rows('bookings'),
      this.replica.rows('vehicles'),
      this.replica.rows('drivers'),
      this.replica.rows('guides'),
    ]);

    const busy = new Map<string, Set<string>>([
      ['vehicle', new Set()],
      ['driver', new Set()],
      ['guide', new Set()],
    ]);
    for (const row of bookings) {
      const parsed = safeParseRow('bookings', row);
      if (!parsed.success) continue;
      const booking: BookingRow = parsed.data;
      if (booking.status === 'released') continue;
      if (!coversDate(booking, date)) continue;
      busy.get(booking.kind)?.add(booking.resource_ref);
    }

    const free: FreeResources = {
      date,
      vehicles:
        kind === 'vehicles' || kind === 'all'
          ? freeOf<VehicleRow>(
              vehicles.map((row) => parseRow('vehicles', row)),
              busy.get('vehicle') ?? new Set(),
              (row) => `${row.plate} ${row.model}`,
              (row) => row.status === 'available',
            )
          : [],
      drivers:
        kind === 'drivers' || kind === 'all'
          ? freeOf<DriverRow>(
              drivers.map((row) => parseRow('drivers', row)),
              busy.get('driver') ?? new Set(),
              (row) => row.name,
              (row) => row.status === 'available',
            )
          : [],
      guides:
        kind === 'guides' || kind === 'all'
          ? freeOf<GuideRow>(
              guides.map((row) => parseRow('guides', row)),
              busy.get('guide') ?? new Set(),
              (row) => row.name,
              (row) => row.status === 'available',
            )
          : [],
    };

    const parts: string[] = [];
    if (kind === 'vehicles' || kind === 'all') {
      parts.push(`${String(free.vehicles.length)} vehicle(s)`);
    }
    if (kind === 'drivers' || kind === 'all') {
      parts.push(`${String(free.drivers.length)} driver(s)`);
    }
    if (kind === 'guides' || kind === 'all') {
      parts.push(`${String(free.guides.length)} guide(s)`);
    }

    return {
      text: `Free on ${date}: ${parts.join(', ')}.`,
      data: { command: 'who_is_free', free },
    };
  }

  /* ----------------------------------------------------------------------- */
  /* remind_unpaid                                                           */
  /* ----------------------------------------------------------------------- */

  /**
   * Unpaid invoices with a drafted reminder. **Nothing is sent**: drafting is the MVP, sending is
   * a roadmap item (§19), and the operator decides (R6).
   */
  async remindUnpaid(asOf: string): Promise<OperatorCommandResponse> {
    const [invoices, trips, customers] = await Promise.all([
      this.replica.rows('invoices'),
      this.replica.rows('trips'),
      this.replica.rows('customers'),
    ]);
    const tripByRef = new Map<string, TripRow>();
    for (const row of trips) {
      const parsed = safeParseRow('trips', row);
      if (parsed.success) tripByRef.set(parsed.data.ref, parsed.data as TripRow);
    }
    const customerName = new Map<string, string>();
    for (const row of customers) {
      const parsed = safeParseRow('customers', row);
      if (parsed.success) customerName.set(parsed.data.ref, parsed.data.name);
    }

    const unpaid: UnpaidInvoice[] = [];
    for (const row of invoices) {
      const parsed = safeParseRow('invoices', row);
      if (!parsed.success) continue;
      const invoice: InvoiceRow = parsed.data;
      if (invoice.status === 'paid' || invoice.status === 'draft') continue;
      const lateBy = daysBetween(invoice.due_date, asOf);
      if (lateBy < 0) continue;
      const trip = tripByRef.get(invoice.trip_ref);
      const name =
        trip === undefined
          ? 'the customer'
          : (customerName.get(trip.customer_ref) ?? 'the customer');
      unpaid.push({
        invoiceRef: invoice.ref,
        number: invoice.number,
        tripRef: invoice.trip_ref,
        customerName: name,
        amountCents: invoice.amount_usd as Cents,
        amountPaidCents: 0 as Cents,
        dueDate: invoice.due_date,
        daysLate: lateBy,
        draftReminder: draftReminder(name, invoice.number, invoice.amount_usd as Cents, lateBy),
      });
    }
    unpaid.sort((a, b) => b.daysLate - a.daysLate);

    const total = unpaid.reduce((sum, item) => sum + item.amountCents, 0);
    return {
      text:
        unpaid.length === 0
          ? 'No overdue invoice. Nothing to remind.'
          : `${String(unpaid.length)} overdue invoice(s), ${formatUsd(total as Cents)} in total. Drafts are ready, nothing has been sent.`,
      data: { command: 'remind_unpaid', invoices: unpaid },
    };
  }

  /* ----------------------------------------------------------------------- */
  /* report                                                                  */
  /* ----------------------------------------------------------------------- */

  /** Weekly/today/month report. Money is summed in cents; occupancy is a ratio of vehicles. */
  async report(period: 'today' | 'week' | 'month' | 'all'): Promise<OperatorCommandResponse> {
    const [trips, invoices, payments, vehicles, bookings, incidents] = await Promise.all([
      this.replica.rows('trips'),
      this.replica.rows('invoices'),
      this.replica.rows('payments'),
      this.replica.rows('vehicles'),
      this.replica.rows('bookings'),
      this.replica.rows('incidents'),
    ]);

    const today = kigaliDateOf();
    const windowStart =
      period === 'today'
        ? today
        : period === 'week'
          ? addDaysToDate(today, -6)
          : period === 'month'
            ? addDaysToDate(today, -29)
            : null;

    const inWindow = (date: string | null): boolean => {
      if (windowStart === null) return true;
      return date !== null && date >= windowStart;
    };

    const tripsInWindow: TripRow[] = trips
      .map((row) => safeParseRow('trips', row))
      .filter((parsed) => parsed.success)
      .map((parsed) => (parsed as { data: TripRow }).data)
      .filter((trip) => inWindow(trip.start_date));

    const revenueCents = payments.reduce((sum, row) => {
      const parsed = safeParseRow('payments', row);
      if (!parsed.success || parsed.data.status !== 'succeeded') return sum;
      if (windowStart !== null && parsed.data.created_at < `${windowStart}T00:00:00.000Z`) {
        return sum;
      }
      return sum + parsed.data.amount_usd;
    }, 0);

    const unpaidCents = invoices.reduce((sum, row) => {
      const parsed = safeParseRow('invoices', row);
      if (!parsed.success) return sum;
      if (parsed.data.status === 'paid' || parsed.data.status === 'draft') return sum;
      return sum + parsed.data.amount_usd;
    }, 0);

    const fleetSize = vehicles.length;
    const busyVehicles = new Set(
      bookings
        .map((row) => safeParseRow('bookings', row))
        .filter((parsed) => parsed.success && parsed.data.status !== 'released')
        .filter((parsed) => (parsed as { data: BookingRow }).data.kind === 'vehicle')
        .map((parsed) => (parsed as { data: BookingRow }).data.resource_ref),
    );
    const occupancyPct =
      fleetSize === 0 ? 0 : Math.min(100, Math.round((busyVehicles.size / fleetSize) * 1000) / 10);

    const openIncidents = incidents.filter((row) => {
      const parsed = safeParseRow('incidents', row);
      return parsed.success && parsed.data.status !== 'resolved';
    }).length;

    const alerts: string[] = [];
    if (openIncidents > 0) alerts.push(`${String(openIncidents)} incident(s) still open.`);
    if (unpaidCents > 0) alerts.push(`${formatUsd(unpaidCents as Cents)} unpaid.`);

    const report: Report = {
      period,
      tripsCount: tripsInWindow.length,
      confirmedTrips: tripsInWindow.filter((trip) => trip.status === 'confirmed').length,
      revenueCents: revenueCents as Cents,
      unpaidCents: unpaidCents as Cents,
      occupancyPct,
      alerts,
    };

    return {
      text: `${labelFor(period)}: ${String(report.tripsCount)} trip(s), ${formatUsd(report.revenueCents)} collected, ${formatUsd(report.unpaidCents)} unpaid, fleet occupancy ${String(report.occupancyPct)}%.`,
      data: { command: 'report', report },
    };
  }
}

/** True when a booking covers `date` (inclusive start, exclusive end). */
function coversDate(booking: BookingRow, date: string): boolean {
  if (booking.date_from > date) return false;
  return booking.date_to > date;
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

/** Plain-text reminder draft. Never claims a reminder was sent. */
function draftReminder(name: string, number: string, amountCents: Cents, daysLate: number): string {
  return [
    `Hello ${name},`,
    `a friendly reminder for invoice ${number}: ${formatUsd(amountCents)} is still outstanding (${String(daysLate)} day(s) past the due date).`,
    'You can pay the deposit from your trip page at any time.',
    'Thank you, Safari OS',
  ].join(' ');
}
