/**
 * Typed row parsing.
 *
 * `TABLES` in `@safarios/shared` is a `Record<TableAlias, TableDef>` — perfect for a generator loop,
 * but its `rowSchema` is widened to `ZodObject<ZodRawShape>`, so `TABLES[alias].rowSchema.parse()`
 * returns `Record<string, unknown>`. Rebuilding the map from the concrete table objects keeps the
 * inferred row type per alias, which is what every service needs.
 *
 * Every row that enters a service goes through `parseRow`, so a malformed replica row (a stale Peg,
 * a corrupt seed) throws once, at the boundary, instead of producing `undefined` deep in a projection.
 */
import {
  accommodationsTable,
  activitiesTable,
  agentLogsTable,
  agentOrdersTable,
  bookingsTable,
  channelMessagesTable,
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
  settingsTable,
  TABLE_ALIASES,
  type TableAlias,
  trajetsTable,
  tripStepsTable,
  tripsTable,
  vehiclesTable,
} from '@safarios/shared';
import type { z } from 'zod';

/** Alias → concrete row schema, in `TABLE_ALIASES` order. */
export const ROW_SCHEMAS = {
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
  channel_messages: channelMessagesTable.rowSchema,
  incidents: incidentsTable.rowSchema,
  agent_orders: agentOrdersTable.rowSchema,
  agent_logs: agentLogsTable.rowSchema,
  settings: settingsTable.rowSchema,
} as const satisfies Record<TableAlias, z.ZodObject<z.ZodRawShape>>;

/** The stored row type of one table. */
export type RowOf<A extends TableAlias> = z.infer<(typeof ROW_SCHEMAS)[A]>;

/** Validates an unknown value as a row of `alias`; throws a `ZodError` on a mismatch. */
export function parseRow<A extends TableAlias>(alias: A, row: unknown): RowOf<A> {
  return ROW_SCHEMAS[alias].parse(row) as RowOf<A>;
}

/** Same as `parseRow`, but returns `null` instead of throwing. */
export function tryParseRow<A extends TableAlias>(alias: A, row: unknown): RowOf<A> | null {
  const parsed = ROW_SCHEMAS[alias].safeParse(row);
  return parsed.success ? (parsed.data as RowOf<A>) : null;
}

/** Narrow success/failure shape, so a loop reads like `safeParse` but stays typed per alias. */
export function safeParseRow<A extends TableAlias>(
  alias: A,
  row: unknown,
): { success: true; data: RowOf<A> } | { success: false } {
  const parsed = ROW_SCHEMAS[alias].safeParse(row);
  return parsed.success ? { success: true, data: parsed.data as RowOf<A> } : { success: false };
}

/** Parses a list, dropping the rows that do not match the table contract. */
export function parseRows<A extends TableAlias>(alias: A, rows: readonly unknown[]): RowOf<A>[] {
  const valid: RowOf<A>[] = [];
  for (const row of rows) {
    const parsed = tryParseRow(alias, row);
    if (parsed !== null) valid.push(parsed);
  }
  return valid;
}

/** Every alias, re-exported so a service does not import the registry just for the list. */
export { TABLE_ALIASES };
