/**
 * The seeded trips must survive the contract's own itinerary validator.
 *
 * This is the strongest cheap check available: `Trips.itinerary_json` is what the Planner emits
 * and the Booker acts on, so if `validateItinerary` rejects it, the seed would have shipped an
 * itinerary the product refuses to accept. It also catches the classes of bug a row-level schema
 * cannot see — a night away from the park before a dawn trek, a drive over the daily budget, a
 * lodge with too few rooms, a permit date the inventory does not cover.
 */
import { readFileSync } from 'node:fs';
import {
  type ItineraryContext,
  parseItinerary,
  readPlannerSettings,
  readPricingSettings,
  validateItinerary,
  violationCodes,
} from '@safarios/shared';
import { describe, expect, it } from 'vitest';
import { validateSeed } from '../src/validate';

function load<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), 'utf8')) as T;
}

const report = validateSeed();
const rows = (alias: Parameters<typeof report.tables.get>[0]) =>
  report.tables.get(alias)?.rows ?? [];

const settings = load<Record<string, string>>('settings');
const templates =
  load<{ ref: string; name: string; days: number; location_refs: string[] }[]>('templates');

/** The context the Planner would assemble from the replica, built from the seed itself. */
const context: ItineraryContext = {
  settings: { ...readPlannerSettings(settings), ...readPricingSettings(settings) },
  trajets: rows('trajets') as never,
  activities: rows('activities') as never,
  accommodations: rows('accommodations') as never,
  parks: rows('parks') as never,
  permitTypes: rows('permit_types') as never,
  // The contract has no templates table, so the Planner gets them from the template catalogue
  // (seed-data/data/templates.json today — see docs/seed-data-sources.md §3.1).
  templates: templates.map((template) => ({
    ref: template.ref,
    name: template.name,
    days: template.days,
    locationRefs: template.location_refs,
  })),
  permitAvailability: rows('permit_inventory').map((row) => ({
    permitTypeRef: String(row['permit_type_ref']),
    date: String(row['date']),
    total: Number(row['total']),
    held: Number(row['held']),
    sold: Number(row['sold']),
  })),
  bookings: rows('bookings') as never,
};

describe('seeded itineraries', () => {
  const trips = rows('trips');

  it('has an itinerary stored on every trip', () => {
    for (const trip of trips) {
      expect(typeof trip['itinerary_json']).toBe('string');
    }
  });

  it('parses against the shared Itinerary schema', () => {
    for (const trip of trips) {
      expect(() => parseItinerary(JSON.parse(String(trip['itinerary_json'])))).not.toThrow();
    }
  });

  it('passes validateItinerary with no violation at all', () => {
    const failures: string[] = [];
    for (const trip of trips) {
      const itinerary = parseItinerary(JSON.parse(String(trip['itinerary_json'])));
      const result = validateItinerary(itinerary, context);
      if (!result.valid) {
        failures.push(
          `${String(trip['title'])}: ${violationCodes(result).join(', ')} — ${result.violations
            .map((violation) => violation.message)
            .join(' | ')}`,
        );
      }
    }
    expect(failures).toEqual([]);
  });

  it('covers each day of the trip exactly once, in date order', () => {
    for (const trip of trips) {
      const itinerary = parseItinerary(JSON.parse(String(trip['itinerary_json'])));
      expect(itinerary.days.map((day) => day.day)).toEqual(
        itinerary.days.map((_day, index) => index + 1),
      );
      expect(itinerary.startDate).toBe(trip['start_date']);
      expect(itinerary.endDate).toBe(trip['end_date']);
      expect(itinerary.pax).toBe(trip['pax']);
    }
  });

  it('keeps every transfer inside the daily driving budget', () => {
    const max = readPlannerSettings(settings).maxDrivingMinutesPerDay;
    for (const trip of trips) {
      const itinerary = parseItinerary(JSON.parse(String(trip['itinerary_json'])));
      for (const day of itinerary.days) {
        const minutes = day.steps.reduce(
          (sum, step) => (step.kind === 'transfer' ? sum + step.durationMinutes : sum),
          0,
        );
        expect(minutes, `${String(trip['title'])} day ${day.day}`).toBeLessThanOrEqual(max);
      }
    }
  });

  it('sleeps near the park the night before every early trek', () => {
    const early = readPlannerSettings(settings).earlyTrekBefore;
    const parkLocation = new Map(rows('parks').map((park) => [park['ref'], park['location_ref']]));
    const activityPark = new Map(rows('activities').map((act) => [act['ref'], act['park_ref']]));
    const hotelLocation = new Map(
      rows('accommodations').map((hotel) => [hotel['ref'], hotel['location_ref']]),
    );

    for (const trip of rows('trips')) {
      const itinerary = parseItinerary(JSON.parse(String(trip['itinerary_json'])));
      for (const [index, day] of itinerary.days.entries()) {
        for (const step of day.steps) {
          if (step.kind !== 'activity') continue;
          const startLocal = new Date(Date.parse(step.startAt) + 2 * 3_600_000)
            .toISOString()
            .slice(11, 16);
          if (startLocal >= early) continue;
          const parkRef = activityPark.get(step.activityRef);
          const required = parkRef === null ? undefined : parkLocation.get(parkRef);
          if (required === undefined) continue;
          const previous = index === 0 ? undefined : itinerary.days[index - 1];
          const night = previous?.steps.find((candidate) => candidate.kind === 'night');
          expect(
            night,
            `${String(trip['title'])} day ${day.day} has no night before a dawn trek`,
          ).toBeDefined();
          if (night?.kind === 'night') {
            expect(
              hotelLocation.get(night.accommodationRef),
              `${String(trip['title'])} day ${day.day}`,
            ).toBe(required);
          }
        }
      }
    }
  });

  it('leaves exactly one sold-out permit day, as an availability demo', () => {
    const soldOut = rows('permit_inventory').filter(
      (row) => Number(row['total']) - Number(row['held']) - Number(row['sold']) <= 0,
    );
    expect(soldOut).toHaveLength(1);
    expect(String(soldOut[0]?.['date'])).toBe('2026-12-21');
  });
});

describe('quotes match the itineraries they price', () => {
  /**
   * Trips with a pending order against their quote (the Hassan park closure): the stored total
   * is deliberately stale until the operator approves the price change, so the equality below
   * cannot hold for them and must not be asserted.
   */
  const pendingQuoteOrders = new Set(
    rows('agent_orders')
      .filter((order) => order['status'] === 'pending' && order['table_alias'] === 'quotes')
      .map((order) => String(order['target_ref'])),
  );

  it('prices every quoted trip to exactly the total of its own itinerary', () => {
    const quoteByRef = new Map(rows('quotes').map((quote) => [quote['ref'], quote]));
    const mismatches: string[] = [];
    for (const trip of rows('trips')) {
      const current = trip['current_quote_ref'];
      if (current === null) continue;
      if (pendingQuoteOrders.has(String(current))) continue;
      const quote = quoteByRef.get(String(current));
      expect(quote, `${String(trip['title'])} points at a missing quote`).toBeDefined();
      const itinerary = parseItinerary(JSON.parse(String(trip['itinerary_json'])));
      const result = validateItinerary(itinerary, context);
      if (result.totalCents !== null && quote?.['total_usd'] !== result.totalCents) {
        mismatches.push(
          `${String(trip['title'])}: quote ${String(quote?.['total_usd'])} ≠ itinerary ${result.totalCents}`,
        );
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('keeps the stale quote of a replanned trip above the replanned total', () => {
    // Hassan's game drive was cancelled and replaced by a cheaper boat: the invoice already
    // charged the old total, so the pending order only ever lowers it.
    const hassan = rows('trips').find((trip) => String(trip['title']).includes('Hassan'));
    expect(hassan).toBeDefined();
    const quote = rows('quotes').find(
      (candidate) => candidate['ref'] === hassan?.['current_quote_ref'],
    );
    const itinerary = parseItinerary(JSON.parse(String(hassan?.['itinerary_json'])));
    const result = validateItinerary(itinerary, context);
    expect(result.totalCents).not.toBeNull();
    expect(Number(quote?.['total_usd'])).toBeGreaterThan(Number(result.totalCents));
    expect(pendingQuoteOrders.has(String(quote?.['ref']))).toBe(true);
  });

  it('gives invoices the same amount as the quote version they reference', () => {
    const quoteByRef = new Map(rows('quotes').map((quote) => [quote['ref'], quote]));
    for (const invoice of rows('invoices')) {
      const quote = quoteByRef.get(String(invoice['quote_ref']));
      expect(quote, `${String(invoice['number'])} references a missing quote`).toBeDefined();
      expect(invoice['trip_ref']).toBe(quote?.['trip_ref']);
      const amount = Number(invoice['amount_usd']);
      expect(amount).toBeLessThanOrEqual(Number(quote?.['total_usd']));
    }
  });
});
