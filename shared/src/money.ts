/**
 * MONEY RULE — decided by the lead, binding for the whole codebase.
 *
 * Every column whose name ends with `_usd`, `_usd_per_person`, `_usd_per_night` or
 * `_usd_foreign` stores an INTEGER NUMBER OF US CENTS. `prix_usd` in `trajets` follows
 * the same rule (it is the per-vehicle fixed route price). No column ever stores a
 * decimal dollar amount, and no `float` is ever used for money.
 *
 * Why:
 *  - one rule everywhere: there is no "dollars here, cents there" boundary to reason about;
 *  - no boundary conversions: nothing is converted when reading Workpeg, the replica,
 *    the API or the LLM tool payloads;
 *  - exact arithmetic: integer addition/multiplication is exact, so the quote totals the
 *    operator shows always reconcile, and `Math.round` is only used where the spec says so.
 *
 * Presentation (dollars, formatted with `$`) happens exactly once, at the UI edge, through
 * `centsToUsd` / `formatUsd`. Column names are unchanged: a `*_usd` column holds cents.
 *
 * Allowed percentages (`margin_pct`, `tax_pct`, `deposit_pct`, `commission_pct`) are stored
 * as percent points: `15` means 15 %, and `0.15` would be a bug caught by the schemas in
 * `schema/tables.ts` (they are validated to a sane range but not to a specific rate).
 *
 * Verified on SDK 0.167.0 (prompt.md §7): the Workpeg `currency` column type is **not money**
 * — it holds an ISO-4217 code such as `"USD"`, never an amount. Money columns are therefore
 * `number` columns with `options: {decimal_places: 0}`, so the platform itself rejects a
 * fractional amount, and our zod schema rejects it first.
 */
import { z } from 'zod';

/**
 * An integer number of US cents. Branded so a raw `number` cannot be passed where money
 * is expected: `9000` is a count, `9000 as Cents` is $90.00.
 */
export const centsSchema = z.number().int().brand<'Cents'>();
export type Cents = z.infer<typeof centsSchema>;

/** Money that cannot be negative (prices, totals, deposits). */
export const nonNegativeCentsSchema = centsSchema.refine((value) => value >= 0, {
  message: 'Amount must be greater than or equal to 0 cents',
});
export type NonNegativeCents = z.infer<typeof nonNegativeCentsSchema>;

/** A percentage expressed in percent points (15 = 15 %). Bounded to [0, 100]. */
export const percentSchema = z.number().min(0).max(100).brand<'Percent'>();
export type Percent = z.infer<typeof percentSchema>;

/** Marks an already-integer number of cents as `Cents`. Rejects non-integers. */
export function asCents(value: number): Cents {
  if (!Number.isInteger(value)) {
    throw new RangeError(`asCents expects an integer number of cents, received ${value}`);
  }
  return centsSchema.parse(value);
}

/**
 * USD (decimal) → cents. Rounds to the nearest cent; used only at the edges
 * (seed JSON written in dollars, operator input in the Peg).
 */
export function usdToCents(usd: number): Cents {
  if (!Number.isFinite(usd)) {
    throw new RangeError(`usdToCents expects a finite number, received ${usd}`);
  }
  // Multiply before rounding so 19.99 * 100 = 1998.9999999999998 still lands on 1999.
  return asCents(Math.round(usd * 100));
}

/** Cents → USD (decimal). Presentation only; never feed the result back into arithmetic. */
export function centsToUsd(cents: Cents): number {
  return cents / 100;
}

const usdFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** `9000` → `$90.00`. Always en-US / USD, two decimals. */
export function formatUsd(cents: Cents): string {
  return usdFormatter.format(cents / 100);
}

/**
 * `Math.round` on an exact product, expressed as a helper so every rounding site in
 * `pricing.ts` is explicit and testable. Both arguments must be finite; the result is an
 * integer number of cents.
 */
export function roundCents(value: number): Cents {
  if (!Number.isFinite(value)) {
    throw new RangeError(`roundCents expects a finite number, received ${value}`);
  }
  return asCents(Math.round(value));
}

/** Sums integer cents. The only addition allowed on money. */
export function sumCents(values: readonly Cents[]): Cents {
  let total = 0;
  for (const value of values) total += value;
  return asCents(total);
}

/** `base * percent / 100`, rounded half-up to the nearest cent. */
export function applyPercent(base: Cents, percent: Percent): Cents {
  return roundCents((base * percent) / 100);
}

/** Zero, spelled once so tests and seeds never hand-write `0 as Cents`. */
export const ZERO_CENTS: Cents = asCents(0);

/** `true` when the value is a safe integer number of cents (guard at runtime boundaries). */
export function isCents(value: unknown): value is Cents {
  return typeof value === 'number' && Number.isSafeInteger(value);
}
