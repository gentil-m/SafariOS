/**
 * Typed row access over `ReplicaReader`.
 *
 * `TABLES[alias].rowSchema` is widened to `ZodObject<ZodRawShape>` in shared, so the generic map
 * returns `Record<string, unknown>`. Rebuilding it from the concrete table objects keeps the row
 * type per alias, which is what every tool handler wants.
 *
 * A malformed replica row is skipped (and counted) rather than thrown: one stale Peg row must not
 * break a whole run, but the count is reported so the log shows it.
 */

import type { TableAlias } from '@safarios/shared';
import {
  accommodationsTable,
  activitiesTable,
  bookingsTable,
  customersTable,
  driversTable,
  guidesTable,
  incidentsTable,
  invoicesTable,
  locationsTable,
  parksTable,
  paymentsTable,
  permitInventoryTable,
  permitTypesTable,
  quotesTable,
  trajetsTable,
  tripStepsTable,
  tripsTable,
  vehiclesTable,
} from '@safarios/shared';
import type { z } from 'zod';
import type { ListRowsOptions, ReplicaReader } from '../ports';

/** Alias → concrete row schema. Only the tables the agents read. */
export const READ_SCHEMAS = {
  locations: locationsTable.rowSchema,
  trajets: trajetsTable.rowSchema,
  parks: parksTable.rowSchema,
  permit_types: permitTypesTable.rowSchema,
  permit_inventory: permitInventoryTable.rowSchema,
  activities: activitiesTable.rowSchema,
  accommodations: accommodationsTable.rowSchema,
  vehicles: vehiclesTable.rowSchema,
  drivers: driversTable.rowSchema,
  guides: guidesTable.rowSchema,
  customers: customersTable.rowSchema,
  trips: tripsTable.rowSchema,
  trip_steps: tripStepsTable.rowSchema,
  quotes: quotesTable.rowSchema,
  bookings: bookingsTable.rowSchema,
  invoices: invoicesTable.rowSchema,
  payments: paymentsTable.rowSchema,
  incidents: incidentsTable.rowSchema,
} as const;

export type ReadAlias = keyof typeof READ_SCHEMAS;

/** Row type of one readable table. */
export type RowOf<A extends ReadAlias> = z.infer<(typeof READ_SCHEMAS)[A]>;

export interface ReadResult<T> {
  readonly rows: readonly T[];
  /** How many rows the replica returned but the schema rejected. */
  readonly invalid: number;
}

/**
 * Reads and parses rows of one table. Rows that fail their schema are dropped and counted.
 */
export async function readTable<A extends ReadAlias>(
  reader: ReplicaReader,
  alias: A,
  options: ListRowsOptions = {},
): Promise<ReadResult<RowOf<A>>> {
  const raw = await reader.listRows(alias as TableAlias, options);
  const schema = READ_SCHEMAS[alias];
  const rows: RowOf<A>[] = [];
  let invalid = 0;
  for (const candidate of raw) {
    const parsed = schema.safeParse(candidate);
    if (parsed.success) rows.push(parsed.data as RowOf<A>);
    else invalid += 1;
  }
  return { rows, invalid };
}

/** Parses a single row of a known table; `null` when it is missing or malformed. */
export function parseRow<A extends ReadAlias>(alias: A, value: unknown): RowOf<A> | null {
  if (value === null || value === undefined) return null;
  const parsed = READ_SCHEMAS[alias].safeParse(value);
  return parsed.success ? (parsed.data as RowOf<A>) : null;
}

/** Reads one row by `ref`. */
export async function readOne<A extends ReadAlias>(
  reader: ReplicaReader,
  alias: A,
  ref: string,
): Promise<RowOf<A> | null> {
  return parseRow(alias, await reader.getRow(alias as TableAlias, ref));
}

/* ------------------------------------------------------------------------- */
/* Small pure helpers the tool handlers share                                */
/* ------------------------------------------------------------------------- */

/** Case- and accent-insensitive comparison key, so "Rubavu" matches "rubavu ". */
export function nameKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

/**
 * Resolves a place given either its `ref` or its free-text name, as the LLM may pass either
 * (`get_trajet(from: "Kigali")` is legitimate — prompt.md §10 says the tool must resolve it).
 */
export function resolveLocation<T extends { readonly ref: string; readonly name: string }>(
  locations: readonly T[],
  value: string,
): T | null {
  const key = nameKey(value);
  const byRef = locations.find((row) => row.ref === value);
  if (byRef !== undefined) return byRef;
  const exact = locations.find((row) => nameKey(row.name) === key);
  if (exact !== undefined) return exact;

  // A unique prefix match ("Musanze" for "Musanze (Ruhengeri)").
  const starts = locations.filter((row) => nameKey(row.name).startsWith(key));
  if (starts.length === 1) return starts[0] ?? null;

  // A unique whole-word match: "Goma" finds "Rubavu–Goma border", which is how a tourist names a
  // border gate the operator does not sell (the R8 demo). Word-based, so "lake" cannot match
  // every place whose name happens to contain those letters.
  const tokens = key.split(/[^a-z0-9]+/u).filter((token) => token !== '');
  if (tokens.length === 0) return null;
  const words = locations.filter((row) =>
    tokens.every((token) =>
      nameKey(row.name)
        .split(/[^a-z0-9]+/u)
        .includes(token),
    ),
  );
  return words.length === 1 ? (words[0] ?? null) : null;
}

/**
 * `true` when a booking covers `date` (inclusive `date_from`, exclusive `date_to`) — the same
 * occupancy convention `shared/src/itinerary.ts` uses for rooms.
 */
export function coversDate(
  booking: Pick<RowOf<'bookings'>, 'date_from' | 'date_to'>,
  date: string,
): boolean {
  return booking.date_from <= date && booking.date_to > date;
}

/** `true` when a booking is a live hold (`held` or `confirmed`). */
export function isLiveBooking(booking: Pick<RowOf<'bookings'>, 'status'>): boolean {
  return booking.status === 'held' || booking.status === 'confirmed';
}

/** The `YYYY-MM-DD` dates strictly covered by a booking range. */
export function datesBetween(dateFrom: string, dateTo: string): string[] {
  const out: string[] = [];
  let cursor = Date.parse(`${dateFrom}T00:00:00.000Z`);
  const end = Date.parse(`${dateTo}T00:00:00.000Z`);
  while (cursor < end) {
    out.push(new Date(cursor).toISOString().slice(0, 10));
    cursor += 86_400_000;
  }
  return out;
}
