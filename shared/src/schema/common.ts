/**
 * Common columns shared by every Workpeg table, plus the column-metadata model.
 *
 * The metadata in this file is plain, JSON-serialisable data on purpose: the future
 * `pnpm gen` step (Python Peg generator) walks `TABLES` and emits
 * `peg/safarios/ui/generated/schema.py` from it. Never put zod objects (or any
 * non-serialisable value) in a `ColumnMeta`.
 *
 * Money rule (see `../money.ts`): every column whose name ends with `_usd`,
 * `_usd_per_person`, `_usd_per_night` or `_usd_foreign` stores an INTEGER NUMBER OF
 * US CENTS. Those columns are declared with `type: 'number'` and `unit: 'cents'`
 * because a Workpeg `number` column holds an exact integer, while the `currency`
 * column type is unverified for cents (// VERIFY(workpeg)).
 */
import { z } from 'zod';

/**
 * Column types accepted by Workpeg table definitions (verified on SDK 0.167.0, section 7).
 * `select` is deprecated in favour of `mutable_select`.
 *
 * Facts we now rely on:
 *  - `currency` is NOT money: it holds an ISO-4217 code (`"USD"`), never an amount. We do not
 *    use it; money columns are `number` + integer cents.
 *  - `number` accepts `options: {min, max, decimal_places}` and out-of-range values are rejected
 *    by the platform, so money columns are declared with `decimal_places: 0`.
 *  - `datetime` is an ISO 8601 string, optionally refined by `metadata` to `date`/`time`.
 *  - `mutable_select` stores the `ref` of `options.choices`; we still prefer `text` + zod enums
 *    so the contract stays portable and unit-testable in TypeScript.
 */
export type WorkpegColumnType =
  | 'text'
  | 'number'
  | 'boolean'
  | 'datetime'
  | 'currency'
  | 'country'
  | 'teammate'
  | 'uuid'
  | 'file'
  | 'mutable_select'
  | 'many_to_many'
  | 'recurrence';

/** Semantic unit of a column value, so generators never have to guess. */
export type ColumnUnit =
  | 'plain'
  | 'cents' // integer number of US cents (money)
  | 'percent' // human percent points, e.g. 15 means 15 %
  | 'minutes'
  | 'count'
  | 'json' // stringified JSON held in a `text` column
  | 'ref' // our own `xxx_<ULID>` identifier
  | 'date' // ISO 8601 calendar date, YYYY-MM-DD
  | 'datetime' // ISO 8601 UTC datetime string
  | 'time' // HH:MM local time (Africa/Kigali) for schedules
  | 'coordinate' // decimal degrees
  | 'phone'
  | 'email'
  | 'url';

/** Description of one Workpeg column — consumed by the Python generator. */
export interface ColumnMeta {
  /** snake_case column name as stored in the Workpeg table. */
  readonly name: string;
  /** camelCase alias used in the API, TypeScript and agent tools. */
  readonly alias: string;
  readonly type: WorkpegColumnType;
  /** 1-based position inside the Workpeg table definition. */
  readonly position: number;
  readonly required: boolean;
  readonly description: string;
  readonly unit: ColumnUnit;
  /** Allowed values when the column is an enum backed by `text`. */
  readonly enumValues?: readonly string[];
  /** Table alias of the referenced row (`ref` value), when the column is a link. */
  readonly references?: string;
  /** True when the column only exists in the replica (never sent to Workpeg). */
  readonly replicaOnly?: boolean;
  /**
   * `options` to send with `workpeg.create_table` for a `number` column. Money columns always
   * carry `{ decimal_places: 0 }` so the platform itself rejects a fractional amount.
   */
  readonly numberOptions?: {
    readonly min?: number;
    readonly max?: number;
    readonly decimal_places?: number;
  };
  /** `metadata` to send for a `datetime` column (`{datatype: "date" | "time"}`). */
  readonly datetimeMetadata?: { readonly datatype: 'date' | 'time' | 'deadline' };
}

/**
 * Extra Workpeg column options the generator must emit alongside `type`. `number` columns are
 * validated by the platform, so ranges are declared here rather than only in zod.
 */
export interface ColumnOptions {
  readonly unit?: ColumnUnit;
  readonly enumValues?: readonly string[];
  readonly references?: string;
  readonly replicaOnly?: boolean;
  /** `number` only: `decimal_places` (0 for money and every integer count). */
  readonly decimalPlaces?: number;
  /** `number` only: minimum accepted by Workpeg. */
  readonly min?: number;
  /** `number` only: maximum accepted by Workpeg. */
  readonly max?: number;
  /** `datetime` only: refine the column to a date or a time of day. */
  readonly dateKind?: 'date' | 'time' | 'deadline';
}

/**
 * Helper that describes one Workpeg column. Keeps call sites terse and makes sure
 * every column carries the metadata the generator and the Peg need.
 */
export function column(
  name: string,
  alias: string,
  type: WorkpegColumnType,
  position: number,
  required: boolean,
  description: string,
  extra: ColumnOptions = {},
): ColumnMeta {
  const unit = extra.unit ?? defaultUnit(type);
  return {
    name,
    alias,
    type,
    position,
    required,
    description,
    unit,
    ...(extra.enumValues ? { enumValues: extra.enumValues } : {}),
    ...(extra.references ? { references: extra.references } : {}),
    ...(extra.replicaOnly ? { replicaOnly: true } : {}),
    ...(type === 'number'
      ? {
          numberOptions: {
            ...defaultNumberOptions(unit),
            ...(extra.min === undefined ? {} : { min: extra.min }),
            ...(extra.max === undefined ? {} : { max: extra.max }),
            ...(extra.decimalPlaces === undefined ? {} : { decimal_places: extra.decimalPlaces }),
          },
        }
      : {}),
    ...(type === 'datetime' && extra.dateKind
      ? { datetimeMetadata: { datatype: extra.dateKind } }
      : {}),
  };
}

/**
 * Default Workpeg `options` for a `number` column: money and counts are integers, so the
 * platform rejects a fractional value before our zod ever runs. Percentages allow one decimal.
 */
function defaultNumberOptions(unit: ColumnUnit): {
  min?: number;
  max?: number;
  decimal_places: number;
} {
  switch (unit) {
    case 'cents':
      return { min: 0, decimal_places: 0 };
    case 'count':
      return { min: 0, decimal_places: 0 };
    case 'minutes':
      return { min: 0, decimal_places: 0 };
    case 'percent':
      return { min: 0, max: 100, decimal_places: 1 };
    default:
      return { decimal_places: 0 };
  }
}

function defaultUnit(type: WorkpegColumnType): ColumnUnit {
  switch (type) {
    case 'datetime':
      return 'datetime';
    case 'number':
      return 'count';
    case 'teammate':
    case 'uuid':
      return 'ref';
    case 'file':
      return 'url';
    default:
      return 'plain';
  }
}

/* ------------------------------------------------------------------------- */
/* Values and enums                                                          */
/* ------------------------------------------------------------------------- */

/** Who created the row. */
export const SOURCES = ['operator', 'agent', 'tourist', 'seed', 'system'] as const;
export type Source = (typeof SOURCES)[number];
export const sourceSchema = z.enum(SOURCES);

/** Replica-only sync state — never stored in Workpeg (see section 7). */
export const SYNC_STATES = ['synced', 'pending', 'failed'] as const;
export type SyncState = (typeof SYNC_STATES)[number];
export const syncStateSchema = z.enum(SYNC_STATES);

/** ISO 8601 UTC datetime string, e.g. `2026-12-11T05:00:00.000Z`. */
// Verified on SDK 0.167.0: a Workpeg `datetime` column is an ISO 8601 string, optionally
// refined with `metadata: {datatype: "date" | "time"}`. We keep the string form end to end.
export const isoDateTimeSchema = z.iso.datetime();
export type IsoDateTime = z.infer<typeof isoDateTimeSchema>;

/** ISO 8601 calendar date, e.g. `2026-12-11`. */
export const isoDateSchema = z.iso.date();
export type IsoDate = z.infer<typeof isoDateSchema>;

/** `HH:MM` in Africa/Kigali (CAT, UTC+2). Local clock time, no timezone suffix. */
export const timeOfDaySchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Expected HH:MM (00:00-23:59)');
export type TimeOfDay = z.infer<typeof timeOfDaySchema>;

/** Our own identifier: `<prefix>_<ULID>`. See `../ids.ts`. */
export const refSchema = z
  .string()
  .regex(/^[a-z]{3}_[0-9A-HJKMNP-TV-Z]{26}$/, 'Expected <prefix>_<ULID>');
export type Ref = z.infer<typeof refSchema>;

/** Free-form notes. */
export const notesSchema = z.string();
export type Notes = z.infer<typeof notesSchema>;

/* ------------------------------------------------------------------------- */
/* Common columns                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Common columns present on every table. Positions 1–5 are reserved for common
 * columns (5 is `sync_state`, replica-only); business columns start at 10.
 *
 * // VERIFY(workpeg): assumes a Workpeg write rejects (or ignores) an undeclared
 * `sync_state` column. `workpegColumns()` filters it out so it is never sent. See VERIFY.md V5.
 */
export const COMMON_COLUMNS: readonly ColumnMeta[] = [
  column(
    'ref',
    'ref',
    'text',
    1,
    true,
    'Our own identifier (<prefix>_<ULID>). Generated by the creator of the row, never by Workpeg.',
    { unit: 'ref' },
  ),
  column('created_at', 'createdAt', 'datetime', 2, true, 'Creation timestamp, ISO 8601 UTC.', {
    unit: 'datetime',
  }),
  column('updated_at', 'updatedAt', 'datetime', 3, true, 'Last update timestamp, ISO 8601 UTC.', {
    unit: 'datetime',
  }),
  column(
    'source',
    'source',
    'text',
    4,
    true,
    'Who created the row: operator | agent | tourist | seed | system.',
    { enumValues: SOURCES },
  ),
  column(
    'sync_state',
    'syncState',
    'text',
    5,
    false,
    'Replica only (not a Workpeg column): whether the backend copy matches the source of truth.',
    { enumValues: SYNC_STATES, replicaOnly: true },
  ),
];

/** First position used by a business column. */
export const BUSINESS_COLUMN_START = 10;

/** zod shape of the common columns, merged into every table row schema. */
export const commonColumnsSchema = z.object({
  ref: refSchema,
  created_at: isoDateTimeSchema,
  updated_at: isoDateTimeSchema,
  source: sourceSchema,
});

/** Replica-only additions: present on rows stored in ReplicaDO, absent in Workpeg. */
export const replicaColumnsSchema = z.object({
  sync_state: syncStateSchema.optional(),
});

/**
 * Every column of a table: common ones first, business ones after (auto-numbered from
 * `BUSINESS_COLUMN_START` when their position is 0).
 */
export function withCommonColumns(business: readonly ColumnMeta[]): readonly ColumnMeta[] {
  const positioned = business.map((meta, index) =>
    meta.position === 0 ? { ...meta, position: BUSINESS_COLUMN_START + index } : meta,
  );
  return [...COMMON_COLUMNS, ...positioned];
}

/** Columns that must be sent to Workpeg when creating the table (drops replica-only ones). */
export function workpegColumns(columns: readonly ColumnMeta[]): readonly ColumnMeta[] {
  return columns.filter((meta) => meta.replicaOnly !== true);
}

/** snake_case → camelCase, used for aliases and API payloads. */
export function toCamelCase(name: string): string {
  return name.replace(/_([a-z0-9])/g, (_match, char: string) => char.toUpperCase());
}

/** camelCase → snake_case, used when mapping API payloads back to table rows. */
export function toSnakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`);
}

/**
 * Builds the `{ camelCase: value }` view of a row, so API handlers never hand-write
 * mappers. Unknown keys are dropped: the shape is driven by the column metadata.
 */
export function toApiShape(
  row: Record<string, unknown>,
  columns: readonly ColumnMeta[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const meta of columns) {
    if (Object.hasOwn(row, meta.name)) out[meta.alias] = row[meta.name];
  }
  return out;
}

/** Reverse of `toApiShape`: camelCase payload → snake_case row fields. */
export function toRowShape(
  payload: Record<string, unknown>,
  columns: readonly ColumnMeta[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const meta of columns) {
    if (Object.hasOwn(payload, meta.alias)) out[meta.name] = payload[meta.alias];
  }
  return out;
}
