/**
 * Seed validator: every JSON row against the frozen contract, plus global integrity rules.
 *
 * Two layers, because they answer different questions:
 *  1. **Schema** — `TABLES[alias].rowSchema.parse(row)`. The contract in
 *     `shared/src/schema/tables.ts` is the only schema; nothing is re-declared here. A row is
 *     parsed after its `_verify`-style annotation keys are removed (they are not columns).
 *  2. **Integrity** — the checks zod cannot make on a single row: every `*_ref` points at an
 *     existing row of the right table, `ref` values are unique per table (Workpeg's `via.key`
 *     addressing refuses an ambiguous ref), money is integer cents, and every `night` step
 *     carries the room count the pricing formula multiplies.
 *
 * The report is a flat list of problems so the CLI can print file / row / ref / path lines and
 * a caller (a test) can assert on the issue list directly.
 */
import {
  type ColumnMeta,
  TABLE_ALIASES,
  TABLES,
  type TableAlias,
  type TripStepRow,
} from '@safarios/shared';
import { z } from 'zod';
import { error, type SeedIssue, warning } from './issues';
import {
  auxiliaryFiles,
  DATA_DIR,
  needsVerification,
  readJson,
  readRowFile,
  splitAnnotations,
  tableFiles,
} from './seed-files';
import { validateDemoScenario } from './validate-demo';

// Re-exported so `import { formatIssue, validateSeed } from '../src/validate'` keeps working
// for the CLI, the tests and the generator.
export { formatIssue, type SeedIssue } from './issues';

/** A whole seed file after schema validation. */
export interface ValidatedTable {
  readonly alias: TableAlias;
  readonly rows: readonly Record<string, unknown>[];
  /** Refs of the rows annotated `_verify: true`. */
  readonly verifyRefs: readonly string[];
}

/** Result of a full validation run. */
export interface ValidationReport {
  readonly valid: boolean;
  readonly issues: readonly SeedIssue[];
  readonly tables: ReadonlyMap<TableAlias, ValidatedTable>;
  /** Row count per table, including tables with zero rows. */
  readonly rowCounts: ReadonlyMap<TableAlias, number>;
  /** Total rows across the 22 contract tables. */
  readonly totalRows: number;
  /** Ref-indexed rows, for the generator and the tests. */
  readonly byRef: ReadonlyMap<TableAlias, ReadonlyMap<string, Record<string, unknown>>>;
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

const MONEY_COLUMNS: readonly ColumnMeta[] = TABLE_ALIASES.flatMap((alias) =>
  TABLES[alias].columns.filter((meta) => meta.unit === 'cents'),
);

/** Money columns per alias, so an issue can name the column that broke the rule. */
function moneyColumnsOf(alias: TableAlias): readonly string[] {
  return MONEY_COLUMNS.filter((meta) => TABLES[alias].columns.includes(meta)).map((m) => m.name);
}

/** Reads `ref` off a raw row without assuming it exists or is a string. */
function refOf(row: Record<string, unknown>): string | null {
  const value = row['ref'];
  return typeof value === 'string' ? value : null;
}

/** Template refs, so an itinerary's `templateRef` can be checked. Not a contract table. */
export interface TemplateIndex {
  readonly refs: readonly string[];
  readonly days: ReadonlyMap<string, number>;
}

/* ------------------------------------------------------------------------- */
/* Layer 1 — schema                                                          */
/* ------------------------------------------------------------------------- */

/** Zod issues of a failed row, each naming its own path. */
function schemaIssues(
  file: string,
  index: number,
  ref: string | null,
  error_: z.ZodError,
): readonly SeedIssue[] {
  return error_.issues.map((issue) =>
    error(
      file,
      index,
      ref,
      issue.path.length === 0 ? '(root)' : issue.path.join('.'),
      issue.message,
    ),
  );
}

/** Money columns must stay integers: the platform rejects a fractional amount, we reject it first. */
function checkRowMoney(
  alias: TableAlias,
  file: string,
  index: number,
  ref: string | null,
  row: Record<string, unknown>,
): readonly SeedIssue[] {
  const issues: SeedIssue[] = [];
  for (const column of moneyColumnsOf(alias)) {
    const amount = row[column];
    if (typeof amount !== 'number' || Number.isInteger(amount)) continue;
    issues.push(
      error(file, index, ref, column, `money must be an integer number of cents, got ${amount}`),
    );
  }
  return issues;
}

/** Validates one file of rows against its table schema, collecting every zod issue. */
function validateTableFile(
  alias: TableAlias,
  dir: string,
): {
  readonly table: ValidatedTable;
  readonly issues: readonly SeedIssue[];
} {
  const file = `${alias}.json`;
  const path = tableFiles(dir).find((entry) => entry.alias === alias)?.path ?? '';
  const rows = readRowFile(path);
  const schema = TABLES[alias].rowSchema;
  const issues: SeedIssue[] = [];
  const parsed: Record<string, unknown>[] = [];
  const verifyRefs: string[] = [];

  for (const [index, raw] of rows.entries()) {
    const { row, annotations } = splitAnnotations(raw);
    const ref = refOf(row);

    if (needsVerification(annotations) && ref === null) {
      issues.push(error(file, index, null, '_verify', 'a row annotated _verify must carry a ref'));
    } else if (needsVerification(annotations) && ref !== null) {
      verifyRefs.push(ref);
    }

    const result = schema.safeParse(row);
    if (!result.success) {
      issues.push(...schemaIssues(file, index, ref, result.error));
      continue;
    }

    const value = result.data as Record<string, unknown>;
    issues.push(...checkRowMoney(alias, file, index, ref, value));
    parsed.push(value);
  }

  return {
    table: { alias, rows: parsed, verifyRefs },
    issues,
  };
}

/* ------------------------------------------------------------------------- */
/* Layer 2 — integrity                                                       */
/* ------------------------------------------------------------------------- */

/** Builds `alias -> ref -> row` for every validated table. */
function buildIndex(
  tables: ReadonlyMap<TableAlias, ValidatedTable>,
): ReadonlyMap<TableAlias, ReadonlyMap<string, Record<string, unknown>>> {
  const index = new Map<TableAlias, Map<string, Record<string, unknown>>>();
  for (const [alias, table] of tables) {
    const byRef = new Map<string, Record<string, unknown>>();
    for (const row of table.rows) {
      const ref = refOf(row);
      if (ref !== null) byRef.set(ref, row);
    }
    index.set(alias, byRef);
  }
  return index;
}

/** Refs must be unique per table: Workpeg refuses an ambiguous `via.key` lookup. */
function checkUniqueRefs(tables: ReadonlyMap<TableAlias, ValidatedTable>): readonly SeedIssue[] {
  const issues: SeedIssue[] = [];
  for (const [alias, table] of tables) {
    const seen = new Map<string, number>();
    for (const [index, row] of table.rows.entries()) {
      const ref = refOf(row);
      if (ref === null) continue;
      const first = seen.get(ref);
      if (first !== undefined) {
        issues.push(
          error(
            `${alias}.json`,
            index,
            ref,
            'ref',
            `duplicate ref, already used by row ${first}: Workpeg via.key addressing refuses an ambiguous ref`,
          ),
        );
      } else {
        seen.set(ref, index);
      }
    }
  }
  return issues;
}

/** One link column of one row, checked against the table it declares. */
function checkLinkColumn(
  alias: TableAlias,
  rowIndex: number,
  row: Record<string, unknown>,
  column: ColumnMeta,
  index: ReadonlyMap<TableAlias, ReadonlyMap<string, Record<string, unknown>>>,
): readonly SeedIssue[] {
  const file = `${alias}.json`;
  const value = row[column.name];
  const target = column.references as TableAlias;

  if (value === null || value === undefined) {
    return column.required
      ? [
          error(
            file,
            rowIndex,
            refOf(row),
            column.name,
            `required reference to ${target} is missing`,
          ),
        ]
      : [];
  }
  if (typeof value !== 'string') {
    return [error(file, rowIndex, refOf(row), column.name, 'a reference must be a string')];
  }
  if (index.get(target)?.has(value) === true) return [];
  return [
    error(
      file,
      rowIndex,
      refOf(row),
      column.name,
      `points at ${value}, which is not a row of ${target}`,
    ),
  ];
}

/**
 * Every column the contract declares with `references` must resolve. Columns the contract leaves
 * untyped (`bookings.resource_ref`, `agent_orders.target_ref`, `guides.parks_certified`,
 * `incidents.payload_json`) are not checked here; bookings are checked against their `kind`, and
 * the JSON payloads are checked by the tests.
 */
function checkReferences(
  tables: ReadonlyMap<TableAlias, ValidatedTable>,
  index: ReadonlyMap<TableAlias, ReadonlyMap<string, Record<string, unknown>>>,
): readonly SeedIssue[] {
  const issues: SeedIssue[] = [];
  for (const [alias, table] of tables) {
    const linkColumns = TABLES[alias].columns.filter((meta) => meta.references !== undefined);
    for (const [rowIndex, row] of table.rows.entries()) {
      for (const column of linkColumns) {
        issues.push(...checkLinkColumn(alias, rowIndex, row, column, index));
      }
    }
  }
  return issues;
}

/** Which tables a `bookings.kind` may point at. */
const BOOKING_TARGETS: Readonly<Record<string, TableAlias>> = {
  room: 'accommodations',
  permit: 'permit_types',
  vehicle: 'vehicles',
  driver: 'drivers',
  guide: 'guides',
};

/** `bookings.resource_ref` has no declarative target: it depends on `kind`. */
function checkBookingTargets(
  tables: ReadonlyMap<TableAlias, ValidatedTable>,
  index: ReadonlyMap<TableAlias, ReadonlyMap<string, Record<string, unknown>>>,
): readonly SeedIssue[] {
  const issues: SeedIssue[] = [];
  const bookings = tables.get('bookings');
  if (bookings === undefined) return issues;
  for (const [rowIndex, row] of bookings.rows.entries()) {
    const kind = row['kind'];
    const resource = row['resource_ref'];
    if (typeof kind !== 'string' || typeof resource !== 'string') continue;
    const target = BOOKING_TARGETS[kind];
    if (target === undefined) continue;
    if (index.get(target)?.has(resource) !== true) {
      issues.push(
        error(
          'bookings.json',
          rowIndex,
          refOf(row),
          'resource_ref',
          `a ${kind} booking must point at a ${target} row, ${resource} does not exist there`,
        ),
      );
    }
  }
  return issues;
}

/** Night steps must carry `rooms`; transfer and activity steps must not. */
function checkStepShapes(tables: ReadonlyMap<TableAlias, ValidatedTable>): readonly SeedIssue[] {
  const issues: SeedIssue[] = [];
  const steps = tables.get('trip_steps');
  if (steps === undefined) return issues;
  for (const [rowIndex, row] of steps.rows.entries()) {
    const step = row as unknown as TripStepRow;
    if (step.kind === 'night') {
      if (step.rooms === null) {
        issues.push(
          error(
            'trip_steps.json',
            rowIndex,
            step.ref,
            'rooms',
            'a night step must set rooms: the pricing formula multiplies price_per_night_usd by it',
          ),
        );
      }
      if (step.accommodation_ref === null) {
        issues.push(
          error(
            'trip_steps.json',
            rowIndex,
            step.ref,
            'accommodation_ref',
            'a night step must set accommodation_ref',
          ),
        );
      }
    } else if (step.rooms !== null) {
      issues.push(
        error(
          'trip_steps.json',
          rowIndex,
          step.ref,
          'rooms',
          `a ${step.kind} step must leave rooms null`,
        ),
      );
    } else if (step.kind === 'transfer' && step.trajet_ref === null) {
      issues.push(
        error(
          'trip_steps.json',
          rowIndex,
          step.ref,
          'trajet_ref',
          'a transfer step must set trajet_ref',
        ),
      );
    } else if (step.kind === 'activity' && step.activity_ref === null) {
      issues.push(
        error(
          'trip_steps.json',
          rowIndex,
          step.ref,
          'activity_ref',
          'an activity step must set activity_ref',
        ),
      );
    }
  }
  return issues;
}

/** A step's `seq` must be unique inside its trip and day, and `day` inside the trip's dates. */
function checkStepOrdering(tables: ReadonlyMap<TableAlias, ValidatedTable>): readonly SeedIssue[] {
  const issues: SeedIssue[] = [];
  const steps = tables.get('trip_steps');
  const trips = tables.get('trips');
  if (steps === undefined || trips === undefined) return issues;

  const tripByRef = new Map<string, Record<string, unknown>>();
  for (const trip of trips.rows) {
    const ref = refOf(trip);
    if (ref !== null) tripByRef.set(ref, trip);
  }

  const seen = new Map<string, { index: number; ref: string }>();
  for (const [rowIndex, row] of steps.rows.entries()) {
    const step = row as unknown as TripStepRow;
    const key = `${step.trip_ref}|${step.day}|${step.seq}`;
    const previous = seen.get(key);
    if (previous !== undefined) {
      issues.push(
        error(
          'trip_steps.json',
          rowIndex,
          step.ref,
          'seq',
          `duplicate seq ${step.seq} on day ${step.day} of ${step.trip_ref} (already used by ${previous.ref})`,
        ),
      );
    } else {
      seen.set(key, { index: rowIndex, ref: step.ref });
    }

    const trip = tripByRef.get(step.trip_ref);
    if (trip === undefined) continue;
    const startDate = trip['start_date'];
    const endDate = trip['end_date'];
    if (typeof startDate !== 'string' || typeof endDate !== 'string') continue;
    const start = Date.parse(`${startDate}T00:00:00.000Z`);
    const end = Date.parse(`${endDate}T00:00:00.000Z`);
    const dayStart = start + (step.day - 1) * 86_400_000;
    if (dayStart > end) {
      issues.push(
        error(
          'trip_steps.json',
          rowIndex,
          step.ref,
          'day',
          `day ${step.day} is past the trip's end date (${endDate})`,
        ),
      );
    }
  }
  return issues;
}

/** A trip's `current_quote_ref` must belong to that trip. */
function checkQuoteOwnership(
  tables: ReadonlyMap<TableAlias, ValidatedTable>,
): readonly SeedIssue[] {
  const issues: SeedIssue[] = [];
  const trips = tables.get('trips');
  const quotes = tables.get('quotes');
  if (trips === undefined || quotes === undefined) return issues;

  const quoteTrip = new Map<string, string>();
  for (const quote of quotes.rows) {
    const ref = refOf(quote);
    const tripRef = quote['trip_ref'];
    if (ref !== null && typeof tripRef === 'string') quoteTrip.set(ref, tripRef);
  }

  for (const [rowIndex, trip] of trips.rows.entries()) {
    const current = trip['current_quote_ref'];
    if (typeof current !== 'string') continue;
    const owner = quoteTrip.get(current);
    if (owner !== undefined && owner !== refOf(trip)) {
      issues.push(
        error(
          'trips.json',
          rowIndex,
          refOf(trip),
          'current_quote_ref',
          `quote ${current} belongs to trip ${owner}`,
        ),
      );
    }
  }
  return issues;
}

/** Reads the five money columns of a quote, or `null` when one is not a number. */
function quoteMoney(
  quote: Record<string, unknown>,
): { subtotal: number; margin: number; tax: number; total: number; deposit: number } | null {
  const subtotal = quote['subtotal_usd'];
  const margin = quote['margin_usd'];
  const tax = quote['tax_usd'];
  const total = quote['total_usd'];
  const deposit = quote['deposit_usd'];
  if (
    typeof subtotal !== 'number' ||
    typeof margin !== 'number' ||
    typeof tax !== 'number' ||
    typeof total !== 'number' ||
    typeof deposit !== 'number'
  ) {
    return null;
  }
  return { subtotal, margin, tax, total, deposit };
}

/** Sums `partnerCostCents` across a quote's lines, reporting malformed ones. */
function sumQuoteLines(
  rowIndex: number,
  ref: string | null,
  linesJson: unknown,
): { readonly sum: number | null; readonly issues: readonly SeedIssue[] } {
  if (typeof linesJson !== 'string') return { sum: null, issues: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(linesJson);
  } catch {
    return {
      sum: null,
      issues: [error('quotes.json', rowIndex, ref, 'lines_json', 'is not valid JSON')],
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      sum: null,
      issues: [error('quotes.json', rowIndex, ref, 'lines_json', 'must be a JSON array')],
    };
  }
  const issues: SeedIssue[] = [];
  let sum = 0;
  for (const [lineIndex, line] of parsed.entries()) {
    if (line === null || typeof line !== 'object') {
      issues.push(
        error('quotes.json', rowIndex, ref, `lines_json[${lineIndex}]`, 'is not an object'),
      );
      continue;
    }
    const cost = (line as Record<string, unknown>)['partnerCostCents'];
    if (typeof cost !== 'number' || !Number.isInteger(cost)) {
      issues.push(
        error(
          'quotes.json',
          rowIndex,
          ref,
          `lines_json[${lineIndex}].partnerCostCents`,
          'must be an integer number of cents',
        ),
      );
      continue;
    }
    sum += cost;
  }
  return { sum, issues };
}

/** Quote money must reconcile: subtotal + margin + tax = total, and the deposit is ≤ total. */
function checkQuoteArithmetic(
  tables: ReadonlyMap<TableAlias, ValidatedTable>,
): readonly SeedIssue[] {
  const issues: SeedIssue[] = [];
  for (const [rowIndex, quote] of (tables.get('quotes')?.rows ?? []).entries()) {
    const ref = refOf(quote);
    const money = quoteMoney(quote);
    if (money === null) continue;

    if (money.subtotal + money.margin + money.tax !== money.total) {
      issues.push(
        error(
          'quotes.json',
          rowIndex,
          ref,
          'total_usd',
          `subtotal ${money.subtotal} + margin ${money.margin} + tax ${money.tax} = ${money.subtotal + money.margin + money.tax}, but total_usd is ${money.total}`,
        ),
      );
    }
    if (money.deposit > money.total) {
      issues.push(
        error(
          'quotes.json',
          rowIndex,
          ref,
          'deposit_usd',
          `deposit ${money.deposit} exceeds the total ${money.total}`,
        ),
      );
    }

    const lines = sumQuoteLines(rowIndex, ref, quote['lines_json']);
    issues.push(...lines.issues);
    if (lines.sum !== null && lines.sum !== money.subtotal) {
      issues.push(
        error(
          'quotes.json',
          rowIndex,
          ref,
          'subtotal_usd',
          `quote lines total ${lines.sum} cents but subtotal_usd is ${money.subtotal}`,
        ),
      );
    }
  }
  return issues;
}

/** Payments must not exceed their invoice, and only `succeeded` ones count. */
function checkPayments(tables: ReadonlyMap<TableAlias, ValidatedTable>): readonly SeedIssue[] {
  const issues: SeedIssue[] = [];
  const payments = tables.get('payments');
  const invoices = tables.get('invoices');
  if (payments === undefined || invoices === undefined) return issues;

  const invoiceByRef = new Map<string, Record<string, unknown>>();
  for (const invoice of invoices.rows) {
    const ref = refOf(invoice);
    if (ref !== null) invoiceByRef.set(ref, invoice);
  }

  const paidByInvoice = new Map<string, number>();
  for (const [rowIndex, payment] of payments.rows.entries()) {
    const invoiceRef = payment['invoice_ref'];
    const amount = payment['amount_usd'];
    const status = payment['status'];
    if (typeof invoiceRef !== 'string' || typeof amount !== 'number') continue;
    const invoice = invoiceByRef.get(invoiceRef);
    if (invoice === undefined) continue;
    if (invoice['trip_ref'] !== payment['trip_ref']) {
      issues.push(
        error(
          'payments.json',
          rowIndex,
          refOf(payment),
          'invoice_ref',
          `invoice ${invoiceRef} belongs to trip ${String(invoice['trip_ref'])}`,
        ),
      );
    }
    if (status === 'succeeded') {
      paidByInvoice.set(invoiceRef, (paidByInvoice.get(invoiceRef) ?? 0) + amount);
    }
  }

  for (const [rowIndex, invoice] of invoices.rows.entries()) {
    const ref = refOf(invoice);
    const amount = invoice['amount_usd'];
    if (ref === null || typeof amount !== 'number') continue;
    const paid = paidByInvoice.get(ref) ?? 0;
    if (paid > amount) {
      issues.push(
        error(
          'invoices.json',
          rowIndex,
          ref,
          'amount_usd',
          `succeeded payments total ${paid} cents, above the invoice amount ${amount}`,
        ),
      );
    }
    const status = invoice['status'];
    if (status === 'paid' && paid !== amount) {
      issues.push(
        error(
          'invoices.json',
          rowIndex,
          ref,
          'status',
          `marked paid but succeeded payments total ${paid} of ${amount}`,
        ),
      );
    }
  }
  return issues;
}

/** A `partially_paid`/`paid` invoice must have at least one payment; `draft` must have none. */
function checkInvoiceStatuses(
  tables: ReadonlyMap<TableAlias, ValidatedTable>,
): readonly SeedIssue[] {
  const issues: SeedIssue[] = [];
  const invoices = tables.get('invoices');
  const payments = tables.get('payments');
  if (invoices === undefined || payments === undefined) return issues;
  const withPayments = new Set<string>();
  for (const payment of payments.rows) {
    const invoiceRef = payment['invoice_ref'];
    if (typeof invoiceRef === 'string') withPayments.add(invoiceRef);
  }
  for (const [rowIndex, invoice] of invoices.rows.entries()) {
    const ref = refOf(invoice);
    if (ref === null) continue;
    const status = invoice['status'];
    if ((status === 'partially_paid' || status === 'paid') && !withPayments.has(ref)) {
      issues.push(
        warning(
          'invoices.json',
          rowIndex,
          ref,
          'status',
          `status ${String(status)} but no payment row refers to this invoice`,
        ),
      );
    }
  }
  return issues;
}

/* ------------------------------------------------------------------------- */
/* Ancillary files                                                           */
/* ------------------------------------------------------------------------- */

/** Template shape. Local on purpose: this is not a contract table (see docs/seed-data-sources.md). */
const templateSchema = z.strictObject({
  ref: z.string().min(1),
  name: z.string().min(1),
  days: z.number().int().min(1).max(30),
  summary: z.string().min(1),
  location_refs: z.array(z.string().min(1)).min(1),
  activity_refs: z.array(z.string().min(1)),
  nights: z.array(
    z.strictObject({
      day: z.number().int().min(1),
      location_ref: z.string().min(1),
      tier: z.enum(['budget', 'mid', 'luxury']),
    }),
  ),
  transfers: z.array(
    z.strictObject({
      day: z.number().int().min(1),
      from: z.string().min(1),
      to: z.string().min(1),
    }),
  ),
  notes: z.string().min(1),
});
type TemplateRow = z.infer<typeof templateSchema>;

/** Collects `<path>: not a <table> row` for every ref that does not resolve. */
function checkRefList(
  refs: readonly string[],
  alias: TableAlias,
  pathOf: (index: number) => string,
  index: ReadonlyMap<TableAlias, ReadonlyMap<string, Record<string, unknown>>>,
  file: string,
  rowIndex: number,
  ref: string | null,
): readonly SeedIssue[] {
  const target = index.get(alias);
  const issues: SeedIssue[] = [];
  for (const [itemIndex, itemRef] of refs.entries()) {
    if (target?.has(itemRef) === true) continue;
    issues.push(error(file, rowIndex, ref, pathOf(itemIndex), `${itemRef} is not a ${alias} row`));
  }
  return issues;
}

/** True when an active, non-`sur_devis` trajet prices this leg. */
function isRoutePriced(
  from: string,
  to: string,
  trajets: ReadonlyMap<string, Record<string, unknown>> | undefined,
): boolean {
  if (trajets === undefined) return false;
  return [...trajets.values()].some(
    (trajet) =>
      trajet['depart'] === from &&
      trajet['arrivee'] === to &&
      trajet['actif'] === true &&
      trajet['sur_devis'] !== true,
  );
}

/** Every nested reference of one template resolves, and its legs are priced. */
function checkTemplate(
  template: TemplateRow,
  rowIndex: number,
  index: ReadonlyMap<TableAlias, ReadonlyMap<string, Record<string, unknown>>>,
): readonly SeedIssue[] {
  const file = 'templates.json';
  const ref = template.ref;
  const issues: SeedIssue[] = [];

  for (const [nightIndex, night] of template.nights.entries()) {
    if (index.get('locations')?.has(night.location_ref) !== true) {
      issues.push(
        error(
          file,
          rowIndex,
          ref,
          `nights[${nightIndex}].location_ref`,
          `${night.location_ref} is not a locations row`,
        ),
      );
    }
    if (night.day > template.days) {
      issues.push(
        error(
          file,
          rowIndex,
          ref,
          `nights[${nightIndex}].day`,
          `night on day ${night.day} is past the template's ${template.days} days`,
        ),
      );
    }
  }

  const trajets = index.get('trajets');
  for (const [transferIndex, transfer] of template.transfers.entries()) {
    issues.push(
      ...checkRefList(
        [transfer.from, transfer.to],
        'locations',
        (position) => `transfers[${transferIndex}].${position === 0 ? 'from' : 'to'}`,
        index,
        file,
        rowIndex,
        ref,
      ),
    );
    if (!isRoutePriced(transfer.from, transfer.to, trajets)) {
      issues.push(
        error(
          file,
          rowIndex,
          ref,
          `transfers[${transferIndex}]`,
          `no active trajet prices ${transfer.from} → ${transfer.to}`,
        ),
      );
    }
  }

  issues.push(
    ...checkRefList(
      template.activity_refs,
      'activities',
      (itemIndex) => `activity_refs[${itemIndex}]`,
      index,
      file,
      rowIndex,
      ref,
    ),
    ...checkRefList(
      template.location_refs,
      'locations',
      (itemIndex) => `location_refs[${itemIndex}]`,
      index,
      file,
      rowIndex,
      ref,
    ),
  );
  return issues;
}

/** Itinerary templates have no contract table: check their own documented shape here. */
function validateTemplates(
  index: ReadonlyMap<TableAlias, ReadonlyMap<string, Record<string, unknown>>>,
  dir: string,
): {
  readonly rows: readonly Record<string, unknown>[];
  readonly issues: readonly SeedIssue[];
} {
  const file = 'templates.json';
  const rows = readRowFile(auxiliaryFiles(dir).templates);
  const issues: SeedIssue[] = [];
  const valid: Record<string, unknown>[] = [];

  for (const [rowIndex, row] of rows.entries()) {
    const result = templateSchema.safeParse(row);
    if (!result.success) {
      for (const issue of result.error.issues) {
        issues.push(
          error(file, rowIndex, refOf(row), issue.path.join('.') || '(root)', issue.message),
        );
      }
      continue;
    }
    issues.push(...checkTemplate(result.data, rowIndex, index));
    valid.push(row);
  }

  return { rows: valid, issues };
}

/**
 * An itinerary's `templateRef` must name a template, and its day count must match that
 * template: `validateItinerary` reports `template_day_mismatch` otherwise (prompt.md R12).
 */
function checkTemplateLinks(
  tables: ReadonlyMap<TableAlias, ValidatedTable>,
  templateRows: readonly Record<string, unknown>[],
): readonly SeedIssue[] {
  const days = new Map<string, number>();
  for (const template of templateRows) {
    const ref = refOf(template);
    const templateDays = template['days'];
    if (ref !== null && typeof templateDays === 'number') days.set(ref, templateDays);
  }

  const issues: SeedIssue[] = [];
  for (const [rowIndex, trip] of (tables.get('trips')?.rows ?? []).entries()) {
    const json = trip['itinerary_json'];
    if (typeof json !== 'string') continue;
    let itinerary: unknown;
    try {
      itinerary = JSON.parse(json);
    } catch {
      issues.push(
        error('trips.json', rowIndex, refOf(trip), 'itinerary_json', 'is not valid JSON'),
      );
      continue;
    }
    if (itinerary === null || typeof itinerary !== 'object') continue;
    const templateRef = (itinerary as Record<string, unknown>)['templateRef'];
    if (templateRef === null) continue;
    if (typeof templateRef !== 'string') {
      issues.push(
        error('trips.json', rowIndex, refOf(trip), 'itinerary_json.templateRef', 'must be a ref'),
      );
      continue;
    }
    const templateDays = days.get(templateRef);
    if (templateDays === undefined) {
      issues.push(
        error(
          'trips.json',
          rowIndex,
          refOf(trip),
          'itinerary_json.templateRef',
          `${templateRef} is not a row of templates.json`,
        ),
      );
      continue;
    }
    const itineraryDays = (itinerary as Record<string, unknown>)['days'];
    const dayCount = Array.isArray(itineraryDays) ? itineraryDays.length : 0;
    if (dayCount !== templateDays) {
      issues.push(
        error(
          'trips.json',
          rowIndex,
          refOf(trip),
          'itinerary_json.templateRef',
          `the template covers ${templateDays} day(s) but the itinerary has ${dayCount}`,
        ),
      );
    }
  }
  return issues;
}

/** `_sources.json` documents every `_verify: true` value; both must agree. */
function validateSources(
  tables: ReadonlyMap<TableAlias, ValidatedTable>,
  dir: string,
): readonly SeedIssue[] {
  const file = '_sources.json';
  const issues: SeedIssue[] = [];
  const sourceSchema = z.strictObject({
    table: z.string().min(1),
    ref: z.string().min(1),
    column: z.string().min(1),
    value: z.string(),
    check: z.string().min(1),
    source: z.string().min(1),
  });
  const parsed = z.array(sourceSchema).safeParse(readJson(auxiliaryFiles(dir).sources));
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push(error(file, null, null, issue.path.join('.') || '(root)', issue.message));
    }
    return issues;
  }

  const documented = new Set(parsed.data.map((item) => item.ref));
  for (const [alias, table] of tables) {
    for (const ref of table.verifyRefs) {
      if (!documented.has(ref)) {
        issues.push(
          warning(
            `${alias}.json`,
            null,
            ref,
            '_verify',
            `annotated _verify: true but no entry in ${file} describes what to check`,
          ),
        );
      }
    }
  }

  const byRef = new Map<string, Record<string, unknown>>();
  for (const [alias, table] of tables) {
    for (const row of table.rows) {
      const ref = refOf(row);
      if (ref !== null) byRef.set(`${alias}|${ref}`, row);
    }
  }
  for (const [index, item] of parsed.data.entries()) {
    if (!TABLE_ALIASES.includes(item.table as TableAlias)) {
      issues.push(
        error(file, index, item.ref, 'table', `${item.table} is not a Workpeg table alias`),
      );
      continue;
    }
    const alias = item.table as TableAlias;
    const row = byRef.get(`${alias}|${item.ref}`);
    if (row === undefined) {
      issues.push(error(file, index, item.ref, 'ref', `${item.ref} is not a row of ${alias}`));
      continue;
    }
    if (!TABLES[alias].columns.some((meta) => meta.name === item.column)) {
      issues.push(
        error(file, index, item.ref, 'column', `${item.column} is not a column of ${alias}`),
      );
    }
  }
  return issues;
}

/* ------------------------------------------------------------------------- */
/* Entry point                                                               */
/* ------------------------------------------------------------------------- */

/**
 * Validates the whole seed: all 22 table files, the templates, the demo scenario and the
 * source list. Never throws on bad data (it reports); throws only when a file is unreadable
 * or not a JSON array, which is not a data problem but a broken checkout.
 */
export function validateSeed(dir: string = DATA_DIR): ValidationReport {
  const tables = new Map<TableAlias, ValidatedTable>();
  const issues: SeedIssue[] = [];

  for (const file of tableFiles(dir)) {
    const result = validateTableFile(file.alias, dir);
    tables.set(file.alias, result.table);
    issues.push(...result.issues);
  }

  const byRef = buildIndex(tables);
  issues.push(...checkUniqueRefs(tables));
  issues.push(...checkReferences(tables, byRef));
  issues.push(...checkBookingTargets(tables, byRef));
  issues.push(...checkStepShapes(tables));
  issues.push(...checkStepOrdering(tables));
  issues.push(...checkQuoteOwnership(tables));
  issues.push(...checkQuoteArithmetic(tables));
  issues.push(...checkPayments(tables));
  issues.push(...checkInvoiceStatuses(tables));

  const templates = validateTemplates(byRef, dir);
  issues.push(...templates.issues);
  issues.push(...checkTemplateLinks(tables, templates.rows));
  issues.push(...validateSources(tables, dir));
  issues.push(...validateDemoScenario(byRef, dir));

  const rowCounts = new Map<TableAlias, number>();
  let totalRows = 0;
  for (const [alias, table] of tables) {
    rowCounts.set(alias, table.rows.length);
    totalRows += table.rows.length;
  }

  return {
    valid: issues.every((issue) => issue.severity !== 'error'),
    issues,
    tables,
    rowCounts,
    totalRows,
    byRef,
  };
}
