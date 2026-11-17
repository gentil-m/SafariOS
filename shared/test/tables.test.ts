import { describe, expect, it } from 'vitest';
import { COMMON_COLUMNS, workpegColumns } from '../src/schema/common';
import { moneyColumns, TABLE_ALIASES, TABLES, type TableAlias } from '../src/schema/tables';
import { FIXTURE_ROWS } from './fixtures';

describe('table registry', () => {
  it('declares the 22 tables of section 7, in order', () => {
    expect(TABLE_ALIASES).toHaveLength(22);
    expect(TABLE_ALIASES[0]).toBe('locations');
    expect(TABLE_ALIASES[21]).toBe('settings');
    expect(TABLE_ALIASES).toContain('agent_orders');
    expect(TABLE_ALIASES).toContain('channel_messages');
  });

  it('exposes the same aliases through the registry', () => {
    expect(Object.keys(TABLES)).toHaveLength(22);
    for (const alias of TABLE_ALIASES) {
      expect(TABLES[alias].alias).toBe(alias);
      expect(TABLES[alias].label.length).toBeGreaterThan(0);
    }
  });

  it('gives every table all five common columns, first', () => {
    for (const alias of TABLE_ALIASES) {
      const columns = TABLES[alias].columns;
      const firstFive = columns.slice(0, 5).map((meta) => meta.name);
      expect(firstFive, alias).toEqual(COMMON_COLUMNS.map((meta) => meta.name));
    }
  });

  it('never sends the replica-only column to Workpeg', () => {
    for (const alias of TABLE_ALIASES) {
      const names = workpegColumns(TABLES[alias].columns).map((meta) => meta.name);
      expect(names, alias).not.toContain('sync_state');
      expect(names, alias).toContain('ref');
    }
  });

  it('numbers column positions uniquely and in ascending order', () => {
    for (const alias of TABLE_ALIASES) {
      const positions = TABLES[alias].columns.map((meta) => meta.position);
      expect(new Set(positions).size, alias).toBe(positions.length);
      expect(
        [...positions].sort((a, b) => a - b),
        alias,
      ).toEqual(positions);
    }
  });

  it('keeps snake_case names and camelCase aliases in sync', () => {
    for (const alias of TABLE_ALIASES) {
      for (const meta of TABLES[alias].columns) {
        expect(meta.name, `${alias}.${meta.name}`).toMatch(/^[a-z][a-z0-9_]*$/);
        expect(meta.alias, `${alias}.${meta.alias}`).toMatch(/^[a-z][a-zA-Z0-9]*$/);
        expect(meta.description.length, `${alias}.${meta.name}`).toBeGreaterThan(3);
      }
    }
  });

  it('keeps the trajets field names exactly as fixed by the decision log', () => {
    const names = TABLES.trajets.columns.map((meta) => meta.name);
    expect(names).toEqual([
      'ref',
      'created_at',
      'updated_at',
      'source',
      'sync_state',
      'depart',
      'arrivee',
      'duree_minutes',
      'type_vehicule',
      'prix_usd',
      'notes_touriste',
      'actif',
      'sur_devis',
    ]);
  });

  it('marks every money column as cents (money rule)', () => {
    const moneyNames = [
      'prix_usd',
      'entry_fee_usd',
      'price_usd_foreign',
      'price_usd_per_person',
      'price_per_night_usd',
      'daily_rate_usd',
      'budget_usd',
      'subtotal_usd',
      'margin_usd',
      'tax_usd',
      'total_usd',
      'deposit_usd',
      'partner_cost_usd',
      'commission_usd',
      'amount_usd',
    ];
    for (const alias of TABLE_ALIASES) {
      for (const meta of moneyColumns(alias)) {
        expect(moneyNames, `${alias}.${meta.name}`).toContain(meta.name);
      }
    }
    // And the other way round: no money column escapes the rule.
    const declared = TABLE_ALIASES.flatMap((alias) => moneyColumns(alias).map((meta) => meta.name));
    for (const name of moneyNames) {
      expect(declared, name).toContain(name);
    }
  });

  it('marks percentage columns as percent points', () => {
    const percentNames = ['commission_pct'];
    const declared = TABLE_ALIASES.flatMap((alias) =>
      TABLES[alias].columns.filter((meta) => meta.unit === 'percent').map((meta) => meta.name),
    );
    expect(new Set(declared)).toEqual(new Set(percentNames));
  });

  it('declares every number column with decimal_places 0 except percentages', () => {
    for (const alias of TABLE_ALIASES) {
      for (const meta of TABLES[alias].columns) {
        if (meta.type !== 'number') {
          expect(meta.numberOptions, `${alias}.${meta.name}`).toBeUndefined();
          continue;
        }
        const options = meta.numberOptions;
        expect(options, `${alias}.${meta.name}`).toBeDefined();
        if (options === undefined) continue;
        // Money and counts are integers; a fractional amount is rejected by the platform.
        expect(options.decimal_places, `${alias}.${meta.name}`).toBe(
          meta.unit === 'percent' ? 1 : 0,
        );
        if (meta.unit === 'cents') expect(options.min, `${alias}.${meta.name}`).toBe(0);
      }
    }
  });

  it('never uses the currency column type (it is an ISO code, not an amount)', () => {
    for (const alias of TABLE_ALIASES) {
      for (const meta of TABLES[alias].columns) {
        expect(meta.type, `${alias}.${meta.name}`).not.toBe('currency');
      }
    }
  });

  it('declares trip_steps.rooms as an optional integer night-only column', () => {
    const rooms = TABLES.trip_steps.columns.find((meta) => meta.name === 'rooms');
    expect(rooms).toBeDefined();
    if (rooms === undefined) return;
    expect(rooms.type).toBe('number');
    expect(rooms.required).toBe(false);
    expect(rooms.unit).toBe('count');
    expect(rooms.numberOptions?.decimal_places).toBe(0);

    // The row schema keeps it nullable so transfers and activities can omit it.
    const step = FIXTURE_ROWS.trip_steps();
    expect(step.rooms).toBeNull();
    const night = { ...step, kind: 'night', rooms: 2 };
    const parsed = TABLES.trip_steps.rowSchema.parse(night) as Record<string, unknown>;
    expect(parsed['rooms']).toBe(2);
    expect(TABLES.trip_steps.rowSchema.safeParse({ ...night, rooms: 0 }).success).toBe(false);
  });

  it('parses and re-parses a representative row of every table (round-trip)', () => {
    for (const alias of TABLE_ALIASES) {
      const table = TABLES[alias];
      const fixture = FIXTURE_ROWS[alias as keyof typeof FIXTURE_ROWS]();
      const first = table.rowSchema.parse(fixture);
      const second = table.rowSchema.parse(first);
      expect(second, alias).toEqual(first);
      // Strict on unknown columns: a typo cannot silently enter the replica.
      expect(table.rowSchema.safeParse({ ...first, not_a_column: 1 }).success, alias).toBe(false);
    }
  });

  it('applies defaults for nullable business columns', () => {
    const minimal = {
      ref: 'loc_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
      created_at: '2026-12-11T05:00:00.000Z',
      updated_at: '2026-12-11T05:00:00.000Z',
      source: 'seed',
      name: 'Kigali',
      region: 'Kigali City',
      kind: 'city',
    };
    const parsed = TABLES.locations.rowSchema.parse(minimal) as Record<string, unknown>;
    expect(parsed['lat']).toBeNull();
    expect(parsed['lng']).toBeNull();
    expect(parsed['description']).toBeNull();
  });

  it('rejects money given as a decimal dollar amount', () => {
    const fixture = FIXTURE_ROWS.trajets();
    const result = TABLES.trajets.rowSchema.safeParse({ ...fixture, prix_usd: 180.5 });
    expect(result.success).toBe(false);
  });

  it('rejects an unknown enum value', () => {
    const fixture = FIXTURE_ROWS.vehicles();
    expect(TABLES.vehicles.rowSchema.safeParse({ ...fixture, status: 'sold' }).success).toBe(false);
  });

  it('exposes aliases usable as typed keys', () => {
    const alias: TableAlias = 'trips';
    expect(TABLES[alias].label).toBe('Trips');
  });
});
