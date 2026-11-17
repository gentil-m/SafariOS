/**
 * The validator must actually fail.
 *
 * A validation suite that only ever runs against good data proves nothing: it would pass with
 * every check deleted. These tests copy the data directory once into a temp folder, inject one
 * realistic defect into **the copy**, and assert that `validateSeed(copy)` reports it with the
 * file, row index, ref and path a human needs. The shipped data is never touched, so this file
 * can run in parallel with the rest of the suite.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DATA_DIR } from '../src/seed-files';
import { type SeedIssue, validateSeed } from '../src/validate';

/** One pristine copy of the data directory per test file run. */
const scratch = mkdtempSync(join(tmpdir(), 'safarios-seed-'));
const pristine = join(scratch, 'pristine');
cpSync(DATA_DIR, pristine, { recursive: true });

/** One fresh mutable copy, restored after each case. */
let working = join(scratch, 'working');
cpSync(pristine, working, { recursive: true });

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Resets the working copy to the shipped data. */
function reset(): void {
  rmSync(working, { recursive: true, force: true });
  working = join(scratch, `working-${Math.random().toString(36).slice(2)}`);
  cpSync(pristine, working, { recursive: true });
}

/** Applies `mutate` to one file of the working copy. */
function patch(name: string, mutate: (rows: Record<string, unknown>[]) => void): string {
  reset();
  const path = join(working, `${name}.json`);
  const rows = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>[];
  mutate(rows);
  writeFileSync(path, `${JSON.stringify(rows, null, 2)}\n`, 'utf8');
  return working;
}

/** Errors only: warnings do not fail the run. */
function errors(dir: string): readonly SeedIssue[] {
  return validateSeed(dir).issues.filter((issue) => issue.severity === 'error');
}

/** Asserts one error matches file, path and a message fragment, with a readable failure. */
function expectError(
  found: readonly SeedIssue[],
  file: string,
  path: string,
  fragment: string,
): void {
  const match = found.find(
    (issue) => issue.file === file && issue.path === path && issue.message.includes(fragment),
  );
  expect(
    match,
    `expected an error on ${file} ${path} containing "${fragment}", got:\n${found
      .map((issue) => `${issue.file} ${issue.path}: ${issue.message}`)
      .join('\n')}`,
  ).toBeDefined();
}

describe('the validator rejects', () => {
  it('a duplicate ref, and says why it matters', () => {
    const dir = patch('locations', (rows) => {
      rows[1] = { ...rows[1], ref: rows[0]?.['ref'] };
    });
    const found = errors(dir);
    expectError(found, 'locations.json', 'ref', 'duplicate ref');
    expect(found.some((issue) => issue.message.includes('via.key'))).toBe(true);
  });

  it('a *_ref pointing at nothing', () => {
    const dir = patch('permit_types', (rows) => {
      rows[0] = { ...rows[0], park_ref: 'prk_01M3TC5HZ80000000000000999' };
    });
    expectError(errors(dir), 'permit_types.json', 'park_ref', 'is not a row of parks');
  });

  it('a fractional money amount', () => {
    const dir = patch('trajets', (rows) => {
      rows[0] = { ...rows[0], prix_usd: 12000.5 };
    });
    expect(
      errors(dir).some((issue) => issue.file === 'trajets.json' && issue.path === 'prix_usd'),
    ).toBe(true);
  });

  it('a night step with no room count', () => {
    const dir = patch('trip_steps', (rows) => {
      const night = rows.find((row) => row['kind'] === 'night');
      if (night !== undefined) night['rooms'] = null;
    });
    expectError(errors(dir), 'trip_steps.json', 'rooms', 'must set rooms');
  });

  it('rooms on a step that is not a night', () => {
    const dir = patch('trip_steps', (rows) => {
      const transfer = rows.find((row) => row['kind'] === 'transfer');
      if (transfer !== undefined) transfer['rooms'] = 2;
    });
    expectError(errors(dir), 'trip_steps.json', 'rooms', 'must leave rooms null');
  });

  it('a quote whose total does not add up', () => {
    const dir = patch('quotes', (rows) => {
      const quote = rows[0];
      if (quote !== undefined) quote['total_usd'] = Number(quote['total_usd']) + 100;
    });
    expectError(errors(dir), 'quotes.json', 'total_usd', 'but total_usd is');
  });

  it('a booking that points at the wrong kind of resource', () => {
    const dir = patch('bookings', (rows) => {
      const room = rows.find((row) => row['kind'] === 'room');
      const vehicle = rows.find((row) => row['kind'] === 'vehicle');
      if (room !== undefined && vehicle !== undefined) {
        room['resource_ref'] = vehicle['resource_ref'];
      }
    });
    expectError(errors(dir), 'bookings.json', 'resource_ref', 'must point at a accommodations row');
  });

  it('a trip whose current quote belongs to another trip', () => {
    const dir = patch('trips', (rows) => {
      const [first, second] = rows;
      if (first !== undefined && second !== undefined) {
        second['current_quote_ref'] = first['current_quote_ref'];
      }
    });
    expectError(errors(dir), 'trips.json', 'current_quote_ref', 'belongs to trip');
  });

  it('two steps with the same seq on the same day', () => {
    const dir = patch('trip_steps', (rows) => {
      const [first, second] = rows;
      if (first !== undefined && second !== undefined) {
        second['trip_ref'] = first['trip_ref'];
        second['day'] = first['day'];
        second['seq'] = first['seq'];
      }
    });
    expectError(errors(dir), 'trip_steps.json', 'seq', 'duplicate seq');
  });

  it('a payment larger than its own invoice', () => {
    const dir = patch('payments', (rows) => {
      const payment = rows.find((row) => row['status'] === 'succeeded');
      if (payment !== undefined) payment['amount_usd'] = 99_999_999;
    });
    expectError(errors(dir), 'invoices.json', 'amount_usd', 'above the invoice amount');
  });

  it('an invoice marked paid with no payment behind it', () => {
    const dir = patch('payments', (rows) => {
      rows.splice(0, rows.length);
    });
    expectError(errors(dir), 'invoices.json', 'status', 'marked paid but succeeded payments total');
  });

  it('a template transfer no trajet prices', () => {
    const dir = patch('templates', (rows) => {
      const template = rows[0];
      if (template !== undefined) {
        template['transfers'] = [{ day: 1, from: 'loc_x', to: 'loc_y' }];
      }
    });
    expectError(errors(dir), 'templates.json', 'transfers[0].from', 'is not a locations row');
  });

  it('a _sources entry pointing at a ref that does not exist', () => {
    const dir = patch('_sources', (rows) => {
      rows[0] = { ...rows[0], ref: 'tjt_01M3TC5HZ80000000000000999' };
    });
    expectError(errors(dir), '_sources.json', 'ref', 'is not a row of');
  });

  it('a _sources entry naming a column the table does not have', () => {
    const dir = patch('_sources', (rows) => {
      rows[0] = { ...rows[0], column: 'not_a_column' };
    });
    expectError(errors(dir), '_sources.json', 'column', 'is not a column of');
  });

  it('a flight delay whose new time is not the stated delay', () => {
    const dir = patch('demo-scenario', (rows) => {
      const scenario = rows as unknown as Record<string, unknown>;
      const delay = scenario['flight_delay'] as Record<string, unknown>;
      delay['delayed_arrival_at'] = '2026-12-05T06:00:00.000Z';
    });
    expectError(
      errors(dir),
      'demo-scenario.json',
      'flight_delay.delayed_arrival_at',
      'after the original arrival',
    );
  });

  it('a flight delay that leaves two drivers free', () => {
    const dir = patch('demo-scenario', (rows) => {
      const scenario = rows as unknown as Record<string, unknown>;
      const delay = scenario['flight_delay'] as Record<string, unknown>;
      const drivers = delay['driver_availability'] as {
        driver_ref: string;
        status: string;
        busy: { from: string; to: string }[];
      }[];
      // Clear the other available drivers' bookings, so two are free at the new time.
      for (const driver of drivers) {
        if (driver.driver_ref === delay['assigned_driver_ref']) continue;
        if (driver.status === 'available') driver.busy = [];
      }
    });
    expectError(errors(dir), 'demo-scenario.json', 'flight_delay.driver_availability', 'found 2');
  });

  it('a breakdown with no free driver', () => {
    const dir = patch('demo-scenario', (rows) => {
      const scenario = rows as unknown as Record<string, unknown>;
      const breakdown = scenario['vehicle_breakdown'] as Record<string, unknown>;
      const drivers = breakdown['driver_availability'] as { status: string }[];
      for (const driver of drivers) driver.status = 'on_trip';
    });
    expectError(
      errors(dir),
      'demo-scenario.json',
      'vehicle_breakdown.driver_availability',
      'found 0',
    );
  });

  it('a park closure whose alternative is in another park', () => {
    let alternative = '';
    const dir = patch('demo-scenario', (rows) => {
      const scenario = rows as unknown as Record<string, unknown>;
      const closure = scenario['park_closure'] as Record<string, unknown>;
      // The Nyungwe canopy walk is a real activity, but it is not in Akagera.
      const activities = JSON.parse(
        readFileSync(join(working, 'activities.json'), 'utf8'),
      ) as Record<string, unknown>[];
      const parks = JSON.parse(readFileSync(join(working, 'parks.json'), 'utf8')) as Record<
        string,
        unknown
      >[];
      const nyungwe = parks.find((park) => String(park['name']).includes('Nyungwe'));
      const canopy = activities.find((activity) => activity['park_ref'] === nyungwe?.['ref']);
      alternative = String(canopy?.['ref']);
      closure['alternative_activity_ref'] = alternative;
    });
    expect(alternative).not.toBe('');
    expectError(
      errors(dir),
      'demo-scenario.json',
      'park_closure.alternative_activity_ref',
      'same park_ref',
    );
  });

  it('a "route not offered" demo whose route is in fact priced', () => {
    const dir = patch('demo-scenario', (rows) => {
      const scenario = rows as unknown as Record<string, unknown>;
      const route = scenario['route_not_offered'] as Record<string, unknown>;
      const locations = JSON.parse(readFileSync(join(working, 'locations.json'), 'utf8')) as Record<
        string,
        unknown
      >[];
      route['from'] = locations.find((row) => row['name'] === 'Kigali')?.['ref'];
      route['to'] = locations.find((row) => row['name'] === 'Musanze')?.['ref'];
    });
    expectError(
      errors(dir),
      'demo-scenario.json',
      'route_not_offered',
      'a trajet prices this route',
    );
  });

  it('an itinerary whose templateRef is unknown', () => {
    const dir = patch('trips', (rows) => {
      const trip = rows[0];
      if (trip === undefined) return;
      const itinerary = JSON.parse(String(trip['itinerary_json'])) as Record<string, unknown>;
      itinerary['templateRef'] = 'tpl_01M3TC5HZ80000000000000999';
      trip['itinerary_json'] = JSON.stringify(itinerary);
    });
    expectError(
      errors(dir),
      'trips.json',
      'itinerary_json.templateRef',
      'is not a row of templates.json',
    );
  });

  it('an itinerary whose day count disagrees with its template', () => {
    const dir = patch('trips', (rows) => {
      const trip = rows[0];
      if (trip === undefined) return;
      const itinerary = JSON.parse(String(trip['itinerary_json'])) as Record<string, unknown>;
      itinerary['days'] = (itinerary['days'] as unknown[]).slice(0, 2);
      trip['itinerary_json'] = JSON.stringify(itinerary);
    });
    expectError(errors(dir), 'trips.json', 'itinerary_json.templateRef', 'the template covers');
  });

  it('a row carrying a column the contract does not declare', () => {
    const dir = patch('vehicles', (rows) => {
      rows[0] = { ...rows[0], colour: 'blue' };
    });
    // strictObject reports the unknown key at the root of the row.
    expect(
      errors(dir).some(
        (issue) => issue.file === 'vehicles.json' && issue.message.includes('Unrecognized key'),
      ),
    ).toBe(true);
  });
});

describe('the shipped data', () => {
  it('validates clean', () => {
    expect(errors(DATA_DIR)).toEqual([]);
  });

  it('is untouched by the fault injection above', () => {
    const report = validateSeed();
    expect(report.valid).toBe(true);
    expect(report.totalRows).toBeGreaterThan(200);
  });
});
