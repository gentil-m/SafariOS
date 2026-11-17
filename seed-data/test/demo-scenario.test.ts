/**
 * Demo scenario preconditions, checked independently of the validator.
 *
 * The validator asserts the same invariants, but a test that only re-ran the validator would
 * pass if both drifted together. So this file re-derives the answers from the raw JSON:
 * "who is free at 15:20?" is computed here from the fixture's availability snapshot, not read
 * from an `expected` block.
 */
import { readFileSync } from 'node:fs';
import { computeQuote, findTrajet, type PricingLineInput } from '@safarios/shared';
import { describe, expect, it } from 'vitest';

function load<T>(name: string): T {
  return JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), 'utf8')) as T;
}

interface NamedRow {
  readonly ref: string;
  readonly name?: string;
  readonly status?: string;
  readonly type?: string;
  readonly park_ref?: string | null;
  readonly activity_ref?: string | null;
  readonly driver_ref?: string | null;
  readonly vehicle_ref?: string | null;
  readonly trip_ref?: string;
  readonly kind?: string;
  readonly start_time?: string;
  readonly duration_minutes?: number;
  readonly price_usd_per_person?: number;
  readonly [column: string]: unknown;
}

interface BusySlot {
  readonly from: string;
  readonly to: string;
  readonly note?: string;
}

interface AvailabilityEntry {
  readonly driver_ref: string;
  readonly name?: string;
  readonly status: string;
  readonly busy: readonly BusySlot[];
}

interface FlightDelayExpectation {
  readonly free_driver_refs: readonly string[];
  readonly free_driver_count: number;
  readonly assigned_driver_busy_after_delay: boolean;
}

interface BreakdownExpectation {
  readonly free_driver_refs: readonly string[];
  readonly free_driver_count: number;
  readonly spare_vehicle_available: boolean;
}

interface VehicleAvailabilityEntry {
  readonly vehicle_ref: string;
  readonly status: string;
  readonly note?: string;
}

interface Scenario {
  readonly tourist: Record<string, unknown>;
  readonly flight_delay: {
    readonly hours: number;
    readonly original_arrival_at: string;
    readonly delayed_arrival_at: string;
    readonly trip_ref: string;
    readonly assigned_driver_ref: string;
    readonly assigned_vehicle_ref: string;
    readonly driver_availability: readonly AvailabilityEntry[];
    readonly expected: FlightDelayExpectation;
  };
  readonly vehicle_breakdown: {
    readonly trip_ref: string;
    readonly vehicle_ref: string;
    readonly breakdown_at: string;
    readonly spare_vehicle_ref: string;
    readonly free_driver_ref: string;
    readonly driver_availability: readonly AvailabilityEntry[];
    readonly vehicle_availability: readonly VehicleAvailabilityEntry[];
    readonly expected: BreakdownExpectation;
  };
  readonly park_closure: {
    readonly trip_ref: string;
    readonly price_difference_usd: number;
    readonly park_ref: string;
    readonly closed_activity_ref: string;
    readonly alternative_activity_ref: string;
    readonly date: string;
    readonly expected: Record<string, unknown>;
  };
  readonly route_not_offered: {
    readonly from: string;
    readonly to: string;
    readonly vehicle_type: '4x4' | 'minibus';
  };
}

const scenario = load<Scenario>('demo-scenario');
const drivers = load<NamedRow[]>('drivers');
const vehicles = load<NamedRow[]>('vehicles');
const activities = load<NamedRow[]>('activities');
const parks = load<NamedRow[]>('parks');
const trips = load<NamedRow[]>('trips');
const customers = load<NamedRow[]>('customers');
const trajectory = load<NamedRow[]>('trajets');
const stepRows = load<NamedRow[]>('trip_steps');
const quotes = load<NamedRow[]>('quotes');

/** Free = declared `available` in the fixture and no busy slot covering the instant. */
function freeDrivers(entries: readonly AvailabilityEntry[], iso: string): string[] {
  const when = Date.parse(iso);
  return entries
    .filter((entry) => entry.status === 'available')
    .filter(
      (entry) =>
        !entry.busy.some((slot) => when >= Date.parse(slot.from) && when <= Date.parse(slot.to)),
    )
    .map((entry) => entry.driver_ref);
}

const nameOf = (rows: readonly NamedRow[], ref: string): string =>
  String(rows.find((row) => row.ref === ref)?.name ?? '<unknown>');

describe('the demo tourist', () => {
  it('is Sarah & Tom Miller, 2 pax, 6 days, gorillas + Lake Kivu', () => {
    const tourist = scenario.tourist;
    expect(tourist['pax']).toBe(2);
    expect(tourist['days']).toBe(6);
    expect(nameOf(customers, String(tourist['customer_ref']))).toBe('Sarah & Tom Miller');
    expect(String(tourist['template_name'])).toBe('Gorillas + Lake Kivu');
    expect(String(tourist['label'])).toContain('$4,000');
  });

  it('keeps the $4,000 request verbatim while the trip stores the agreed budget', () => {
    const trip = trips.find((row) => row.ref === scenario.tourist['trip_ref']);
    expect(trip).toBeDefined();
    expect(String(trip?.['request_text'])).toContain('$4,000');
    // A 2-permit trip cannot fit $4,000; the agreed figure is documented, not silently changed.
    expect(trip?.['budget_usd']).toBe(scenario.tourist['agreed_budget_usd']);
    expect(Number(trip?.['budget_usd'])).toBeGreaterThan(400000);
    const quote = quotes.find((row) => row.ref === trip?.['current_quote_ref']);
    expect(quote).toBeDefined();
    expect(quote?.['total_usd']).toBe(scenario.tourist['agreed_total_usd']);
  });

  it('has an arrival flight and time matching the trip row', () => {
    const trip = trips.find((row) => row.ref === scenario.tourist['trip_ref']);
    expect(scenario.tourist['flight_number']).toBe(trip?.['flight_number']);
    expect(scenario.tourist['arrival_at']).toBe(trip?.['arrival_at']);
    expect(String(scenario.tourist['flight_number'])).toMatch(/^[A-Z]{2} ?\d{2,4}$/);
    expect(String(scenario.tourist['arrival_at'])).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
  });
});

describe('incident 1 — flight delayed 4 hours', () => {
  const delay = scenario.flight_delay;

  it('delays exactly 4 hours from the scheduled arrival', () => {
    expect(delay.hours).toBe(4);
    const gap =
      (Date.parse(delay.delayed_arrival_at) - Date.parse(delay.original_arrival_at)) / 3_600_000;
    expect(gap).toBe(4);
  });

  it('uses the driver and vehicle actually assigned to the airport transfer', () => {
    const transfer = stepRows.find(
      (row) => row.trip_ref === delay.trip_ref && row.kind === 'transfer',
    );
    expect(transfer).toBeDefined();
    expect(transfer?.['driver_ref']).toBe(delay.assigned_driver_ref);
    expect(transfer?.['vehicle_ref']).toBe(delay.assigned_vehicle_ref);
  });

  it('leaves the originally assigned driver unavailable at the new time', () => {
    const when = Date.parse(delay.delayed_arrival_at);
    const assigned = delay.driver_availability.find(
      (entry) => entry.driver_ref === delay.assigned_driver_ref,
    );
    expect(assigned).toBeDefined();
    const busy = (assigned?.busy ?? []).some(
      (slot) => when >= Date.parse(slot.from) && when <= Date.parse(slot.to),
    );
    expect(busy, `${String(assigned?.name)} must be busy after the delay`).toBe(true);
  });

  it('leaves exactly one other driver free at the new time', () => {
    const free = freeDrivers(delay.driver_availability, delay.delayed_arrival_at);
    expect(free).toHaveLength(1);
    expect(free[0]).toBe(delay.expected.free_driver_refs[0]);
    expect(free[0]).not.toBe(delay.assigned_driver_ref);
    // …and that driver is a real row of the drivers table.
    expect(drivers.some((row) => row.ref === free[0])).toBe(true);
  });

  it('had the assigned driver free at the original time, so the delay is what breaks it', () => {
    const free = freeDrivers(delay.driver_availability, delay.original_arrival_at);
    expect(free).toContain(delay.assigned_driver_ref);
  });
});

describe('incident 2 — vehicle breakdown', () => {
  const breakdown = scenario.vehicle_breakdown;

  it('breaks a vehicle that is in service, not the one already in maintenance', () => {
    const broken = vehicles.find((row) => row.ref === breakdown.vehicle_ref);
    expect(broken?.['status']).toBe('available');
    expect(vehicles.some((row) => row['status'] === 'maintenance')).toBe(true);
    expect(broken?.['type']).toBe('4x4');
  });

  it('has a spare vehicle that is a different, available vehicle', () => {
    expect(breakdown.spare_vehicle_ref).not.toBe(breakdown.vehicle_ref);
    const spare = vehicles.find((row) => row.ref === breakdown.spare_vehicle_ref);
    expect(spare?.['status']).toBe('available');
    const listed = breakdown.vehicle_availability.find(
      (entry) => entry.vehicle_ref === breakdown.spare_vehicle_ref,
    );
    expect(listed?.['status']).toBe('available');
  });

  it('has exactly one free driver at the breakdown time', () => {
    const free = freeDrivers(breakdown.driver_availability, breakdown.breakdown_at);
    expect(free).toHaveLength(1);
    expect(free[0]).toBe(breakdown.free_driver_ref);
    expect(free[0]).toBe(breakdown.expected.free_driver_refs[0]);
    expect(breakdown.expected.free_driver_count).toBe(1);
  });

  it('excludes the driver already on the trip from the free list', () => {
    const onTrip = stepRows
      .filter((row) => row.trip_ref === breakdown.trip_ref && row.driver_ref !== null)
      .map((row) => row.driver_ref);
    const free = freeDrivers(breakdown.driver_availability, breakdown.breakdown_at);
    for (const driverRef of onTrip) {
      expect(free).not.toContain(driverRef);
    }
  });

  it('affects steps that belong to the demo trip', () => {
    const affected = breakdown.vehicle_availability;
    expect(affected.length).toBeGreaterThanOrEqual(5);
    const stepRefs = stepRows
      .filter((row) => row.trip_ref === breakdown.trip_ref)
      .map((row) => row.ref);
    expect(stepRefs.length).toBeGreaterThan(0);
  });
});

describe('incident 3 — park closed by weather', () => {
  const closure = scenario.park_closure;

  it('closes a park where the trip really has an activity', () => {
    const closed = activities.find((row) => row.ref === closure.closed_activity_ref);
    expect(closed?.['park_ref']).toBe(closure.park_ref);
    const used = stepRows.some(
      (row) =>
        row.trip_ref === closure.trip_ref && row.activity_ref === closure.closed_activity_ref,
    );
    expect(used, 'the demo trip must contain the activity being closed').toBe(true);
  });

  it('offers an alternative in the same park, on the same day', () => {
    const alternative = activities.find((row) => row.ref === closure.alternative_activity_ref);
    expect(alternative?.['park_ref']).toBe(closure.park_ref);
    expect(alternative?.['ref']).not.toBe(closure.closed_activity_ref);
    expect(nameOf(activities, closure.alternative_activity_ref)).toContain('Ihema');
    // Same-day feasibility: the boat leaves at 15:00 and lasts 90 minutes.
    expect(String(alternative?.['start_time'])).toBe('15:00');
    expect(alternative?.['duration_minutes']).toBe(90);
  });

  it('states the price effect the Finance agent must compute', () => {
    const closed = activities.find((row) => row.ref === closure.closed_activity_ref);
    const alternative = activities.find((row) => row.ref === closure.alternative_activity_ref);
    const difference =
      Number(alternative?.['price_usd_per_person']) - Number(closed?.['price_usd_per_person']);
    expect(closure.expected['alternative_price_usd']).toBe(alternative?.['price_usd_per_person']);
    expect(closure.expected['closed_price_usd']).toBe(closed?.['price_usd_per_person']);
    // The boat is cheaper than the game drive, so the change moves money: the order is
    // high-risk and must wait for the operator (prompt.md §10, incident 3).
    expect(difference).toBeLessThan(0);
    // …and the fixture's own figure must agree with the activity prices.
    expect(difference).toBe(closure.price_difference_usd);
  });

  it('names a park that the seed ships as open, so closing it is an event', () => {
    const park = parks.find((row) => row.ref === closure.park_ref);
    expect(park?.['status']).toBe('open');
    expect(nameOf(parks, closure.park_ref)).toBe('Akagera National Park');
  });
});

describe('route not offered', () => {
  it('points at the Rubavu–Goma border with no trajet selling it', () => {
    const route = scenario.route_not_offered;
    const to = findTrajet(
      trajectory.map((row) => ({
        depart: String(row['depart']),
        arrivee: String(row['arrivee']),
        duree_minutes: Number(row['duree_minutes']),
        type_vehicule: row['type_vehicule'] as '4x4' | 'minibus',
        prix_usd: row['prix_usd'] as never,
        notes_touriste: row['notes_touriste'] as string | null,
        actif: Boolean(row['actif']),
        sur_devis: Boolean(row['sur_devis']),
      })),
      route.from,
      route.to,
      route.vehicle_type,
    );
    expect(to).toBeNull();
  });

  it('makes pricing refuse the Kigali → Goma transfer instead of inventing a price', () => {
    const to = scenario.route_not_offered.to;
    const from = scenario.route_not_offered.from;
    const lines: PricingLineInput[] = [
      {
        kind: 'transfer',
        label: 'Kigali → Goma',
        from,
        to,
        vehicleType: '4x4',
      },
    ];
    const result = computeQuote(
      { lines, settings: { marginPct: 15 as never, taxPct: 18 as never, depositPct: 30 as never } },
      {
        trajets: trajectory.map((row) => ({
          depart: String(row['depart']),
          arrivee: String(row['arrivee']),
          duree_minutes: Number(row['duree_minutes']),
          type_vehicule: row['type_vehicule'] as '4x4' | 'minibus',
          prix_usd: row['prix_usd'] as never,
          notes_touriste: row['notes_touriste'] as string | null,
          actif: Boolean(row['actif']),
          sur_devis: Boolean(row['sur_devis']),
        })),
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('route_not_offered');
      expect(result.route.why).toBe('missing');
    }
  });
});
