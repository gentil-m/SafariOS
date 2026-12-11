/**
 * Quote construction — the Finance agent's deterministic core (prompt.md §9, R7, R8).
 *
 * **Money is computed here and nowhere else.** The LLM never produces a number: `compute_quote`
 * calls `shared/pricing`, which reads the operator's `trajets` prices and the partner costs as-is,
 * and the explanation is written from those lines (with an LLM, or — when the LLM fails — by
 * `explainQuoteDeterministically`, which only formats what the quote already says).
 *
 * The pricing lines come from `itineraryPricingLines` in shared, which means the quote of an
 * itinerary and the `budget_exceeded` rule of `validateItinerary` can never disagree.
 */
import {
  type AccommodationRow,
  type ActivityRow,
  type BudgetCheck,
  type Cents,
  type ComputeQuoteInput,
  computeQuote,
  formatUsd,
  type Itinerary,
  itineraryPricingLines,
  type PricingLineInput,
  type PricingLineKind,
  type PricingSettings,
  type PricingTrajet,
  type Quote,
  type QuoteEconomicOptions,
  type QuoteResult,
  type TrajetRow,
  totalForKind,
  DEFAULT_PREMIUM_SERVICE_FEE_CENTS,
  PREMIUM_SERVICE_MARGIN_PCT,
} from '@safarios/shared';

export interface QuoteContext {
  readonly trajets: readonly TrajetRow[];
  readonly activities: readonly ActivityRow[];
  readonly accommodations: readonly AccommodationRow[];
  readonly settings: PricingSettings;
}

/** Pricing lines of an itinerary, in day order. */
export function linesOfItinerary(itinerary: Itinerary, context: QuoteContext): PricingLineInput[] {
  const activities = new Map(context.activities.map((row) => [row.ref, row]));
  const accommodations = new Map(context.accommodations.map((row) => [row.ref, row]));
  return itineraryPricingLines(itinerary, activities, accommodations);
}

/**
 * Computes the quote of an itinerary. Returns the typed `route_not_offered` failure (never a
 * price) when any transfer has no active `trajets` row — that is R8, enforced by the contract.
 */
export function computeItineraryQuote(
  itinerary: Itinerary,
  context: QuoteContext,
  options: {
    readonly budgetCents?: Cents | undefined;
    readonly economic?: QuoteEconomicOptions | undefined;
  } = {},
): QuoteResult {
  const input: ComputeQuoteInput = {
    lines: linesOfItinerary(itinerary, context),
    settings: context.settings,
    ...(options.budgetCents === undefined ? {} : { budgetCents: options.budgetCents }),
    economic: {
      premiumServiceFeeCents: DEFAULT_PREMIUM_SERVICE_FEE_CENTS,
      serviceMarginPct: PREMIUM_SERVICE_MARGIN_PCT as NonNullable<
        QuoteEconomicOptions['serviceMarginPct']
      >,
      fullPayment: true,
      paymentTerms: 'The full approved total is due before travel preparation begins.',
      ...options.economic,
    },
  };
  return computeQuote(input, { trajets: context.trajets as readonly PricingTrajet[] });
}

/** Lines of one kind, for the explanation ("the gorilla permits are most of the total"). */
export function linesOfKind(quote: Quote, kind: PricingLineKind) {
  return quote.lines.filter((line) => line.kind === kind);
}

/** `$5,889.38` for cents; the single place agents format money for text. */
export function money(cents: Cents): string {
  return formatUsd(cents);
}

export interface BudgetVerdict {
  readonly withinBudget: boolean;
  readonly overByCents: Cents | null;
  readonly budgetCents: Cents | null;
}

/** Reads the budget check off a computed quote (or reports "no budget known"). */
export function budgetVerdict(quote: Quote): BudgetVerdict {
  const budget: BudgetCheck | null = quote.budget;
  if (budget === null) return { withinBudget: true, overByCents: null, budgetCents: null };
  return {
    withinBudget: budget.withinBudget,
    overByCents: budget.withinBudget ? null : budget.overByCents,
    budgetCents: budget.budgetCents,
  };
}

/**
 * Deterministic explanation of a quote, used when the LLM is unavailable (prompt.md §10.1).
 *
 * It states only what the quote contains: the biggest cost lines, the tourist notes, the total,
 * the deposit, and — when the budget is exceeded — the exact overrun. No adjective about value,
 * no comparison with a competitor, no number that is not in `quote`.
 */
export function explainQuoteDeterministically(
  quote: Quote,
  options: {
    readonly templateName?: string | null;
    readonly pax?: number;
  } = {},
): string {
  const parts: string[] = [];
  const pax = options.pax ?? null;
  const nights = quote.lines.filter((line) => line.kind === 'night').length;

  parts.push(
    options.templateName != null
      ? `Your ${options.templateName} itinerary${pax === null ? '' : ` for ${String(pax)} traveller(s)`} is priced from the operator's fixed rates.`
      : `Your itinerary${pax === null ? '' : ` for ${String(pax)} traveller(s)`} is priced from the operator's fixed rates.`,
  );

  // The two heaviest cost lines, so the tourist sees where the money goes.
  const ranked = [...quote.lines]
    .sort((a, b) => b.partnerCostCents - a.partnerCostCents)
    .slice(0, 2)
    .filter((line) => line.partnerCostCents > 0);
  for (const line of ranked) {
    parts.push(`${line.label}: ${money(line.partnerCostCents)} (${line.detail}).`);
  }
  if (nights > 0) {
    parts.push(
      `${String(nights)} hotel night(s) are included, along with every transfer in a private vehicle.`,
    );
  }

  const transfers = totalForKind(quote, 'transfer');
  if (transfers > 0) parts.push(`Transfers total ${money(transfers)}.`);

  parts.push(
    `The Premium total is ${money(quote.totalCents)} (supplier costs ${money(quote.subtotalCents)}, fixed SafariOS fee ${money(quote.breakdown.safariosServiceFeeCents)}, 10% SafariOS fee ${money(quote.marginCents)}, taxes ${money(quote.taxCents)}).`,
  );
  parts.push(`The full amount ${money(quote.totalCents)} is due before travel preparation begins.`);

  const verdict = budgetVerdict(quote);
  if (!verdict.withinBudget && verdict.overByCents !== null) {
    parts.push(
      `This is ${money(verdict.overByCents)} above the ${money(verdict.budgetCents ?? (0 as Cents))} budget you mentioned.`,
    );
  }

  if (quote.touristNotes.length > 0) {
    parts.push(`Please note: ${quote.touristNotes.join(' ')}`);
  }

  return parts.join(' ');
}

/**
 * A short note for the tourist when a route is missing from `trajets` (R8).
 *
 * This is the only correct answer to "Kigali → Goma": we do not have a price, so we say so and
 * hand over to the operator. `route_not_offered` never becomes an estimated price.
 */
export function routeNotOfferedMessage(route: {
  readonly from: string;
  readonly to: string;
  readonly why: 'missing' | 'inactive' | 'on_quote';
}): string {
  const leg = `${route.from} → ${route.to}`;
  if (route.why === 'on_quote') {
    return `The route ${leg} is priced on request only. I cannot quote it automatically — please contact the operator and they will send you a price.`;
  }
  return `The route ${leg} is not offered yet, so I cannot include it or price it. Please contact the operator to discuss it.`;
}
