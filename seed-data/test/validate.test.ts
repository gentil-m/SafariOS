/**
 * Contract validation of the seed JSON.
 *
 * These tests fail for the same reasons `pnpm --filter seed-data validate` fails, but through
 * the API so a CI runner reports the offending row instead of a wall of stderr.
 */

import { readFileSync } from 'node:fs';
import { CHANNELS, TABLE_ALIASES, TABLES, type TableAlias } from '@safarios/shared';
import { describe, expect, it } from 'vitest';
import { formatIssue, validateSeed } from '../src/validate';

const report = validateSeed();

describe('seed files', () => {
  it('reports no errors', () => {
    const errors = report.issues.filter((issue) => issue.severity === 'error');
    expect(errors.map(formatIssue)).toEqual([]);
  });

  it('loads all 22 contract tables', () => {
    expect([...report.rowCounts.keys()]).toEqual([...TABLE_ALIASES]);
  });

  it('has every table non-empty', () => {
    for (const alias of TABLE_ALIASES) {
      expect(report.rowCounts.get(alias), `${alias} must have rows`).toBeGreaterThan(0);
    }
  });

  it('stays under the ~250 row budget', () => {
    expect(report.totalRows).toBeLessThanOrEqual(250);
  });

  it('has no duplicate ref inside a table', () => {
    for (const [alias, table] of report.tables) {
      const refs = table.rows.map((row) => row['ref']);
      expect(new Set(refs).size, `${alias} refs must be unique`).toBe(refs.length);
    }
  });

  it('uses a ref prefix that matches the table', () => {
    // The contract gives every reference table its own 3-letter prefix; entities use theirs.
    const expected: Record<string, string> = {
      locations: 'loc',
      trajets: 'tjt',
      parks: 'prk',
      permit_types: 'pmt',
      permit_inventory: 'pin',
      activities: 'act',
      accommodations: 'acc',
      vehicles: 'veh',
      drivers: 'drv',
      guides: 'gde',
      customers: 'cus',
      trips: 'trp',
      trip_steps: 'stp',
      quotes: 'quo',
      bookings: 'bkg',
      invoices: 'inv',
      payments: 'pay',
      channel_messages: 'msg',
      incidents: 'inc',
      agent_orders: 'ord',
      agent_logs: 'log',
      settings: 'set',
    };
    for (const [alias, table] of report.tables) {
      for (const row of table.rows) {
        const ref = String(row['ref']);
        expect(ref.slice(0, 3), `${alias} row ${ref}`).toBe(expected[alias]);
        expect(ref).toMatch(/^[a-z]{3}_[0-9A-HJKMNP-TV-Z]{26}$/);
      }
    }
  });
});

describe('money', () => {
  it('stores every money column as an integer number of cents', () => {
    const moneyColumns: Record<string, readonly string[]> = {};
    for (const [alias, table] of report.tables) {
      for (const row of table.rows) {
        for (const [column, value] of Object.entries(row)) {
          if (!/_(usd|usd_per_person|usd_per_night|usd_foreign)$/.test(column)) continue;
          if (column === 'prix_usd') {
            // trajets.prix_usd is per vehicle and follows the same cents rule.
          }
          expect(Number.isInteger(value), `${alias}.${column} of ${String(row['ref'])}`).toBe(true);
          expect(value as number).toBeGreaterThanOrEqual(0);
          moneyColumns[alias] = [...(moneyColumns[alias] ?? []), column];
        }
      }
    }
    expect(Object.keys(moneyColumns).length).toBeGreaterThan(5);
  });

  it('keeps quote arithmetic consistent with the seeded settings', () => {
    const quotes = report.tables.get('quotes')?.rows ?? [];
    for (const quote of quotes) {
      const subtotal = quote['subtotal_usd'] as number;
      const margin = quote['margin_usd'] as number;
      const tax = quote['tax_usd'] as number;
      const total = quote['total_usd'] as number;
      expect(subtotal + margin + tax).toBe(total);
      // margin = 15 % of subtotal, tax = 18 % of (subtotal + margin), deposit = 30 % of total.
      expect(margin).toBe(Math.round((subtotal * 15) / 100));
      expect(tax).toBe(Math.round(((subtotal + margin) * 18) / 100));
      expect(quote['deposit_usd']).toBe(Math.round((total * 30) / 100));
    }
  });
});

describe('referential integrity', () => {
  it('resolves every reference column the contract declares', () => {
    // Driven by the contract's own `references` metadata, not by the `_ref` suffix:
    // `payments.provider_tx_ref` holds a provider id, not one of our refs.
    let checked = 0;
    for (const alias of TABLE_ALIASES) {
      const links = TABLES[alias].columns.filter((meta) => meta.references !== undefined);
      for (const row of report.tables.get(alias)?.rows ?? []) {
        for (const link of links) {
          const value = row[link.name];
          if (value === null) continue;
          const target = report.byRef.get(link.references as TableAlias);
          expect(target?.has(String(value)), `${alias}.${link.name} = ${String(value)}`).toBe(true);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it('resolves trip_steps into trips that exist', () => {
    const trips = new Set((report.tables.get('trips')?.rows ?? []).map((row) => row['ref']));
    for (const step of report.tables.get('trip_steps')?.rows ?? []) {
      expect(trips.has(step['trip_ref'])).toBe(true);
    }
  });

  it('gives every trip a current quote that belongs to it', () => {
    const quotes = new Map(
      (report.tables.get('quotes')?.rows ?? []).map((row) => [row['ref'], row['trip_ref']]),
    );
    for (const trip of report.tables.get('trips')?.rows ?? []) {
      const current = trip['current_quote_ref'];
      if (current === null) continue;
      expect(quotes.get(current)).toBe(trip['ref']);
      expect(current).toMatch(/^quo_/);
    }
  });

  it('gives every night step a room count', () => {
    for (const step of report.tables.get('trip_steps')?.rows ?? []) {
      if (step['kind'] !== 'night') {
        expect(step['rooms']).toBeNull();
        continue;
      }
      expect(typeof step['rooms']).toBe('number');
      expect(step['rooms'] as number).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('demo content', () => {
  it('offers the nine fixed routes the brief requires', () => {
    const locations = new Map(
      (report.tables.get('locations')?.rows ?? []).map((row) => [row['ref'], row['name']]),
    );
    const pairs = new Set(
      (report.tables.get('trajets')?.rows ?? [])
        .filter((row) => row['actif'] === true && row['sur_devis'] === false)
        .map((row) => `${locations.get(row['depart'])}->${locations.get(row['arrivee'])}`),
    );
    for (const route of [
      'Kigali->Musanze',
      'Musanze->Rubavu',
      'Rubavu->Karongi',
      'Karongi->Nyungwe National Park',
      'Nyungwe National Park->Kigali',
      'Kigali->Akagera National Park',
      'Akagera National Park->Kigali',
      'Kigali International Airport (KGL)->Kigali',
      'Rubavu->Kigali',
    ]) {
      expect(pairs.has(route), `missing route ${route}`).toBe(true);
    }
  });

  it('prices both vehicle types for every route, with tourist notes', () => {
    const trajets = report.tables.get('trajets')?.rows ?? [];
    const groups = new Map<string, Set<string>>();
    for (const trajet of trajets) {
      const key = `${String(trajet['depart'])}|${String(trajet['arrivee'])}`;
      const types = groups.get(key) ?? new Set<string>();
      types.add(String(trajet['type_vehicule']));
      groups.set(key, types);
      expect(String(trajet['notes_touriste']).length).toBeGreaterThan(40);
    }
    for (const [key, types] of groups) {
      expect([...types].sort(), key).toEqual(['4x4', 'minibus']);
    }
  });

  it('never offers Kigali → Goma', () => {
    const locations = new Map(
      (report.tables.get('locations')?.rows ?? []).map((row) => [row['ref'], row['name']]),
    );
    for (const trajet of report.tables.get('trajets')?.rows ?? []) {
      const to = locations.get(trajet['arrivee']);
      expect(to).not.toContain('Goma');
    }
  });

  it('suffixes every accommodation name with " (demo)"', () => {
    for (const hotel of report.tables.get('accommodations')?.rows ?? []) {
      expect(String(hotel['name'])).toMatch(/ \(demo\)$/);
    }
  });

  it('has 2-3 demo accommodations per area with mixed tiers', () => {
    const byLocation = new Map<string, Set<string>>();
    for (const hotel of report.tables.get('accommodations')?.rows ?? []) {
      const tiers = byLocation.get(String(hotel['location_ref'])) ?? new Set<string>();
      tiers.add(String(hotel['tier']));
      byLocation.set(String(hotel['location_ref']), tiers);
    }
    for (const [location, tiers] of byLocation) {
      expect(tiers.size, `${location} should span budget/mid/luxury`).toBeGreaterThanOrEqual(2);
    }
  });

  it('covers every trip status and every channel', () => {
    const trips = report.tables.get('trips')?.rows ?? [];
    expect(new Set(trips.map((trip) => trip['status']))).toEqual(
      new Set([
        'draft',
        'quoted',
        'accepted',
        'confirmed',
        'in_progress',
        'completed',
        'cancelled',
      ]),
    );
    // Telegram trips are opened live by the bot, not by the demo seed.
    expect(new Set(trips.map((trip) => trip['channel']))).toEqual(
      new Set(CHANNELS.filter((channel) => channel !== 'telegram')),
    );
    expect(trips.length).toBeGreaterThanOrEqual(6);
    expect(trips.length).toBeLessThanOrEqual(8);
  });

  it('leaves unpaid invoices for the remind-unpaid demo', () => {
    const invoices = report.tables.get('invoices')?.rows ?? [];
    const unpaid = invoices.filter(
      (invoice) => invoice['status'] === 'issued' || invoice['status'] === 'overdue',
    );
    expect(unpaid.length).toBeGreaterThanOrEqual(2);
    expect(invoices.some((invoice) => invoice['status'] === 'overdue')).toBe(true);
  });

  it('has a maintenance vehicle and five plates in the Rwandan format', () => {
    const vehicles = report.tables.get('vehicles')?.rows ?? [];
    expect(vehicles).toHaveLength(5);
    expect(vehicles.some((vehicle) => vehicle['status'] === 'maintenance')).toBe(true);
    expect(vehicles.filter((vehicle) => vehicle['type'] === '4x4')).toHaveLength(4);
    for (const vehicle of vehicles) {
      expect(String(vehicle['plate'])).toMatch(/^RA[A-Z] \d{3} [A-Z]$/);
    }
  });

  it('has the four itinerary templates with the required day counts', () => {
    // The contract has no templates table; the file is documented in docs/seed-data-sources.md.
    const templates = JSON.parse(
      readFileSync(new URL('../data/templates.json', import.meta.url), 'utf8'),
    ) as { name: string; days: number }[];
    expect(templates.map((template) => `${template.name}:${template.days}`)).toEqual([
      'Gorillas + Lake Kivu:6',
      'Akagera Safari:3',
      'Nyungwe Forest:4',
      'Complete Rwanda:10',
    ]);
  });
});

describe('settings', () => {
  it('encodes the agreed demo settings as strings', () => {
    const settings = new Map(
      (report.tables.get('settings')?.rows ?? []).map((row) => [row['key'], row['value']]),
    );
    expect(settings.get('margin_pct')).toBe('15');
    expect(settings.get('tax_pct')).toBe('18');
    expect(settings.get('deposit_pct')).toBe('30');
    expect(settings.get('auto_apply_low_risk_orders')).toBe('true');
    expect(settings.get('max_driving_minutes_per_day')).toBe('360');
    expect(settings.get('early_trek_before')).toBe('08:00');
    expect(settings.get('backend_url')).toBe('');
    expect(settings.get('sync_token')).toBe('');
  });
});

describe('annotations', () => {
  it('keeps _verify keys out of the validated rows', () => {
    for (const [alias, table] of report.tables) {
      for (const row of table.rows) {
        for (const key of Object.keys(row)) {
          expect(key.startsWith('_'), `${alias}.${key} must not reach a row`).toBe(false);
        }
      }
    }
  });

  it('documents every annotated row in _sources.json', () => {
    const documented = new Set(
      (
        JSON.parse(readFileSync(new URL('../data/_sources.json', import.meta.url), 'utf8')) as {
          ref: string;
        }[]
      ).map((item) => item.ref),
    );
    for (const [alias, table] of report.tables) {
      for (const ref of table.verifyRefs) {
        expect(documented.has(ref), `${alias} ${ref} is _verify but undocumented`).toBe(true);
      }
    }
  });
});
