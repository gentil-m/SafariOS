import { describe, expect, it } from 'vitest';
import {
  applyPercent,
  asCents,
  centsToUsd,
  formatUsd,
  isCents,
  percentSchema,
  roundCents,
  sumCents,
  usdToCents,
  ZERO_CENTS,
} from '../src/money';

describe('money — cents conversion', () => {
  it('converts dollars to exact cents without float drift', () => {
    expect(usdToCents(0)).toBe(0);
    expect(usdToCents(19.99)).toBe(1_999);
    expect(usdToCents(1_500)).toBe(150_000);
    expect(usdToCents(0.1 + 0.2)).toBe(30); // 0.30000000000000004 → 30
  });

  it('rounds a fraction of a cent to the nearest cent', () => {
    expect(usdToCents(0.005)).toBe(1);
    expect(usdToCents(0.004)).toBe(0);
    expect(usdToCents(10.005)).toBe(1_001); // 1000.4999… → 1000? binary artifact check
  });

  it('rejects non-finite input', () => {
    expect(() => usdToCents(Number.NaN)).toThrow(RangeError);
    expect(() => usdToCents(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  it('converts cents back to dollars for display only', () => {
    expect(centsToUsd(asCents(1_999))).toBe(19.99);
    expect(centsToUsd(ZERO_CENTS)).toBe(0);
  });
});

describe('money — Cents brand', () => {
  it('accepts integers and rejects decimals', () => {
    expect(asCents(100)).toBe(100);
    expect(() => asCents(100.5)).toThrow(RangeError);
  });

  it('guards non-integers through isCents', () => {
    expect(isCents(100)).toBe(true);
    expect(isCents(100.5)).toBe(false);
    expect(isCents('100')).toBe(false);
    expect(isCents(null)).toBe(false);
  });
});

describe('money — formatting', () => {
  it('formats in en-US dollars with two decimals', () => {
    expect(formatUsd(asCents(0))).toBe('$0.00');
    expect(formatUsd(asCents(9_000))).toBe('$90.00');
    expect(formatUsd(asCents(400_000))).toBe('$4,000.00');
    expect(formatUsd(asCents(123_456))).toBe('$1,234.56');
  });
});

describe('money — rounding helpers', () => {
  it('rounds half up on exact .5', () => {
    expect(roundCents(252.5)).toBe(253);
    expect(roundCents(252.4)).toBe(252);
    expect(roundCents(252.6)).toBe(253);
  });

  it('rejects non-finite values', () => {
    expect(() => roundCents(Number.NaN)).toThrow(RangeError);
  });

  it('sums integer cents exactly', () => {
    expect(sumCents([asCents(1), asCents(2), asCents(3)])).toBe(6);
    expect(sumCents([])).toBe(0);
  });

  it('applies a percent and rounds the result', () => {
    expect(applyPercent(asCents(18_000), percentSchema.parse(15))).toBe(2_700);
    expect(applyPercent(asCents(1_234), percentSchema.parse(25))).toBe(309);
    expect(applyPercent(asCents(1_010), percentSchema.parse(25))).toBe(253);
    expect(applyPercent(asCents(0), percentSchema.parse(50))).toBe(0);
  });

  it('bounds percentages to [0, 100]', () => {
    expect(percentSchema.safeParse(0).success).toBe(true);
    expect(percentSchema.safeParse(100).success).toBe(true);
    expect(percentSchema.safeParse(-1).success).toBe(false);
    expect(percentSchema.safeParse(101).success).toBe(false);
  });
});
