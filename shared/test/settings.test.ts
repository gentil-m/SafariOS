import { describe, expect, it } from 'vitest';
import { TABLES } from '../src/schema/tables';
import {
  DEFAULT_COMMISSION_BENEFICIARY,
  DEFAULT_COMMISSION_MODE,
  DEFAULT_CREDIT_FUNDING_POLICY,
  DEFAULT_DEPOSIT_PCT,
  DEFAULT_EARLY_TREK_BEFORE,
  DEFAULT_MARGIN_PCT,
  DEFAULT_MAX_DRIVING_MINUTES_PER_DAY,
  DEFAULT_PREMIUM_SERVICE_FEE_CENTS,
  DEFAULT_TAX_PCT,
  encodeSettings,
  type RuntimeSettings,
  readEconomicSettings,
  readPlannerSettings,
  readPricingSettings,
  readRuntimeSettings,
  SETTING_KEYS,
} from '../src/settings';
import { settingsRow } from './fixtures';

describe('settings — decoding', () => {
  it('falls back to the documented defaults when the table is empty', () => {
    const settings = readRuntimeSettings([]);
    expect(settings.marginPct).toBe(DEFAULT_MARGIN_PCT);
    expect(settings.taxPct).toBe(DEFAULT_TAX_PCT);
    expect(settings.depositPct).toBe(DEFAULT_DEPOSIT_PCT);
    expect(settings.maxDrivingMinutesPerDay).toBe(DEFAULT_MAX_DRIVING_MINUTES_PER_DAY);
    expect(settings.earlyTrekBefore).toBe(DEFAULT_EARLY_TREK_BEFORE);
    // Auto-apply is OFF unless the operator turns it on (decision of 17 Nov 2026).
    expect(settings.autoApplyLowRiskOrders).toBe(false);
  });

  it('reads rows in the Workpeg table shape', () => {
    const rows = [
      { ...settingsRow(), key: 'margin_pct', value: '22' },
      { ...settingsRow(), key: 'tax_pct', value: '18' },
      { ...settingsRow(), key: 'deposit_pct', value: '40' },
    ];
    const pricing = readPricingSettings(rows);
    expect(pricing).toEqual({ marginPct: 22, taxPct: 18, depositPct: 40 });
  });

  it('accepts a plain string map too', () => {
    expect(readPricingSettings({ margin_pct: '10', tax_pct: '5', deposit_pct: '50' })).toEqual({
      marginPct: 10,
      taxPct: 5,
      depositPct: 50,
    });
  });

  it('falls back per key when a value is unreadable', () => {
    const pricing = readPricingSettings({ margin_pct: 'abc', tax_pct: '250', deposit_pct: '30' });
    expect(pricing.marginPct).toBe(DEFAULT_MARGIN_PCT);
    expect(pricing.taxPct).toBe(DEFAULT_TAX_PCT); // 250 % is out of [0, 100]
    expect(pricing.depositPct).toBe(30);
  });

  it('decodes booleans in the usual spellings', () => {
    for (const raw of ['true', 'TRUE', '1', 'yes', 'on']) {
      expect(
        readRuntimeSettings({ auto_apply_low_risk_orders: raw }).autoApplyLowRiskOrders,
        raw,
      ).toBe(true);
    }
    for (const raw of ['false', '0', 'no', 'off', 'maybe']) {
      expect(
        readRuntimeSettings({ auto_apply_low_risk_orders: raw }).autoApplyLowRiskOrders,
        raw,
      ).toBe(false);
    }
  });

  it('decodes the planner settings', () => {
    expect(
      readPlannerSettings({ max_driving_minutes_per_day: '480', early_trek_before: '06:30' }),
    ).toEqual({
      maxDrivingMinutesPerDay: 480,
      earlyTrekBefore: '06:30',
    });
  });

  it('ignores an invalid time of day', () => {
    expect(readPlannerSettings({ early_trek_before: '25:00' }).earlyTrekBefore).toBe(
      DEFAULT_EARLY_TREK_BEFORE,
    );
  });
});

describe('settings — encoding', () => {
  it('round-trips a full settings object', () => {
    const settings: RuntimeSettings = {
      marginPct: 20 as RuntimeSettings['marginPct'],
      taxPct: 18 as RuntimeSettings['taxPct'],
      depositPct: 25 as RuntimeSettings['depositPct'],
      autoApplyLowRiskOrders: false,
      maxDrivingMinutesPerDay: 300,
      earlyTrekBefore: '07:30',
    };
    const rows = encodeSettings(settings, {
      timestamp: '2026-12-11T05:00:00.000Z',
      source: 'operator',
    });
    expect(rows).toHaveLength(SETTING_KEYS.length);
    for (const row of rows) {
      expect(row.key).toBeTruthy();
      expect(typeof row.value).toBe('string');
      expect(row.created_at).toBe('2026-12-11T05:00:00.000Z');
      // Each row carries its own valid `set_<ULID>` ref, so the Peg can upsert by ref.
      expect(row.ref).toMatch(/^set_[0-9A-HJKMNP-TV-Z]{26}$/);
      expect(() => TABLES.settings.rowSchema.parse(row)).not.toThrow();
    }
    expect(new Set(rows.map((row) => row.ref)).size).toBe(rows.length);
    expect(readRuntimeSettings(rows)).toEqual(settings);
  });

  it('decodes configurable economic settings with hypothesis defaults and overrides', () => {
    const defaults = readEconomicSettings({});
    expect(defaults.premiumServiceFeeCents).toBe(DEFAULT_PREMIUM_SERVICE_FEE_CENTS);
    expect(defaults.premiumServiceFeeIsHypothesis).toBe(true);
    expect(defaults.commissionBeneficiary).toBe(DEFAULT_COMMISSION_BENEFICIARY);
    expect(defaults.commissionMode).toBe(DEFAULT_COMMISSION_MODE);
    expect(defaults.creditFundingPolicy).toBe(DEFAULT_CREDIT_FUNDING_POLICY);

    const custom = readEconomicSettings({
      premium_service_fee_cents: '7500',
      premium_service_fee_is_hypothesis: 'false',
      tax_on_service_fee_pct: '10',
      tax_on_suppliers_pct: '18',
      commission_beneficiary: 'operator',
      commission_mode: 'added_to_quote',
      max_report_reward_cents_per_trip: '1500',
      psp_fee_bearer: 'shared',
    });
    expect(custom.premiumServiceFeeCents).toBe(7500);
    expect(custom.premiumServiceFeeIsHypothesis).toBe(false);
    expect(custom.taxOnServiceFeePct).toBe(10);
    expect(custom.taxOnSuppliersPct).toBe(18);
    expect(custom.commissionBeneficiary).toBe('operator');
    expect(custom.commissionMode).toBe('added_to_quote');
    expect(custom.maxReportRewardCentsPerTrip).toBe(1500);
    expect(custom.pspFeeBearer).toBe('shared');
  });
});
