/**
 * Settings table contract: known keys, defaults and decoding.
 *
 * `settings` stores `key` / `value` strings (section 7). Values are encoded as strings so
 * the operator can edit them in the Peg; this module is the single place that knows how to
 * decode them, and it never throws on a bad value — it falls back to the default and the
 * caller can surface the problem.
 */
import { z } from 'zod';
import { newRawRef } from './ids';
import { type Cents, centsSchema, type Percent, percentSchema } from './money';
import { type TimeOfDay, timeOfDaySchema } from './schema/common';
import type { SettingsRow } from './schema/tables';

/* ------------------------------------------------------------------------- */
/* Keys and defaults                                                         */
/* ------------------------------------------------------------------------- */

export const SETTING_KEYS = [
  'margin_pct',
  'tax_pct',
  'deposit_pct',
  'auto_apply_low_risk_orders',
  'max_driving_minutes_per_day',
  'early_trek_before',
] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

/**
 * Economic rule keys configurable by the operator/server (never hardcoded on the client).
 * `premium_service_fee_cents` defaults to 5000 ($50.00) as an initial pilot test hypothesis.
 */
export const ECONOMIC_SETTING_KEYS = [
  'premium_service_fee_cents',
  'premium_service_fee_is_hypothesis',
  'tax_on_service_fee_pct',
  'tax_on_suppliers_pct',
  'commission_beneficiary',
  'commission_mode',
  'credit_funding_policy',
  'max_report_reward_cents_per_trip',
  'psp_fee_bearer',
] as const;
export type EconomicSettingKey = (typeof ECONOMIC_SETTING_KEYS)[number];

export const COMMISSION_BENEFICIARIES = ['safarios', 'operator', 'split'] as const;
export type CommissionBeneficiary = (typeof COMMISSION_BENEFICIARIES)[number];

export const COMMISSION_MODES = ['included_in_supplier_price', 'added_to_quote'] as const;
export type CommissionMode = (typeof COMMISSION_MODES)[number];

export const CREDIT_FUNDING_POLICIES = ['client_or_sponsor_only'] as const;
export type CreditFundingPolicy = (typeof CREDIT_FUNDING_POLICIES)[number];

export const PSP_FEE_BEARERS = ['safarios_from_service_fee', 'operator', 'shared'] as const;
export type PspFeeBearer = (typeof PSP_FEE_BEARERS)[number];

export const DEFAULT_MARGIN_PCT = 15;
export const DEFAULT_TAX_PCT = 18;
export const DEFAULT_DEPOSIT_PCT = 30;
export const DEFAULT_MAX_DRIVING_MINUTES_PER_DAY = 360; // 6 h
export const DEFAULT_EARLY_TREK_BEFORE: TimeOfDay = '08:00';

/** Initial test hypothesis ($50 USD), configurable server-side at any time. */
export const DEFAULT_PREMIUM_SERVICE_FEE_CENTS = 5_000 as Cents;
export const DEFAULT_PREMIUM_SERVICE_FEE_IS_HYPOTHESIS = true;
/** Premium's percentage fee replaces the legacy 15% operator margin. */
export const PREMIUM_SERVICE_MARGIN_PCT = 10;
export const DEFAULT_COMMISSION_BENEFICIARY: CommissionBeneficiary = 'safarios';
export const DEFAULT_COMMISSION_MODE: CommissionMode = 'included_in_supplier_price';
export const DEFAULT_CREDIT_FUNDING_POLICY: CreditFundingPolicy = 'client_or_sponsor_only';
export const DEFAULT_MAX_REPORT_REWARD_CENTS_PER_TRIP = 2_500 as Cents;
export const DEFAULT_PSP_FEE_BEARER: PspFeeBearer = 'safarios_from_service_fee';

/* ------------------------------------------------------------------------- */
/* Settings shapes                                                           */
/* ------------------------------------------------------------------------- */

/** The three money rates used by `pricing.ts`, in percent points. */
export interface PricingSettings {
  readonly marginPct: Percent;
  readonly taxPct: Percent;
  readonly depositPct: Percent;
}

/** Everything the backend needs to read from `settings`. */
export interface RuntimeSettings extends PricingSettings {
  readonly autoApplyLowRiskOrders: boolean;
  readonly maxDrivingMinutesPerDay: number;
  readonly earlyTrekBefore: TimeOfDay;
}

/** Rules used by `itinerary.ts`; keeps the validator independent from the whole settings. */
export interface PlannerSettings {
  readonly maxDrivingMinutesPerDay: number;
  readonly earlyTrekBefore: TimeOfDay;
}

export const pricingSettingsSchema = z.object({
  marginPct: percentSchema,
  taxPct: percentSchema,
  depositPct: percentSchema,
});

export const plannerSettingsSchema = z.object({
  maxDrivingMinutesPerDay: z.number().int().positive(),
  earlyTrekBefore: timeOfDaySchema,
});

/** The subset of `RuntimeSettings` that the agents' order handling needs. */
export interface OrderSettings {
  readonly autoApplyLowRiskOrders: boolean;
}

/** Configurable economic rules separating SafariOS fees, supplier costs, commissions, taxes, and credit policy. */
export interface EconomicSettings {
  readonly premiumServiceFeeCents: Cents;
  readonly premiumServiceFeeIsHypothesis: boolean;
  readonly taxOnServiceFeePct: Percent;
  readonly taxOnSuppliersPct: Percent;
  readonly commissionBeneficiary: CommissionBeneficiary;
  readonly commissionMode: CommissionMode;
  readonly creditFundingPolicy: CreditFundingPolicy;
  readonly maxReportRewardCentsPerTrip: Cents;
  readonly pspFeeBearer: PspFeeBearer;
}

export const economicSettingsSchema = z.object({
  premiumServiceFeeCents: centsSchema,
  premiumServiceFeeIsHypothesis: z.boolean(),
  taxOnServiceFeePct: percentSchema,
  taxOnSuppliersPct: percentSchema,
  commissionBeneficiary: z.enum(COMMISSION_BENEFICIARIES),
  commissionMode: z.enum(COMMISSION_MODES),
  creditFundingPolicy: z.enum(CREDIT_FUNDING_POLICIES),
  maxReportRewardCentsPerTrip: centsSchema,
  pspFeeBearer: z.enum(PSP_FEE_BEARERS),
});

/* ------------------------------------------------------------------------- */
/* Decoding                                                                  */
/* ------------------------------------------------------------------------- */

/** Rows (or a plain map) of encoded settings. */
export type SettingsSource = readonly Pick<SettingsRow, 'key' | 'value'>[] | Record<string, string>;

function toMap(source: SettingsSource): Map<string, string> {
  if (Array.isArray(source)) {
    const map = new Map<string, string>();
    for (const row of source as readonly Pick<SettingsRow, 'key' | 'value'>[]) {
      map.set(row.key, row.value);
    }
    return map;
  }
  return new Map(Object.entries(source as Record<string, string>));
}

function readPercent(map: Map<string, string>, key: SettingKey, fallback: number): Percent {
  const raw = map.get(key);
  if (raw === undefined) return percentSchema.parse(fallback);
  const parsed = Number(raw);
  const result = percentSchema.safeParse(parsed);
  return result.success ? result.data : percentSchema.parse(fallback);
}

function readBoolean(map: Map<string, string>, key: SettingKey, fallback: boolean): boolean {
  const raw = map.get(key)?.trim().toLowerCase();
  if (raw === undefined) return fallback;
  if (raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on') return true;
  if (raw === 'false' || raw === '0' || raw === 'no' || raw === 'off') return false;
  return fallback;
}

function readInt(map: Map<string, string>, key: SettingKey, fallback: number): number {
  const raw = map.get(key);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function readTime(map: Map<string, string>, key: SettingKey, fallback: TimeOfDay): TimeOfDay {
  const parsed = timeOfDaySchema.safeParse(map.get(key));
  return parsed.success ? parsed.data : fallback;
}

function readNonNegativeCents(map: Map<string, string>, key: string, fallback: Cents): Cents {
  const raw = map.get(key);
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? (parsed as Cents) : fallback;
}

function readEnumValue<const T extends readonly string[]>(
  map: Map<string, string>,
  key: string,
  allowed: T,
  fallback: T[number],
): T[number] {
  const raw = map.get(key)?.trim();
  if (raw !== undefined && (allowed as readonly string[]).includes(raw)) {
    return raw as T[number];
  }
  return fallback;
}

/** Decodes the pricing rates (the only settings `computeQuote` reads). */
export function readPricingSettings(source: SettingsSource): PricingSettings {
  const map = toMap(source);
  return {
    marginPct: readPercent(map, 'margin_pct', DEFAULT_MARGIN_PCT),
    taxPct: readPercent(map, 'tax_pct', DEFAULT_TAX_PCT),
    depositPct: readPercent(map, 'deposit_pct', DEFAULT_DEPOSIT_PCT),
  };
}

/** Decodes the configurable economic rules (SafariOS service fee, commission flow, tax split, credit source policy). */
export function readEconomicSettings(source: SettingsSource): EconomicSettings {
  const map = toMap(source);
  const baseTax = readPercent(map, 'tax_pct', DEFAULT_TAX_PCT);
  const serviceTaxRaw = map.get('tax_on_service_fee_pct');
  const supplierTaxRaw = map.get('tax_on_suppliers_pct');
  const parsePct = (raw: string | undefined, fallback: Percent): Percent => {
    if (raw === undefined) return fallback;
    const res = percentSchema.safeParse(Number(raw));
    return res.success ? res.data : fallback;
  };
  const flagRaw = map.get('premium_service_fee_is_hypothesis')?.trim().toLowerCase();
  const isHypothesis =
    flagRaw === undefined
      ? DEFAULT_PREMIUM_SERVICE_FEE_IS_HYPOTHESIS
      : flagRaw === 'true' || flagRaw === '1' || flagRaw === 'yes';

  return {
    premiumServiceFeeCents: readNonNegativeCents(
      map,
      'premium_service_fee_cents',
      DEFAULT_PREMIUM_SERVICE_FEE_CENTS,
    ),
    premiumServiceFeeIsHypothesis: isHypothesis,
    taxOnServiceFeePct: parsePct(serviceTaxRaw, baseTax),
    taxOnSuppliersPct: parsePct(supplierTaxRaw, baseTax),
    commissionBeneficiary: readEnumValue(
      map,
      'commission_beneficiary',
      COMMISSION_BENEFICIARIES,
      DEFAULT_COMMISSION_BENEFICIARY,
    ),
    commissionMode: readEnumValue(
      map,
      'commission_mode',
      COMMISSION_MODES,
      DEFAULT_COMMISSION_MODE,
    ),
    creditFundingPolicy: readEnumValue(
      map,
      'credit_funding_policy',
      CREDIT_FUNDING_POLICIES,
      DEFAULT_CREDIT_FUNDING_POLICY,
    ),
    maxReportRewardCentsPerTrip: readNonNegativeCents(
      map,
      'max_report_reward_cents_per_trip',
      DEFAULT_MAX_REPORT_REWARD_CENTS_PER_TRIP,
    ),
    pspFeeBearer: readEnumValue(map, 'psp_fee_bearer', PSP_FEE_BEARERS, DEFAULT_PSP_FEE_BEARER),
  };
}

/** Decodes the itinerary rules (driving budget, early-trek threshold). */
export function readPlannerSettings(source: SettingsSource): PlannerSettings {
  const map = toMap(source);
  return {
    maxDrivingMinutesPerDay: readInt(
      map,
      'max_driving_minutes_per_day',
      DEFAULT_MAX_DRIVING_MINUTES_PER_DAY,
    ),
    earlyTrekBefore: readTime(map, 'early_trek_before', DEFAULT_EARLY_TREK_BEFORE),
  };
}

/** Decodes every known setting, with defaults. */
export function readRuntimeSettings(source: SettingsSource): RuntimeSettings {
  const map = toMap(source);
  return {
    ...readPricingSettings(source),
    ...readPlannerSettings(source),
    autoApplyLowRiskOrders: readBoolean(map, 'auto_apply_low_risk_orders', false),
  };
}

/**
 * Encodes a settings object as `settings` rows, so the Peg or the seed can store it.
 * Each row gets its own valid `ref` (`set_<ULID>`), because `settingsTable.rowSchema`
 * validates it and the Peg upserts by ref.
 */
export function encodeSettings(
  settings: RuntimeSettings,
  meta: { timestamp: string; source: 'operator' | 'seed' | 'system' },
): SettingsRow[] {
  const encoded: Record<SettingKey, string> = {
    margin_pct: String(settings.marginPct),
    tax_pct: String(settings.taxPct),
    deposit_pct: String(settings.depositPct),
    auto_apply_low_risk_orders: String(settings.autoApplyLowRiskOrders),
    max_driving_minutes_per_day: String(settings.maxDrivingMinutesPerDay),
    early_trek_before: settings.earlyTrekBefore,
  };
  return SETTING_KEYS.map((key) => ({
    ref: newRawRef('set'),
    created_at: meta.timestamp,
    updated_at: meta.timestamp,
    source: meta.source,
    key,
    value: encoded[key],
  }));
}
