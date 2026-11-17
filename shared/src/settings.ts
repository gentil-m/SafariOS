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
import { type Percent, percentSchema } from './money';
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
  'backend_url',
  'sync_token',
] as const;
export type SettingKey = (typeof SETTING_KEYS)[number];

/**
 * Defaults used when a key is missing or unreadable. They are demo values: the pricing
 * rates are overridden by whatever the operator sets in the Peg.
 *
 * // VERIFY(workpeg): the Rwanda VAT rate applied to tourism services is 18 % at the time
 * of writing; the operator must confirm the rate before the demo (it stays a setting, so
 * correcting it needs no code change). See VERIFY.md V7.
 */
export const DEFAULT_MARGIN_PCT = 15;
export const DEFAULT_TAX_PCT = 18;
export const DEFAULT_DEPOSIT_PCT = 30;
export const DEFAULT_MAX_DRIVING_MINUTES_PER_DAY = 360; // 6 h
export const DEFAULT_EARLY_TREK_BEFORE: TimeOfDay = '08:00';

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
  readonly backendUrl: string | null;
  readonly syncToken: string | null;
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

function readString(map: Map<string, string>, key: SettingKey): string | null {
  const raw = map.get(key)?.trim();
  return raw === undefined || raw === '' ? null : raw;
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
    backendUrl: readString(map, 'backend_url'),
    syncToken: readString(map, 'sync_token'),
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
    backend_url: settings.backendUrl ?? '',
    sync_token: settings.syncToken ?? '',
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
