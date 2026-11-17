/**
 * Catalogue access — the read side the Planner and Finance share.
 *
 * One loader, so a tool never does five independent reads with five different shapes. Everything
 * comes from `ReplicaReader` (the copy of the Workpeg Tables, R5) and is parsed with the shared zod
 * schemas, so a malformed row is dropped and counted rather than poisoning a run.
 *
 * Settings are read through `shared/settings`: an agent never interprets a raw `settings.value`.
 */
import type {
  AccommodationRow,
  ActivityRow,
  BookingRow,
  DriverRow,
  GuideRow,
  InvoiceRow,
  ItineraryContext,
  ParkRow,
  PermitAvailability,
  PermitTypeRow,
  PricingSettings,
  QuoteRow,
  TrajetRow,
  TripRow,
  TripStepRow,
  VehicleRow,
} from '@safarios/shared';
import { readPricingSettings, readRuntimeSettings } from '@safarios/shared';
import { readTable } from '../data/rows';
import type { AgentContext } from '../ports';
import type { AgentTemplate } from './templates';

export interface Catalogue {
  readonly locations: readonly {
    readonly ref: string;
    readonly name: string;
    readonly region: string;
    readonly kind: string;
  }[];
  readonly trajets: readonly TrajetRow[];
  readonly parks: readonly ParkRow[];
  readonly permitTypes: readonly PermitTypeRow[];
  readonly permitAvailability: readonly PermitAvailability[];
  readonly activities: readonly ActivityRow[];
  readonly accommodations: readonly AccommodationRow[];
  readonly vehicles: readonly VehicleRow[];
  readonly drivers: readonly DriverRow[];
  readonly guides: readonly GuideRow[];
  readonly bookings: readonly BookingRow[];
  /**
   * Every trip step of the replica. Availability needs them: a step assigned to a driver or a
   * vehicle is what makes that resource busy for a few hours, which a `bookings` row alone cannot
   * express (the demo's "the driver took a walk-in job at 13:00" is exactly that case).
   */
  readonly steps: readonly TripStepRow[];
  readonly settings: ReturnType<typeof readRuntimeSettings>;
  readonly pricing: PricingSettings;
  /** Rows the replica returned but the schema rejected, per table. Logged by the caller. */
  readonly invalid: Readonly<Record<string, number>>;
}

/** Loads everything the Planner/Finance/Booker need. One round of parallel reads. */
export async function loadCatalogue(context: AgentContext): Promise<Catalogue> {
  const [
    locations,
    trajets,
    parks,
    permitTypes,
    inventory,
    activities,
    accommodations,
    vehicles,
    drivers,
    guides,
    bookings,
    steps,
    settings,
  ] = await Promise.all([
    readTable(context.replica, 'locations'),
    readTable(context.replica, 'trajets'),
    readTable(context.replica, 'parks'),
    readTable(context.replica, 'permit_types'),
    readTable(context.replica, 'permit_inventory'),
    readTable(context.replica, 'activities'),
    readTable(context.replica, 'accommodations'),
    readTable(context.replica, 'vehicles'),
    readTable(context.replica, 'drivers'),
    readTable(context.replica, 'guides'),
    readTable(context.replica, 'bookings'),
    readTable(context.replica, 'trip_steps'),
    context.replica.readSettings(),
  ]);

  const permitAvailability: PermitAvailability[] = inventory.rows.map((row) => ({
    permitTypeRef: row.permit_type_ref,
    date: row.date,
    total: row.total,
    held: row.held,
    sold: row.sold,
  }));

  return {
    locations: locations.rows.map((row) => ({
      ref: row.ref,
      name: row.name,
      region: row.region,
      kind: row.kind,
    })),
    trajets: trajets.rows,
    parks: parks.rows,
    permitTypes: permitTypes.rows,
    permitAvailability,
    activities: activities.rows,
    accommodations: accommodations.rows,
    vehicles: vehicles.rows,
    drivers: drivers.rows,
    guides: guides.rows,
    bookings: bookings.rows,
    steps: steps.rows,
    settings: readRuntimeSettings(settings),
    pricing: readPricingSettings(settings),
    invalid: {
      locations: locations.invalid,
      trajets: trajets.invalid,
      parks: parks.invalid,
      permit_types: permitTypes.invalid,
      permit_inventory: inventory.invalid,
      activities: activities.invalid,
      accommodations: accommodations.invalid,
      vehicles: vehicles.invalid,
      drivers: drivers.invalid,
      guides: guides.invalid,
      bookings: bookings.invalid,
      trip_steps: steps.invalid,
    },
  };
}

/** Everything `validateItinerary` needs, assembled from the catalogue. */
export function itineraryContext(
  catalogue: Catalogue,
  templates: readonly AgentTemplate[],
): ItineraryContext {
  return {
    settings: {
      maxDrivingMinutesPerDay: catalogue.settings.maxDrivingMinutesPerDay,
      earlyTrekBefore: catalogue.settings.earlyTrekBefore,
      marginPct: catalogue.pricing.marginPct,
      taxPct: catalogue.pricing.taxPct,
      depositPct: catalogue.pricing.depositPct,
    },
    trajets: catalogue.trajets,
    activities: catalogue.activities,
    accommodations: catalogue.accommodations,
    parks: catalogue.parks,
    permitTypes: catalogue.permitTypes,
    permitAvailability: catalogue.permitAvailability,
    bookings: catalogue.bookings,
    templates: templates.map((template) => ({
      ref: template.ref,
      name: template.name,
      days: template.days,
      locationRefs: template.location_refs,
    })),
  };
}

/* ------------------------------------------------------------------------- */
/* Trip-scoped reads                                                         */
/* ------------------------------------------------------------------------- */

export interface TripBundle {
  readonly trip: TripRow;
  readonly steps: readonly TripStepRow[];
  readonly quotes: readonly QuoteRow[];
  readonly bookings: readonly BookingRow[];
  readonly invoices: readonly InvoiceRow[];
}

/** Loads one trip and everything attached to it. `null` when the trip does not exist. */
export async function loadTrip(context: AgentContext, tripRef: string): Promise<TripBundle | null> {
  const [tripRows, stepRows, quoteRows, bookingRows, invoiceRows] = await Promise.all([
    readTable(context.replica, 'trips', { filter: { ref: tripRef }, limit: 1 }),
    readTable(context.replica, 'trip_steps', { filter: { trip_ref: tripRef } }),
    readTable(context.replica, 'quotes', { filter: { trip_ref: tripRef } }),
    readTable(context.replica, 'bookings', { filter: { trip_ref: tripRef } }),
    readTable(context.replica, 'invoices', { filter: { trip_ref: tripRef } }),
  ]);
  const trip = tripRows.rows[0];
  if (trip === undefined) return null;
  return {
    trip,
    steps: [...stepRows.rows].sort((a, b) => a.day - b.day || a.seq - b.seq),
    quotes: [...quoteRows.rows].sort((a, b) => a.version - b.version),
    bookings: bookingRows.rows,
    invoices: [...invoiceRows.rows].sort((a, b) => a.due_date.localeCompare(b.due_date)),
  };
}

/** The trip's current quote row, when the trip points at one. */
export function currentQuote(bundle: TripBundle): QuoteRow | null {
  const ref = bundle.trip.current_quote_ref;
  if (ref !== null) {
    const byRef = bundle.quotes.find((quote) => quote.ref === ref);
    if (byRef !== undefined) return byRef;
  }
  const latest = bundle.quotes[bundle.quotes.length - 1];
  return latest ?? null;
}

/** The highest quote version of a trip, 0 when it has none. */
export function latestQuoteVersion(bundle: TripBundle): number {
  return bundle.quotes.reduce((max, quote) => Math.max(max, quote.version), 0);
}
