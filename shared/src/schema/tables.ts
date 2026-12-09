/**
 * Workpeg table contract — one zod object per table of prompt.md section 7, with the
 * columns exactly as listed there, plus the machine-readable column metadata the Python
 * Peg generator consumes.
 *
 * Conventions (section 18):
 *  - snake_case column names, English, except `trajets` and its fields which are fixed by
 *    the decision log (`depart`, `arrivee`, `duree_minutes`, `type_vehicule`, `prix_usd`,
 *    `notes_touriste`, `actif`, `sur_devis`).
 *  - money columns (`*_usd`, `*_usd_per_person`, `*_usd_per_night`, `*_usd_foreign`, plus
 *    `prix_usd`) hold INTEGER US CENTS — see `../money.ts`. The unit is derived from the
 *    column name by `defineColumns`, so a new money column cannot silently forget it.
 *  - percentages are percent points (15 = 15 %).
 *  - dates are ISO `YYYY-MM-DD`, datetimes ISO 8601 UTC, `HH:MM` schedule times are
 *    Africa/Kigali local time.
 *  - every row also carries the common columns from `./common.ts`.
 *
 * Platform facts this shape relies on (verified on SDK 0.167.0, prompt.md §7): `number` takes
 * `options: {min, max, decimal_places}` and rejects out-of-range values, `datetime` is an ISO
 * 8601 string, `currency` is an ISO-4217 code and never an amount. The Peg creates tables with
 * literal column dicts inlined in the Admin page, so this registry is the TypeScript side of the
 * contract and the source `pnpm gen` reads for `seed.py`.
 *
 * Rows are strict: all business columns are present on a Workpeg row, and the optional
 * ones are `.nullable().default(null)` so a writer may omit them and still get a complete
 * row back. Nothing is `.optional()` in the output type — that keeps the replica and the
 * generator simple.
 */
import { z } from 'zod';
import {
  customerRefSchema,
  invoiceRefSchema,
  newBookingRef,
  newCustomerRef,
  newIncidentRef,
  newInvoiceRef,
  newMessageRef,
  newOrderRef,
  newPaymentRef,
  newQuoteRef,
  newRawRef,
  newStepRef,
  newTripRef,
  quoteRefSchema,
  runRefSchema,
  tripRefSchema,
} from '../ids';
import { centsSchema, nonNegativeCentsSchema, percentSchema } from '../money';
import {
  BUSINESS_COLUMN_START,
  type ColumnMeta,
  type ColumnOptions,
  type ColumnUnit,
  column,
  commonColumnsSchema,
  isoDateSchema,
  isoDateTimeSchema,
  timeOfDaySchema,
  toCamelCase,
  type WorkpegColumnType,
  withCommonColumns,
} from './common';

/* ------------------------------------------------------------------------- */
/* Types                                                                     */
/* ------------------------------------------------------------------------- */

/** Compact column declaration: the name is the key, everything else is a field. */
export interface ColumnSpec extends ColumnOptions {
  readonly type: WorkpegColumnType;
  /** Defaults to `true`: Workpeg columns are declared required unless stated otherwise. */
  readonly required?: boolean;
  readonly description: string;
}

/**
 * `{ name: spec }` map, in column order. `number` specs may carry `decimalPlaces`, `min` and
 * `max` (validated by the Workpeg platform), `datetime` specs may carry `dateKind`.
 */
export type ColumnSpecs = Record<string, ColumnSpec>;

/** Description of one table, shared by the registry, the generator and the tests. */
export interface TableDef<S extends z.ZodObject<z.ZodRawShape> = z.ZodObject<z.ZodRawShape>> {
  /** Workpeg table alias (also the key in `TABLES`). */
  readonly alias: string;
  /** Human label for the Peg (English, section "operator UI language = English"). */
  readonly label: string;
  /** Full column list: common columns first, then business columns. */
  readonly columns: readonly ColumnMeta[];
  /** zod schema of one stored row (Workpeg shape, snake_case, no `sync_state`). */
  readonly rowSchema: S;
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

const MONEY_SUFFIX = /_(usd|usd_per_person|usd_per_night|usd_foreign)$/;

/**
 * Derives the semantic unit from the column name so the money rule is mechanical:
 * anything ending in `_usd*` is cents, `*_pct` is percent, `*_minutes` is minutes,
 * `*_json` is stringified JSON, `*_ref` is one of our refs, `*_at`/`ts` is datetime.
 */
const NAME_SUFFIX_UNITS: readonly (readonly [string, ColumnUnit])[] = [
  ['_pct', 'percent'],
  ['_minutes', 'minutes'],
  ['_json', 'json'],
  ['_ref', 'ref'],
  ['_at', 'datetime'],
  ['_date', 'date'],
  ['_time', 'time'],
  ['_email', 'email'],
  ['_phone', 'phone'],
];

/** Exact-name units that are not suffix based. */
const NAME_UNITS: Readonly<Record<string, ColumnUnit>> = {
  ts: 'datetime',
  date: 'date',
  due_date: 'date',
  date_from: 'date',
  date_to: 'date',
  start_time: 'time',
  run_id: 'ref',
  lat: 'coordinate',
  lng: 'coordinate',
};

function unitFor(name: string, type: WorkpegColumnType): ColumnUnit {
  if (MONEY_SUFFIX.test(name)) return 'cents';
  const exact = NAME_UNITS[name];
  if (exact !== undefined) return exact;
  for (const [suffix, unit] of NAME_SUFFIX_UNITS) {
    if (name.endsWith(suffix)) return unit;
  }
  return type === 'number' ? 'count' : 'plain';
}

/** Turns one compact spec into the full column options. */
function columnOptionsFor(spec: ColumnSpec, unit: ColumnUnit): ColumnOptions {
  return {
    unit,
    ...(spec.enumValues ? { enumValues: spec.enumValues } : {}),
    ...(spec.references ? { references: spec.references } : {}),
    ...(spec.replicaOnly ? { replicaOnly: true } : {}),
    ...(spec.min === undefined ? {} : { min: spec.min }),
    ...(spec.max === undefined ? {} : { max: spec.max }),
    ...(spec.decimalPlaces === undefined ? {} : { decimalPlaces: spec.decimalPlaces }),
    ...(spec.dateKind === undefined ? {} : { dateKind: spec.dateKind }),
    ...(spec.type === 'number' && spec.decimalPlaces === undefined && unit === 'percent'
      ? { decimalPlaces: 1 }
      : {}),
    ...(spec.type === 'number' && spec.decimalPlaces === undefined && unit !== 'percent'
      ? { decimalPlaces: 0 }
      : {}),
  };
}

/** Builds the ordered `ColumnMeta[]` of one table from its compact spec map. */
export function defineColumns(specs: ColumnSpecs): readonly ColumnMeta[] {
  const business = Object.entries(specs).map(([name, spec], index) => {
    const unit = unitFor(name, spec.type);
    return column(
      name,
      toCamelCase(name),
      spec.type,
      BUSINESS_COLUMN_START + index,
      spec.required ?? true,
      spec.description,
      columnOptionsFor(spec, unit),
    );
  });
  return withCommonColumns(business);
}

function defineTable<S extends z.ZodObject<z.ZodRawShape>>(def: TableDef<S>): TableDef<S> {
  return def;
}

/* ------------------------------------------------------------------------- */
/* Value schemas                                                             */
/* ------------------------------------------------------------------------- */

/** Integer cents, non-negative: every price and amount we store. */
const money = nonNegativeCentsSchema;
/** Percent points, bounded to [0, 100]. */
const percent = percentSchema;
/** Non-negative integer count (pax, rooms, nights, qty…). */
const count = z.number().int().min(0);
/** Positive integer (version numbers, day numbers, sequence numbers). */
const positiveInt = z.number().int().min(1);
/** Optional text column: may be omitted by a writer, stored as `null`. */
const optionalText = z.string().nullable().default(null);
/** Optional reference column. */
const optionalRef = z.string().nullable().default(null);
/** Optional date column. */
const optionalDate = isoDateSchema.nullable().default(null);
/** Optional datetime column. */
const optionalDateTime = isoDateTimeSchema.nullable().default(null);
/** Optional money column. */
const optionalMoney = money.nullable().default(null);

/* ------------------------------------------------------------------------- */
/* Enums (exactly as listed in section 7, plus the ones noted in VERIFY.md)   */
/* ------------------------------------------------------------------------- */

export const LOCATION_KINDS = ['city', 'park', 'lake', 'border'] as const;
export const locationKindSchema = z.enum(LOCATION_KINDS);
export type LocationKind = z.infer<typeof locationKindSchema>;

export const VEHICLE_TYPES = ['4x4', 'minibus'] as const;
export const vehicleTypeSchema = z.enum(VEHICLE_TYPES);
export type VehicleType = z.infer<typeof vehicleTypeSchema>;

export const PARK_STATUSES = ['open', 'closed'] as const;
export const parkStatusSchema = z.enum(PARK_STATUSES);
export type ParkStatus = z.infer<typeof parkStatusSchema>;

export const ACCOMMODATION_TIERS = ['budget', 'mid', 'luxury'] as const;
export const accommodationTierSchema = z.enum(ACCOMMODATION_TIERS);
export type AccommodationTier = z.infer<typeof accommodationTierSchema>;

export const VEHICLE_STATUSES = ['available', 'maintenance', 'broken'] as const;
export const vehicleStatusSchema = z.enum(VEHICLE_STATUSES);
export type VehicleStatus = z.infer<typeof vehicleStatusSchema>;

/** Drivers and guides share the same lifecycle; section 7 leaves the values open. */
export const PERSON_STATUSES = ['available', 'on_trip', 'off_duty'] as const;
export const personStatusSchema = z.enum(PERSON_STATUSES);
export type PersonStatus = z.infer<typeof personStatusSchema>;

export const TRIP_STATUSES = [
  'draft',
  'quoted',
  'accepted',
  'confirmed',
  'in_progress',
  'completed',
  'cancelled',
] as const;
export const tripStatusSchema = z.enum(TRIP_STATUSES);
export type TripStatus = z.infer<typeof tripStatusSchema>;

export const CHANNELS = ['web', 'whatsapp', 'email', 'phone', 'telegram'] as const;
export const channelSchema = z.enum(CHANNELS);
export type Channel = z.infer<typeof channelSchema>;

export const STEP_KINDS = ['transfer', 'activity', 'night'] as const;
export const stepKindSchema = z.enum(STEP_KINDS);
export type StepKind = z.infer<typeof stepKindSchema>;

/** Section 7 leaves `trip_steps.status` open; these are the states the Planner/Booker use. */
export const STEP_STATUSES = ['planned', 'confirmed', 'done', 'cancelled'] as const;
export const stepStatusSchema = z.enum(STEP_STATUSES);
export type StepStatus = z.infer<typeof stepStatusSchema>;

export const QUOTE_STATUSES = ['draft', 'sent', 'accepted', 'superseded'] as const;
export const quoteStatusSchema = z.enum(QUOTE_STATUSES);
export type QuoteStatus = z.infer<typeof quoteStatusSchema>;

export const BOOKING_KINDS = ['room', 'permit', 'vehicle', 'driver', 'guide'] as const;
export const bookingKindSchema = z.enum(BOOKING_KINDS);
export type BookingKind = z.infer<typeof bookingKindSchema>;

export const BOOKING_STATUSES = ['held', 'confirmed', 'released'] as const;
export const bookingStatusSchema = z.enum(BOOKING_STATUSES);
export type BookingStatus = z.infer<typeof bookingStatusSchema>;

export const INVOICE_STATUSES = ['draft', 'issued', 'partially_paid', 'paid', 'overdue'] as const;
export const invoiceStatusSchema = z.enum(INVOICE_STATUSES);
export type InvoiceStatus = z.infer<typeof invoiceStatusSchema>;

export const PAYMENT_METHODS = ['momo', 'card', 'cash', 'bank'] as const;
export const paymentMethodSchema = z.enum(PAYMENT_METHODS);
export type PaymentMethod = z.infer<typeof paymentMethodSchema>;

export const PAYMENT_PROVIDERS = ['simulator', 'flutterwave', 'saspay', 'manual'] as const;
export const paymentProviderSchema = z.enum(PAYMENT_PROVIDERS);
export type PaymentProvider = z.infer<typeof paymentProviderSchema>;

export const PAYMENT_STATUSES = ['pending', 'succeeded', 'failed'] as const;
export const paymentStatusSchema = z.enum(PAYMENT_STATUSES);
export type PaymentStatus = z.infer<typeof paymentStatusSchema>;

export const INCIDENT_TYPES = ['flight_delay', 'vehicle_breakdown', 'park_closed'] as const;
export const incidentTypeSchema = z.enum(INCIDENT_TYPES);
export type IncidentType = z.infer<typeof incidentTypeSchema>;

export const INCIDENT_STATUSES = ['open', 'resolved', 'needs_operator'] as const;
export const incidentStatusSchema = z.enum(INCIDENT_STATUSES);
export type IncidentStatus = z.infer<typeof incidentStatusSchema>;

export const ORDER_OPS = ['update', 'delete'] as const;
export const orderOpSchema = z.enum(ORDER_OPS);
export type OrderOp = z.infer<typeof orderOpSchema>;

export const ORDER_RISKS = ['low', 'high'] as const;
export const orderRiskSchema = z.enum(ORDER_RISKS);
export type OrderRisk = z.infer<typeof orderRiskSchema>;

export const ORDER_STATUSES = ['pending', 'approved', 'applied', 'rejected', 'failed'] as const;
export const orderStatusSchema = z.enum(ORDER_STATUSES);
export type OrderStatus = z.infer<typeof orderStatusSchema>;

/** Section 7 leaves `agent_logs.status` open: `ok`, `error`, `timeout` (LLM timeout). */
export const AGENT_LOG_STATUSES = ['ok', 'error', 'timeout'] as const;
export const agentLogStatusSchema = z.enum(AGENT_LOG_STATUSES);
export type AgentLogStatus = z.infer<typeof agentLogStatusSchema>;

/** Inbox channels: the desk channels, the web form, and the public Telegram bot. */
export const INBOX_CHANNELS = ['whatsapp', 'email', 'web', 'phone', 'telegram'] as const;
export const inboxChannelSchema = z.enum(INBOX_CHANNELS);
export type InboxChannel = z.infer<typeof inboxChannelSchema>;

/* ------------------------------------------------------------------------- */
/* Tables                                                                    */
/* ------------------------------------------------------------------------- */

/** Places: cities, parks, lakes, borders. */
export const locationsTable = defineTable({
  alias: 'locations',
  label: 'Locations',
  columns: defineColumns({
    name: { type: 'text', description: 'Place name, e.g. Kigali, Musanze, Rubavu.' },
    region: { type: 'text', description: 'Province / region, e.g. Kigali City, Northern.' },
    kind: {
      type: 'text',
      description: 'Kind of place.',
      enumValues: LOCATION_KINDS,
    },
    lat: { type: 'number', description: 'Latitude in decimal degrees.', required: false },
    lng: { type: 'number', description: 'Longitude in decimal degrees.', required: false },
    description: { type: 'text', description: 'Short tourist description.', required: false },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    name: z.string().min(1),
    region: z.string().min(1),
    kind: locationKindSchema,
    lat: z.number().nullable().default(null),
    lng: z.number().nullable().default(null),
    description: optionalText,
  }),
});
export type LocationRow = z.infer<typeof locationsTable.rowSchema>;

/**
 * Level-1 fixed route prices, entered by the operator. Field names are French and fixed
 * by the decision log — do not rename them. `prix_usd` is the price PER VEHICLE, in cents.
 */
export const trajetsTable = defineTable({
  alias: 'trajets',
  label: 'Trajets (fixed route prices)',
  columns: defineColumns({
    depart: {
      type: 'text',
      description: 'Departure location ref or name.',
      references: 'locations',
    },
    arrivee: {
      type: 'text',
      description: 'Arrival location ref or name.',
      references: 'locations',
    },
    duree_minutes: { type: 'number', description: 'Nominal drive time in minutes.' },
    type_vehicule: {
      type: 'text',
      description: 'Vehicle category the price applies to.',
      enumValues: VEHICLE_TYPES,
    },
    prix_usd: {
      type: 'number',
      description: 'Fixed price PER VEHICLE in US cents (money rule).',
    },
    notes_touriste: {
      type: 'text',
      description:
        'Operator-written tourist notes shown with the route (fatigue, documents, visa).',
      required: false,
    },
    actif: { type: 'boolean', description: 'False when the operator no longer offers the route.' },
    sur_devis: {
      type: 'boolean',
      description: 'Level 3 only: price on request, never quoted automatically.',
    },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    depart: z.string().min(1),
    arrivee: z.string().min(1),
    duree_minutes: count,
    type_vehicule: vehicleTypeSchema,
    prix_usd: money,
    notes_touriste: optionalText,
    actif: z.boolean(),
    sur_devis: z.boolean(),
  }),
});
export type TrajetRow = z.infer<typeof trajetsTable.rowSchema>;

export const parksTable = defineTable({
  alias: 'parks',
  label: 'Parks',
  columns: defineColumns({
    name: { type: 'text', description: 'Park name, e.g. Volcanoes National Park.' },
    location_ref: {
      type: 'text',
      description: 'Location ref of the park.',
      references: 'locations',
    },
    entry_fee_usd: {
      type: 'number',
      description: 'Park entry fee per person in US cents.',
    },
    opening_hours: { type: 'text', description: 'Human-readable opening hours, e.g. 06:00-18:00.' },
    status: {
      type: 'text',
      description: 'Open, or closed (weather, maintenance…).',
      enumValues: PARK_STATUSES,
    },
    closure_reason: {
      type: 'text',
      description: 'Why the park is closed, shown to the operator and the tourist.',
      required: false,
    },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    name: z.string().min(1),
    location_ref: z.string().min(1),
    entry_fee_usd: money,
    opening_hours: z.string().min(1),
    status: parkStatusSchema,
    closure_reason: optionalText,
  }),
});
export type ParkRow = z.infer<typeof parksTable.rowSchema>;

export const permitTypesTable = defineTable({
  alias: 'permit_types',
  label: 'Permit types (RDB)',
  columns: defineColumns({
    name: { type: 'text', description: 'Permit name, e.g. Gorilla trekking permit.' },
    park_ref: { type: 'text', description: 'Park the permit belongs to.', references: 'parks' },
    price_usd_foreign: {
      type: 'number',
      description: 'Foreign non-resident price per permit in US cents.',
    },
    daily_quota: { type: 'number', description: 'Permits released per day by the partner.' },
    min_age: { type: 'number', description: 'Minimum age in years (0 when unrestricted).' },
    notes: { type: 'text', description: 'Operator notes (documents, rules).', required: false },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    name: z.string().min(1),
    park_ref: z.string().min(1),
    price_usd_foreign: money,
    daily_quota: count,
    min_age: count,
    notes: optionalText,
  }),
});
export type PermitTypeRow = z.infer<typeof permitTypesTable.rowSchema>;

export const permitInventoryTable = defineTable({
  alias: 'permit_inventory',
  label: 'Permit inventory',
  columns: defineColumns({
    permit_type_ref: {
      type: 'text',
      description: 'Permit type this inventory line belongs to.',
      references: 'permit_types',
    },
    date: { type: 'text', description: 'Day the quota applies to (YYYY-MM-DD).' },
    total: { type: 'number', description: 'Permits available that day.' },
    held: { type: 'number', description: 'Permits held (pending payment).' },
    sold: { type: 'number', description: 'Permits sold (confirmed).' },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    permit_type_ref: z.string().min(1),
    date: isoDateSchema,
    total: count,
    held: count,
    sold: count,
  }),
});
export type PermitInventoryRow = z.infer<typeof permitInventoryTable.rowSchema>;

export const activitiesTable = defineTable({
  alias: 'activities',
  label: 'Activities',
  columns: defineColumns({
    name: { type: 'text', description: 'Activity name, e.g. Gorilla trekking.' },
    park_ref: {
      type: 'text',
      description: 'Park the activity happens in. Null for non-park activities.',
      required: false,
      references: 'parks',
    },
    location_ref: {
      type: 'text',
      description: 'Location the activity happens in (used when park_ref is null).',
      required: false,
      references: 'locations',
    },
    start_time: { type: 'text', description: 'Usual start time, HH:MM (Africa/Kigali).' },
    duration_minutes: { type: 'number', description: 'Typical duration in minutes.' },
    price_usd_per_person: {
      type: 'number',
      description: 'Partner cost per participant in US cents.',
    },
    permit_type_ref: {
      type: 'text',
      description: 'Permit required to take part, when any.',
      required: false,
      references: 'permit_types',
    },
    requires_guide: { type: 'boolean', description: 'True when a guide day must be priced.' },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    name: z.string().min(1),
    park_ref: optionalRef,
    location_ref: optionalRef,
    start_time: timeOfDaySchema,
    duration_minutes: count,
    price_usd_per_person: money,
    permit_type_ref: optionalRef,
    requires_guide: z.boolean(),
  }),
});
export type ActivityRow = z.infer<typeof activitiesTable.rowSchema>;

export const accommodationsTable = defineTable({
  alias: 'accommodations',
  label: 'Accommodations',
  columns: defineColumns({
    name: { type: 'text', description: 'Hotel / lodge name (demo data uses fictional names).' },
    location_ref: {
      type: 'text',
      description: 'Location of the property.',
      references: 'locations',
    },
    tier: { type: 'text', description: 'Comfort tier.', enumValues: ACCOMMODATION_TIERS },
    price_per_night_usd: {
      type: 'number',
      description: 'Partner cost per room per night in US cents.',
    },
    rooms_total: { type: 'number', description: 'Rooms the partner can give us.' },
    commission_pct: { type: 'number', description: 'Our commission in percent points.' },
    contact_email: { type: 'text', description: 'Reservations email.', required: false },
    contact_phone: { type: 'text', description: 'Reservations phone.', required: false },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    name: z.string().min(1),
    location_ref: z.string().min(1),
    tier: accommodationTierSchema,
    price_per_night_usd: money,
    rooms_total: count,
    commission_pct: percent,
    contact_email: optionalText,
    contact_phone: optionalText,
  }),
});
export type AccommodationRow = z.infer<typeof accommodationsTable.rowSchema>;

export const vehiclesTable = defineTable({
  alias: 'vehicles',
  label: 'Vehicles',
  columns: defineColumns({
    plate: { type: 'text', description: 'Rwandan plate, e.g. RAD 123 A.' },
    model: { type: 'text', description: 'Model, e.g. Toyota Land Cruiser.' },
    type: { type: 'text', description: 'Fleet category.', enumValues: VEHICLE_TYPES },
    seats: { type: 'number', description: 'Passenger seats.' },
    status: {
      type: 'text',
      description: 'Availability state.',
      enumValues: VEHICLE_STATUSES,
    },
    notes: { type: 'text', description: 'Maintenance notes.', required: false },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    plate: z.string().min(1),
    model: z.string().min(1),
    type: vehicleTypeSchema,
    seats: positiveInt,
    status: vehicleStatusSchema,
    notes: optionalText,
  }),
});
export type VehicleRow = z.infer<typeof vehiclesTable.rowSchema>;

export const driversTable = defineTable({
  alias: 'drivers',
  label: 'Drivers',
  columns: defineColumns({
    name: { type: 'text', description: 'Driver name.' },
    phone: { type: 'text', description: 'Phone number with country code.' },
    languages: { type: 'text', description: 'Comma-separated languages spoken.' },
    status: { type: 'text', description: 'Availability state.', enumValues: PERSON_STATUSES },
    home_base: {
      type: 'text',
      description: 'Location ref or name the driver is based in.',
      required: false,
      references: 'locations',
    },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    name: z.string().min(1),
    phone: z.string().min(1),
    languages: z.string().min(1),
    status: personStatusSchema,
    home_base: optionalRef,
  }),
});
export type DriverRow = z.infer<typeof driversTable.rowSchema>;

export const guidesTable = defineTable({
  alias: 'guides',
  label: 'Guides',
  columns: defineColumns({
    name: { type: 'text', description: 'Guide name.' },
    phone: { type: 'text', description: 'Phone number with country code.' },
    languages: { type: 'text', description: 'Comma-separated languages spoken.' },
    specialties: { type: 'text', description: 'Comma-separated specialties.' },
    parks_certified: {
      type: 'text',
      description: 'Comma-separated park refs or names certified for.',
    },
    daily_rate_usd: { type: 'number', description: 'Guide day rate in US cents.' },
    status: { type: 'text', description: 'Availability state.', enumValues: PERSON_STATUSES },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    name: z.string().min(1),
    phone: z.string().min(1),
    languages: z.string().min(1),
    specialties: z.string().min(1),
    parks_certified: z.string(),
    daily_rate_usd: money,
    status: personStatusSchema,
  }),
});
export type GuideRow = z.infer<typeof guidesTable.rowSchema>;

export const customersTable = defineTable({
  alias: 'customers',
  label: 'Customers',
  columns: defineColumns({
    name: { type: 'text', description: 'Customer full name.' },
    email: { type: 'text', description: 'Email address.', required: false },
    phone: { type: 'text', description: 'Phone number.', required: false },
    country: { type: 'text', description: 'Country of residence.', required: false },
    preferences: { type: 'text', description: 'Free-text preferences.', required: false },
    notes: { type: 'text', description: 'Internal notes.', required: false },
    first_source: {
      type: 'text',
      description: 'Channel that brought the customer in.',
      enumValues: CHANNELS,
    },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    name: z.string().min(1),
    email: optionalText,
    phone: optionalText,
    country: optionalText,
    preferences: optionalText,
    notes: optionalText,
    first_source: channelSchema,
  }),
});
export type CustomerRow = z.infer<typeof customersTable.rowSchema>;

export const tripsTable = defineTable({
  alias: 'trips',
  label: 'Trips',
  columns: defineColumns({
    customer_ref: { type: 'text', description: 'Customer file.', references: 'customers' },
    title: { type: 'text', description: 'Short title, e.g. Gorillas + Lake Kivu.' },
    status: { type: 'text', description: 'Lifecycle status.', enumValues: TRIP_STATUSES },
    start_date: {
      type: 'text',
      description: 'First day of the trip (YYYY-MM-DD).',
      required: false,
    },
    end_date: {
      type: 'text',
      description: 'Last day of the trip, inclusive (YYYY-MM-DD).',
      required: false,
    },
    pax: { type: 'number', description: 'Travellers count.' },
    budget_usd: { type: 'number', description: 'Tourist budget in US cents.', required: false },
    channel: { type: 'text', description: 'Channel the request came from.', enumValues: CHANNELS },
    request_text: {
      type: 'text',
      description: 'Original tourist request, verbatim.',
      required: false,
    },
    itinerary_json: {
      type: 'text',
      description: 'Stringified Itinerary (see ../itinerary.ts).',
      required: false,
    },
    current_quote_ref: {
      type: 'text',
      description: 'Latest quote version.',
      required: false,
      references: 'quotes',
    },
    flight_number: { type: 'text', description: 'Arrival flight number.', required: false },
    arrival_at: {
      type: 'text',
      description: 'Scheduled arrival datetime, ISO 8601 UTC.',
      required: false,
    },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    customer_ref: customerRefSchema,
    title: z.string().min(1),
    status: tripStatusSchema,
    start_date: optionalDate,
    end_date: optionalDate,
    pax: positiveInt,
    budget_usd: optionalMoney,
    channel: channelSchema,
    request_text: optionalText,
    itinerary_json: optionalText,
    current_quote_ref: quoteRefSchema.nullable().default(null),
    flight_number: optionalText,
    arrival_at: optionalDateTime,
  }),
});
export type TripRow = z.infer<typeof tripsTable.rowSchema>;

export const tripStepsTable = defineTable({
  alias: 'trip_steps',
  label: 'Trip steps',
  columns: defineColumns({
    trip_ref: { type: 'text', description: 'Trip this step belongs to.', references: 'trips' },
    day: { type: 'number', description: 'Day number inside the trip, 1-based.' },
    seq: { type: 'number', description: 'Order inside the day, 1-based.' },
    kind: {
      type: 'text',
      description: 'Step kind: transfer, activity or night.',
      enumValues: STEP_KINDS,
    },
    start_at: {
      type: 'text',
      description: 'Start datetime, ISO 8601 UTC.',
      required: false,
    },
    end_at: { type: 'text', description: 'End datetime, ISO 8601 UTC.', required: false },
    trajet_ref: {
      type: 'text',
      description: 'trajets row used by a transfer step.',
      required: false,
      references: 'trajets',
    },
    activity_ref: {
      type: 'text',
      description: 'activities row used by an activity step.',
      required: false,
      references: 'activities',
    },
    accommodation_ref: {
      type: 'text',
      description: 'accommodations row used by a night step.',
      required: false,
      references: 'accommodations',
    },
    vehicle_ref: {
      type: 'text',
      description: 'Assigned vehicle.',
      required: false,
      references: 'vehicles',
    },
    driver_ref: {
      type: 'text',
      description: 'Assigned driver.',
      required: false,
      references: 'drivers',
    },
    guide_ref: {
      type: 'text',
      description: 'Assigned guide.',
      required: false,
      references: 'guides',
    },
    rooms: {
      type: 'number',
      description:
        'Night steps only: rooms the pricing formula multiplies by price_per_night_usd (not derivable from trips.pax). Null on transfers and activities.',
      required: false,
    },
    status: { type: 'text', description: 'Step status.', enumValues: STEP_STATUSES },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    trip_ref: tripRefSchema,
    day: positiveInt,
    seq: positiveInt,
    kind: stepKindSchema,
    start_at: optionalDateTime,
    end_at: optionalDateTime,
    trajet_ref: optionalRef,
    activity_ref: optionalRef,
    accommodation_ref: optionalRef,
    vehicle_ref: optionalRef,
    driver_ref: optionalRef,
    guide_ref: optionalRef,
    rooms: z.number().int().min(1).nullable().default(null),
    status: stepStatusSchema,
  }),
});
export type TripStepRow = z.infer<typeof tripStepsTable.rowSchema>;

export const quotesTable = defineTable({
  alias: 'quotes',
  label: 'Quotes',
  columns: defineColumns({
    trip_ref: { type: 'text', description: 'Trip this quote belongs to.', references: 'trips' },
    version: { type: 'number', description: 'Version number, 1-based, increasing.' },
    lines_json: { type: 'text', description: 'Stringified QuoteLine[] (see ../pricing.ts).' },
    subtotal_usd: { type: 'number', description: 'Partner costs in US cents.' },
    margin_usd: { type: 'number', description: 'Margin in US cents.' },
    tax_usd: { type: 'number', description: 'Tax (VAT) in US cents.' },
    total_usd: { type: 'number', description: 'Total in US cents.' },
    deposit_usd: { type: 'number', description: 'Deposit due in US cents.' },
    tourist_notes_json: {
      type: 'text',
      description: 'Stringified tourist notes attached to lines (route notes…).',
      required: false,
    },
    explanation: {
      type: 'text',
      description: 'Plain-language explanation written by the Finance agent.',
      required: false,
    },
    status: { type: 'text', description: 'Quote status.', enumValues: QUOTE_STATUSES },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    trip_ref: tripRefSchema,
    version: positiveInt,
    lines_json: z.string().min(2),
    subtotal_usd: money,
    margin_usd: money,
    tax_usd: money,
    total_usd: money,
    deposit_usd: money,
    tourist_notes_json: optionalText,
    explanation: optionalText,
    status: quoteStatusSchema,
  }),
});
export type QuoteRow = z.infer<typeof quotesTable.rowSchema>;

export const bookingsTable = defineTable({
  alias: 'bookings',
  label: 'Bookings',
  columns: defineColumns({
    trip_ref: { type: 'text', description: 'Trip this hold belongs to.', references: 'trips' },
    kind: { type: 'text', description: 'What is held.', enumValues: BOOKING_KINDS },
    resource_ref: {
      type: 'text',
      description: 'Ref of the held row (accommodation, permit type, vehicle, driver, guide).',
    },
    date_from: { type: 'text', description: 'First day (YYYY-MM-DD).' },
    date_to: { type: 'text', description: 'Last day, inclusive (YYYY-MM-DD).' },
    qty: { type: 'number', description: 'Rooms, permits or resources held.' },
    status: { type: 'text', description: 'Hold lifecycle.', enumValues: BOOKING_STATUSES },
    partner_cost_usd: { type: 'number', description: 'What the partner charges us, in US cents.' },
    commission_usd: { type: 'number', description: 'Our commission, in US cents.' },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    trip_ref: tripRefSchema,
    kind: bookingKindSchema,
    resource_ref: z.string().min(1),
    date_from: isoDateSchema,
    date_to: isoDateSchema,
    qty: positiveInt,
    status: bookingStatusSchema,
    partner_cost_usd: money,
    commission_usd: money,
  }),
});
export type BookingRow = z.infer<typeof bookingsTable.rowSchema>;

export const invoicesTable = defineTable({
  alias: 'invoices',
  label: 'Invoices',
  columns: defineColumns({
    trip_ref: { type: 'text', description: 'Trip being invoiced.', references: 'trips' },
    quote_ref: {
      type: 'text',
      description: 'Quote the invoice is based on.',
      references: 'quotes',
    },
    number: { type: 'text', description: 'Human-readable invoice number, e.g. INV-2026-0007.' },
    amount_usd: { type: 'number', description: 'Amount due in US cents.' },
    due_date: { type: 'text', description: 'Due date (YYYY-MM-DD).' },
    status: { type: 'text', description: 'Invoice status.', enumValues: INVOICE_STATUSES },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    trip_ref: tripRefSchema,
    quote_ref: quoteRefSchema,
    number: z.string().min(1),
    amount_usd: money,
    due_date: isoDateSchema,
    status: invoiceStatusSchema,
  }),
});
export type InvoiceRow = z.infer<typeof invoicesTable.rowSchema>;

export const paymentsTable = defineTable({
  alias: 'payments',
  label: 'Payments',
  columns: defineColumns({
    trip_ref: { type: 'text', description: 'Trip the payment belongs to.', references: 'trips' },
    invoice_ref: {
      type: 'text',
      description: 'Invoice being paid.',
      references: 'invoices',
    },
    amount_usd: { type: 'number', description: 'Amount paid in US cents.' },
    method: { type: 'text', description: 'Payment method used.', enumValues: PAYMENT_METHODS },
    provider: { type: 'text', description: 'Payment provider.', enumValues: PAYMENT_PROVIDERS },
    provider_tx_ref: {
      type: 'text',
      description: 'Provider transaction reference.',
      required: false,
    },
    status: { type: 'text', description: 'Payment status.', enumValues: PAYMENT_STATUSES },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    trip_ref: tripRefSchema,
    invoice_ref: invoiceRefSchema,
    amount_usd: money,
    method: paymentMethodSchema,
    provider: paymentProviderSchema,
    provider_tx_ref: optionalText,
    status: paymentStatusSchema,
  }),
});
export type PaymentRow = z.infer<typeof paymentsTable.rowSchema>;

export const channelMessagesTable = defineTable({
  alias: 'channel_messages',
  label: 'Channel messages',
  columns: defineColumns({
    channel: {
      type: 'text',
      description: 'Channel the message came in on.',
      enumValues: INBOX_CHANNELS,
    },
    sender: { type: 'text', description: 'Sender name, phone or email.' },
    body: { type: 'text', description: 'Message body, verbatim.' },
    received_at: { type: 'text', description: 'When the message arrived, ISO 8601 UTC.' },
    trip_ref: {
      type: 'text',
      description: 'Trip created from the message, once linked.',
      required: false,
      references: 'trips',
    },
    processed: { type: 'boolean', description: 'True once the orchestrator handled it.' },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    channel: inboxChannelSchema,
    sender: z.string().min(1),
    body: z.string().min(1),
    received_at: isoDateTimeSchema,
    trip_ref: tripRefSchema.nullable().default(null),
    processed: z.boolean(),
  }),
});
export type ChannelMessageRow = z.infer<typeof channelMessagesTable.rowSchema>;

export const incidentsTable = defineTable({
  alias: 'incidents',
  label: 'Incidents',
  columns: defineColumns({
    trip_ref: { type: 'text', description: 'Trip affected by the incident.', references: 'trips' },
    type: { type: 'text', description: 'Incident type.', enumValues: INCIDENT_TYPES },
    payload_json: { type: 'text', description: 'Stringified incident payload (hours, refs…).' },
    status: { type: 'text', description: 'Incident status.', enumValues: INCIDENT_STATUSES },
    resolution_summary: {
      type: 'text',
      description: 'What the Trip Monitor did, in plain language.',
      required: false,
    },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    trip_ref: tripRefSchema,
    type: incidentTypeSchema,
    payload_json: z.string().min(2),
    status: incidentStatusSchema,
    resolution_summary: optionalText,
  }),
});
export type IncidentRow = z.infer<typeof incidentsTable.rowSchema>;

/**
 * "Ordres": the only way agents may change existing rows. The open operator page reads
 * pending orders and applies them (section 4). `patch_json` is a stringified JSON object
 * validated against the target table's schema by `parsePatch` in `../orders.ts`.
 */
export const agentOrdersTable = defineTable({
  alias: 'agent_orders',
  label: 'Agent orders',
  columns: defineColumns({
    run_id: { type: 'text', description: 'Agent run that requested the change.' },
    agent: { type: 'text', description: 'Agent name, e.g. trip_monitor.' },
    op: { type: 'text', description: 'Operation requested.', enumValues: ORDER_OPS },
    table_alias: { type: 'text', description: 'Target Workpeg table alias.' },
    target_ref: { type: 'text', description: 'ref of the target row.' },
    patch_json: {
      type: 'text',
      description: 'Stringified JSON object of columns to update (or the row to delete).',
    },
    reason: { type: 'text', description: 'Why the agent requests the change.', required: false },
    risk: {
      type: 'text',
      description: 'high always waits for the operator; low may be auto-applied.',
      enumValues: ORDER_RISKS,
    },
    status: { type: 'text', description: 'Order lifecycle.', enumValues: ORDER_STATUSES },
    error: { type: 'text', description: 'Failure detail when status is failed.', required: false },
    applied_at: {
      type: 'text',
      description: 'When the operator page applied the order, ISO 8601 UTC.',
      required: false,
    },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    run_id: runRefSchema,
    agent: z.string().min(1),
    op: orderOpSchema,
    table_alias: z.string().min(1),
    target_ref: z.string().min(1),
    patch_json: z.string().min(2),
    reason: optionalText,
    risk: orderRiskSchema,
    status: orderStatusSchema,
    error: optionalText,
    applied_at: optionalDateTime,
  }),
});
export type AgentOrderRow = z.infer<typeof agentOrdersTable.rowSchema>;

export const agentLogsTable = defineTable({
  alias: 'agent_logs',
  label: 'Agent logs',
  columns: defineColumns({
    run_id: { type: 'text', description: 'Agent run the call belongs to.' },
    agent: { type: 'text', description: 'Agent name.' },
    tool: { type: 'text', description: 'Tool (or LLM step) name.' },
    input_json: { type: 'text', description: 'Stringified tool input.', required: false },
    output_json: { type: 'text', description: 'Stringified tool output.', required: false },
    status: { type: 'text', description: 'Call outcome.', enumValues: AGENT_LOG_STATUSES },
    duration_ms: { type: 'number', description: 'Call duration in milliseconds.' },
    ts: { type: 'text', description: 'When the call happened, ISO 8601 UTC.' },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    run_id: runRefSchema,
    agent: z.string().min(1),
    tool: z.string().min(1),
    input_json: optionalText,
    output_json: optionalText,
    status: agentLogStatusSchema,
    duration_ms: count,
    ts: isoDateTimeSchema,
  }),
});
export type AgentLogRow = z.infer<typeof agentLogsTable.rowSchema>;

/**
 * Operator settings only. Service endpoints and credentials are runtime secrets and must
 * never be stored in this staff-readable table. Values are strings; known keys are listed
 * in `SETTING_KEYS` and decoded by `../settings.ts`.
 */
export const settingsTable = defineTable({
  alias: 'settings',
  label: 'Settings',
  columns: defineColumns({
    key: { type: 'text', description: 'Setting key, snake_case.' },
    value: { type: 'text', description: 'Setting value, encoded as a string.' },
  }),
  rowSchema: z.strictObject({
    ...commonColumnsSchema.shape,
    key: z.string().min(1),
    value: z.string(),
  }),
});
export type SettingsRow = z.infer<typeof settingsTable.rowSchema>;

/* ------------------------------------------------------------------------- */
/* Registry                                                                  */
/* ------------------------------------------------------------------------- */

/** Every table alias. Used for typing, orders and generator loops. */
export const TABLE_ALIASES = [
  'locations',
  'trajets',
  'parks',
  'permit_types',
  'permit_inventory',
  'activities',
  'accommodations',
  'vehicles',
  'drivers',
  'guides',
  'customers',
  'trips',
  'trip_steps',
  'quotes',
  'bookings',
  'invoices',
  'payments',
  'channel_messages',
  'incidents',
  'agent_orders',
  'agent_logs',
  'settings',
] as const;
export type TableAlias = (typeof TABLE_ALIASES)[number];

/** Registry: table alias → { label, columns, rowSchema }. The generator's entry point. */
export const TABLES: Record<TableAlias, TableDef> = {
  locations: locationsTable,
  trajets: trajetsTable,
  parks: parksTable,
  permit_types: permitTypesTable,
  permit_inventory: permitInventoryTable,
  activities: activitiesTable,
  accommodations: accommodationsTable,
  vehicles: vehiclesTable,
  drivers: driversTable,
  guides: guidesTable,
  customers: customersTable,
  trips: tripsTable,
  trip_steps: tripStepsTable,
  quotes: quotesTable,
  bookings: bookingsTable,
  invoices: invoicesTable,
  payments: paymentsTable,
  channel_messages: channelMessagesTable,
  incidents: incidentsTable,
  agent_orders: agentOrdersTable,
  agent_logs: agentLogsTable,
  settings: settingsTable,
};

/** Table alias validator (used by orders, sync API and simulators). */
export const tableAliasSchema = z.enum(TABLE_ALIASES);

export function isTableAlias(value: unknown): value is TableAlias {
  return tableAliasSchema.safeParse(value).success;
}

/**
 * Ref generator per table, so writers never hand-pick a prefix. Tables whose rows are
 * looked up by something else (`settings` by key, `trajets` by route, resources by plate
 * or name) still need a `ref`, so they get one too. The eleven prefixes of `REF_PREFIXES`
 * are reserved for the entities prompt.md names; the reference tables use their own.
 */
export const TABLE_REF_GENERATORS: Record<TableAlias, () => string> = {
  locations: () => newRawRef('loc'),
  trajets: () => newRawRef('tjt'),
  parks: () => newRawRef('prk'),
  permit_types: () => newRawRef('pmt'),
  permit_inventory: () => newRawRef('pin'),
  activities: () => newRawRef('act'),
  accommodations: () => newRawRef('acc'),
  vehicles: () => newRawRef('veh'),
  drivers: () => newRawRef('drv'),
  guides: () => newRawRef('gde'),
  customers: () => newCustomerRef(),
  trips: () => newTripRef(),
  trip_steps: () => newStepRef(),
  quotes: () => newQuoteRef(),
  bookings: () => newBookingRef(),
  invoices: () => newInvoiceRef(),
  payments: () => newPaymentRef(),
  channel_messages: () => newMessageRef(),
  incidents: () => newIncidentRef(),
  agent_orders: () => newOrderRef(),
  agent_logs: () => newRawRef('log'),
  settings: () => newRawRef('set'),
};

/** Generates a ref for a row of `alias`. */
export function newRefForTable(alias: TableAlias): string {
  return TABLE_REF_GENERATORS[alias]();
}

/** Money-related column names of a table — handy for the Peg formatters and audits. */
export function moneyColumns(alias: TableAlias): readonly ColumnMeta[] {
  return TABLES[alias].columns.filter((meta) => meta.unit === 'cents');
}

/** Raw `centsSchema` re-export, so API modules do not import money directly twice. */
export const centsColumnSchema = centsSchema;
