/**
 * Quote computation — PURE: no I/O, no clock, no randomness, integer cents only.
 *
 * Rules (prompt.md section 9, R7, R8):
 *  - transfer     → `trajets.prix_usd` **as-is**, per vehicle (level 1 fixed prices);
 *  - night        → nights × rooms × `price_per_night_usd`;
 *  - activity     → price per person × pax;
 *  - permit       → permit price × pax;
 *  - guide        → days × `daily_rate_usd`;
 *  - park entry   → `entry_fee_usd` × pax;
 *  - margin  = round(partnerCosts × margin_pct);
 *  - tax     = round((partnerCosts + margin) × tax_pct);
 *  - total   = partnerCosts + margin + tax;
 *  - deposit = round(total × deposit_pct).
 *
 * A transfer whose route has no **active** `trajets` row is never priced: the whole
 * computation returns `{ ok: false, reason: 'route_not_offered', route }`, so the Planner can
 * answer "this route is not offered yet, please contact the operator" (R8). A `sur_devis`
 * route (level 3) is treated the same way, with a distinct `why` for the UI.
 *
 * The `notes_touriste` of every used route is attached to its line, and the unique notes are
 * collected on the quote for display next to the price.
 */

import { applyPercent, asCents, type Cents, type Percent, sumCents, ZERO_CENTS } from './money';
import type { TrajetRow } from './schema/tables';
import type { CommissionBeneficiary, CommissionMode, PricingSettings } from './settings';

/* ------------------------------------------------------------------------- */
/* Inputs                                                                    */
/* ------------------------------------------------------------------------- */

/** The `trajets` fields pricing needs. Pass rows straight from the replica. */
export type PricingTrajet = Pick<
  TrajetRow,
  | 'depart'
  | 'arrivee'
  | 'duree_minutes'
  | 'type_vehicule'
  | 'prix_usd'
  | 'notes_touriste'
  | 'actif'
  | 'sur_devis'
>;

/** A transfer the itinerary wants, resolved against the route catalogue. */
export interface TransferLineInput {
  readonly kind: 'transfer';
  /** Human label, e.g. "Kigali → Musanze". */
  readonly label: string;
  /** Departure location ref or name, matched against `trajets.depart`. */
  readonly from: string;
  /** Arrival location ref or name, matched against `trajets.arrivee`. */
  readonly to: string;
  /** Vehicle category, matched against `trajets.type_vehicule`. */
  readonly vehicleType: '4x4' | 'minibus';
  /** Number of vehicles needed (default 1). Each is charged the full route price. */
  readonly vehicles?: number;
  /** Trip day, for display only. */
  readonly day?: number;
}

export interface NightLineInput {
  readonly kind: 'night';
  readonly label: string;
  readonly accommodationRef: string;
  readonly nights: number;
  readonly rooms: number;
  /** Partner cost per room per night, in cents. */
  readonly pricePerNightCents: Cents;
  readonly day?: number;
}

export interface ActivityLineInput {
  readonly kind: 'activity';
  readonly label: string;
  readonly activityRef: string;
  readonly pax: number;
  /** Partner cost per participant, in cents. */
  readonly pricePerPersonCents: Cents;
  readonly day?: number;
}

export interface PermitLineInput {
  readonly kind: 'permit';
  readonly label: string;
  readonly permitTypeRef: string;
  readonly pax: number;
  /** Price per permit, in cents (foreign non-resident price in our MVP). */
  readonly pricePerPermitCents: Cents;
  readonly day?: number;
}

export interface GuideLineInput {
  readonly kind: 'guide';
  readonly label: string;
  readonly guideRef: string;
  readonly days: number;
  /** Guide day rate, in cents. */
  readonly dailyRateCents: Cents;
  readonly day?: number;
}

export interface ParkEntryLineInput {
  readonly kind: 'park_entry';
  readonly label: string;
  readonly parkRef: string;
  readonly pax: number;
  /** Park entry fee per person, in cents. */
  readonly entryFeeCents: Cents;
  readonly day?: number;
}

/** Any priced line. Discriminated by `kind`, so every field is typed. */
export type PricingLineInput = (
  | TransferLineInput
  | NightLineInput
  | ActivityLineInput
  | PermitLineInput
  | GuideLineInput
  | ParkEntryLineInput
) & {
  /** Optional supplier commission rate for this line, in percent points. */
  readonly commissionPct?: Percent;
  /** Optional supplier display name (for quote transparency). */
  readonly supplierName?: string;
};

export type PricingLineKind = PricingLineInput['kind'];

/** Optional economic options separating SafariOS service fees, commissions, taxes, and terms. */
export interface QuoteEconomicOptions {
  readonly premiumServiceFeeCents?: Cents;
  /** Premium fee over supplier costs; replaces the standard operator margin when set. */
  readonly serviceMarginPct?: Percent;
  /** Premium is paid in full before travel preparation is unlocked. */
  readonly fullPayment?: boolean;
  readonly commissionBeneficiary?: CommissionBeneficiary;
  readonly commissionMode?: CommissionMode;
  readonly taxOnSuppliersPct?: Percent;
  readonly taxOnServiceFeePct?: Percent;
  readonly cancellationTerms?: string;
  readonly paymentTerms?: string;
  readonly confirmationTerms?: string;
}

/** Context: the route catalogue pricing resolves transfers against. */
export interface PricingContext {
  /** All `trajets` rows known to the caller (inactive ones included: we report them). */
  readonly trajets: readonly PricingTrajet[];
}

export interface ComputeQuoteInput {
  readonly lines: readonly PricingLineInput[];
  readonly settings: PricingSettings;
  /** Tourist budget in cents (optional): the quote reports whether it is exceeded. */
  readonly budgetCents?: Cents;
  /** Optional economic breakdown configuration (service fee, commissions, tax split, terms). */
  readonly economic?: QuoteEconomicOptions;
}

/* ------------------------------------------------------------------------- */
/* Outputs                                                                   */
/* ------------------------------------------------------------------------- */

/** Why a transfer could not be priced. */
export type RouteNotOfferedWhy = 'missing' | 'inactive' | 'on_quote';

/** Description of a route the operator does not offer (or only on quotation). */
export interface MissingRoute {
  readonly from: string;
  readonly to: string;
  readonly vehicleType: '4x4' | 'minibus';
  readonly day?: number;
  readonly why: RouteNotOfferedWhy;
}

/** One priced line of the quote. */
export interface QuoteLine {
  readonly kind: PricingLineKind;
  readonly label: string;
  /** Partner cost of the line, in cents. */
  readonly partnerCostCents: Cents;
  /** Quantity breakdown, for rendering ("2 nights × 1 room"). */
  readonly detail: string;
  /** Tourist notes coming from the used route, if any. */
  readonly touristNotes: readonly string[];
  readonly day?: number;
  /** `ref` of the underlying catalogue row (trajet ref, accommodation ref…). */
  readonly resourceRef: string | null;
  /** Optional supplier name when specified. */
  readonly supplierName?: string;
  /** Supplier commission percentage on this line (0 if none). */
  readonly commissionPct: Percent;
  /** Computed commission in cents for this line. */
  readonly commissionCents: Cents;
}

/** Separated economic breakdown (SafariOS service fee vs suppliers vs commissions vs taxes). */
export interface QuoteBreakdown {
  readonly supplierCostsCents: Cents;
  readonly safariosServiceFeeCents: Cents;
  readonly operatorMarginCents: Cents;
  readonly commissionTotalCents: Cents;
  readonly commissionBeneficiary: CommissionBeneficiary;
  readonly commissionMode: CommissionMode;
  readonly taxOnSuppliersCents: Cents;
  readonly taxOnServiceFeeCents: Cents;
  readonly totalCents: Cents;
  readonly depositCents: Cents;
  readonly balanceDueCents: Cents;
  readonly cancellationTerms: string;
  readonly paymentTerms: string;
  readonly confirmationTerms: string;
}

/** Budget check attached to a successful quote. */
export interface BudgetCheck {
  readonly budgetCents: Cents;
  readonly withinBudget: boolean;
  /** 0 when within budget. */
  readonly overByCents: Cents;
}

/** The full computed quote. */
export interface Quote {
  /** Partner costs, i.e. `quotes.subtotal_usd`. */
  readonly subtotalCents: Cents;
  readonly marginCents: Cents;
  readonly taxCents: Cents;
  readonly totalCents: Cents;
  readonly depositCents: Cents;
  readonly currency: 'USD';
  readonly lines: readonly QuoteLine[];
  /** Unique tourist notes across lines, in line order. */
  readonly touristNotes: readonly string[];
  readonly budget: BudgetCheck | null;
  /** Rates used, echoed so the operator can audit the quote. */
  readonly applied: {
    readonly marginPct: Percent;
    readonly taxPct: Percent;
    readonly depositPct: Percent;
  };
  /** Separated economic breakdown for transparent client and operator auditing. */
  readonly breakdown: QuoteBreakdown;
}

export interface QuoteSuccess {
  readonly ok: true;
  readonly quote: Quote;
}

export interface QuoteRouteNotOffered {
  readonly ok: false;
  readonly reason: 'route_not_offered';
  /** The first route that cannot be priced (the one the tourist must be told about). */
  readonly route: MissingRoute;
  /** Every route that cannot be priced, in line order. */
  readonly routes: readonly MissingRoute[];
}

export type QuoteResult = QuoteSuccess | QuoteRouteNotOffered;

/* ------------------------------------------------------------------------- */
/* Route resolution                                                          */
/* ------------------------------------------------------------------------- */

function samePlace(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/**
 * Finds the `trajets` row pricing a transfer: same departure, same arrival, same vehicle
 * type. When several rows match, an active one wins over an inactive one.
 */
export function findTrajet(
  trajets: readonly PricingTrajet[],
  from: string,
  to: string,
  vehicleType: '4x4' | 'minibus',
): PricingTrajet | null {
  const matches = trajets.filter(
    (row) =>
      samePlace(row.depart, from) &&
      samePlace(row.arrivee, to) &&
      row.type_vehicule === vehicleType,
  );
  const active = matches.find((row) => row.actif && !row.sur_devis);
  if (active) return active;
  const first = matches[0];
  return first ?? null;
}

function transferFailure(line: TransferLineInput, trajets: readonly PricingTrajet[]): MissingRoute {
  const row = findTrajet(trajets, line.from, line.to, line.vehicleType);
  const why: RouteNotOfferedWhy = row === null ? 'missing' : row.actif ? 'on_quote' : 'inactive';
  return {
    from: line.from,
    to: line.to,
    vehicleType: line.vehicleType,
    why,
    ...(line.day === undefined ? {} : { day: line.day }),
  };
}

/* ------------------------------------------------------------------------- */
/* Line pricing                                                              */
/* ------------------------------------------------------------------------- */

type BaseQuoteLine = Omit<QuoteLine, 'commissionPct' | 'commissionCents' | 'supplierName'>;

function transferLine(line: TransferLineInput, trajets: readonly PricingTrajet[]): BaseQuoteLine {
  const row = findTrajet(trajets, line.from, line.to, line.vehicleType);
  // Callers only reach this point when `findTrajet` returned an active, priced row.
  if (row === null) throw new Error(`Unpriced transfer reached pricing: ${line.label}`);
  const vehicles = line.vehicles ?? 1;
  const notes = row.notes_touriste === null ? [] : [row.notes_touriste];
  return {
    kind: 'transfer',
    label: line.label,
    partnerCostCents: asCents(row.prix_usd * vehicles),
    detail:
      vehicles === 1
        ? `${row.duree_minutes} min, ${row.type_vehicule}, 1 vehicle`
        : `${row.duree_minutes} min, ${row.type_vehicule}, ${vehicles} vehicles`,
    touristNotes: notes,
    resourceRef: null,
    ...(line.day === undefined ? {} : { day: line.day }),
  };
}

function nightLine(line: NightLineInput): BaseQuoteLine {
  return {
    kind: 'night',
    label: line.label,
    partnerCostCents: asCents(line.nights * line.rooms * line.pricePerNightCents),
    detail: `${line.nights} night(s) × ${line.rooms} room(s)`,
    touristNotes: [],
    resourceRef: line.accommodationRef,
    ...(line.day === undefined ? {} : { day: line.day }),
  };
}

function activityLine(line: ActivityLineInput): BaseQuoteLine {
  return {
    kind: 'activity',
    label: line.label,
    partnerCostCents: asCents(line.pax * line.pricePerPersonCents),
    detail: `${line.pax} participant(s)`,
    touristNotes: [],
    resourceRef: line.activityRef,
    ...(line.day === undefined ? {} : { day: line.day }),
  };
}

function permitLine(line: PermitLineInput): BaseQuoteLine {
  return {
    kind: 'permit',
    label: line.label,
    partnerCostCents: asCents(line.pax * line.pricePerPermitCents),
    detail: `${line.pax} permit(s)`,
    touristNotes: [],
    resourceRef: line.permitTypeRef,
    ...(line.day === undefined ? {} : { day: line.day }),
  };
}

function guideLine(line: GuideLineInput): BaseQuoteLine {
  return {
    kind: 'guide',
    label: line.label,
    partnerCostCents: asCents(line.days * line.dailyRateCents),
    detail: `${line.days} day(s)`,
    touristNotes: [],
    resourceRef: line.guideRef,
    ...(line.day === undefined ? {} : { day: line.day }),
  };
}

function parkEntryLine(line: ParkEntryLineInput): BaseQuoteLine {
  return {
    kind: 'park_entry',
    label: line.label,
    partnerCostCents: asCents(line.pax * line.entryFeeCents),
    detail: `${line.pax} person(s)`,
    touristNotes: [],
    resourceRef: line.parkRef,
    ...(line.day === undefined ? {} : { day: line.day }),
  };
}

function withCommission(
  base: Omit<QuoteLine, 'commissionPct' | 'commissionCents' | 'supplierName'>,
  input: PricingLineInput,
): QuoteLine {
  const commissionPct = input.commissionPct ?? (0 as Percent);
  const commissionCents =
    commissionPct > 0 ? applyPercent(base.partnerCostCents, commissionPct) : ZERO_CENTS;
  return {
    ...base,
    ...(input.supplierName === undefined ? {} : { supplierName: input.supplierName }),
    commissionPct,
    commissionCents,
  };
}

function priceLine(line: PricingLineInput, trajets: readonly PricingTrajet[]): QuoteLine {
  switch (line.kind) {
    case 'transfer':
      return withCommission(transferLine(line, trajets), line);
    case 'night':
      return withCommission(nightLine(line), line);
    case 'activity':
      return withCommission(activityLine(line), line);
    case 'permit':
      return withCommission(permitLine(line), line);
    case 'guide':
      return withCommission(guideLine(line), line);
    case 'park_entry':
      return withCommission(parkEntryLine(line), line);
  }
}

const DEFAULT_CANCELLATION_TERMS =
  'Free cancellation before supplier confirmation; partner permit and lodge terms apply once confirmed.';
const DEFAULT_PAYMENT_TERMS =
  'Deposit due on quote acceptance; remaining balance due prior to departure or supplier deadline.';
const DEFAULT_CONFIRMATION_TERMS =
  'Bookings remain pending until written supplier confirmation is recorded by a SafariOS operator.';

/* ------------------------------------------------------------------------- */
/* Public entry point                                                        */
/* ------------------------------------------------------------------------- */

/**
 * Computes a quote. Deterministic and side-effect free: the same input always yields the
 * same cents. Returns a discriminated union so the caller cannot ignore a missing route.
 */
export function computeQuote(input: ComputeQuoteInput, context: PricingContext): QuoteResult {
  const unpriced = input.lines
    .filter((line): line is TransferLineInput => line.kind === 'transfer')
    .filter((line) => {
      const row = findTrajet(context.trajets, line.from, line.to, line.vehicleType);
      return row === null || !row.actif || row.sur_devis;
    })
    .map((line) => transferFailure(line, context.trajets));

  const firstUnpriced = unpriced[0];
  if (firstUnpriced !== undefined) {
    return {
      ok: false,
      reason: 'route_not_offered',
      route: firstUnpriced,
      routes: unpriced,
    };
  }

  const lines = input.lines.map((line) => priceLine(line, context.trajets));
  const subtotalCents = sumCents(lines.map((line) => line.partnerCostCents));
  const marginPct = input.economic?.serviceMarginPct ?? input.settings.marginPct;
  const marginCents = applyPercent(subtotalCents, marginPct);
  const commissionTotalCents = sumCents(lines.map((line) => line.commissionCents));
  const commissionBeneficiary = input.economic?.commissionBeneficiary ?? 'safarios';
  const commissionMode = input.economic?.commissionMode ?? 'included_in_supplier_price';
  const addedCommissionCents =
    commissionMode === 'added_to_quote' ? commissionTotalCents : ZERO_CENTS;
  const safariosServiceFeeCents = input.economic?.premiumServiceFeeCents ?? ZERO_CENTS;
  const taxSuppliersPct = input.economic?.taxOnSuppliersPct ?? input.settings.taxPct;
  const taxServiceFeePct = input.economic?.taxOnServiceFeePct ?? input.settings.taxPct;
  const taxOnSuppliersCents = applyPercent(
    asCents(subtotalCents + marginCents + addedCommissionCents),
    taxSuppliersPct,
  );
  const taxOnServiceFeeCents =
    safariosServiceFeeCents > 0
      ? applyPercent(safariosServiceFeeCents, taxServiceFeePct)
      : ZERO_CENTS;
  const taxCents = asCents(taxOnSuppliersCents + taxOnServiceFeeCents);
  const totalCents = asCents(
    subtotalCents + marginCents + addedCommissionCents + safariosServiceFeeCents + taxCents,
  );
  const depositCents = input.economic?.fullPayment
    ? totalCents
    : applyPercent(totalCents, input.settings.depositPct);
  const balanceDueCents = asCents(Math.max(0, totalCents - depositCents));

  const notes: string[] = [];
  for (const line of lines) {
    for (const note of line.touristNotes) {
      if (!notes.includes(note)) notes.push(note);
    }
  }

  const budget =
    input.budgetCents === undefined
      ? null
      : {
          budgetCents: input.budgetCents,
          withinBudget: totalCents <= input.budgetCents,
          overByCents: asCents(Math.max(0, totalCents - input.budgetCents)),
        };

  return {
    ok: true,
    quote: {
      subtotalCents,
      marginCents,
      taxCents,
      totalCents,
      depositCents,
      currency: 'USD',
      lines,
      touristNotes: notes,
      budget,
      applied: {
        marginPct,
        taxPct: input.settings.taxPct,
        depositPct: input.settings.depositPct,
      },
      breakdown: {
        supplierCostsCents: subtotalCents,
        safariosServiceFeeCents,
        operatorMarginCents: marginCents,
        commissionTotalCents,
        commissionBeneficiary,
        commissionMode,
        taxOnSuppliersCents,
        taxOnServiceFeeCents,
        totalCents,
        depositCents,
        balanceDueCents,
        cancellationTerms: input.economic?.cancellationTerms ?? DEFAULT_CANCELLATION_TERMS,
        paymentTerms:
          input.economic?.paymentTerms ??
          (input.economic?.fullPayment
            ? 'The full approved total is due before travel preparation begins.'
            : DEFAULT_PAYMENT_TERMS),
        confirmationTerms: input.economic?.confirmationTerms ?? DEFAULT_CONFIRMATION_TERMS,
      },
    },
  };
}

/** Convenience: the four money fields a `quotes` row stores (`*_usd`, in cents). */
export function toQuoteMoneyFields(quote: Quote): {
  subtotal_usd: Cents;
  margin_usd: Cents;
  tax_usd: Cents;
  total_usd: Cents;
  deposit_usd: Cents;
} {
  return {
    subtotal_usd: quote.subtotalCents,
    margin_usd: quote.marginCents,
    tax_usd: quote.taxCents,
    total_usd: quote.totalCents,
    deposit_usd: quote.depositCents,
  };
}

/** Sum of the line costs of one kind — used by the Finance agent's explanation. */
export function totalForKind(quote: Quote, kind: PricingLineKind): Cents {
  const selected = quote.lines.filter((line) => line.kind === kind);
  return selected.length === 0
    ? ZERO_CENTS
    : sumCents(selected.map((line) => line.partnerCostCents));
}

/* ------------------------------------------------------------------------- */
/* 3-Tier Proposal Quotes (10% contingency + Free vs Premium totals)        */
/* ------------------------------------------------------------------------- */

export interface ProposalTierTotalsInput {
  readonly lineAmountsCents: readonly Cents[];
  readonly premiumServiceFeeCents: Cents;
  readonly taxOnServiceFeePct: Percent;
  readonly taxOnSuppliersPct: Percent;
}

export interface ProposalTierComputedTotals {
  readonly baseSubtotalCents: Cents;
  readonly contingencyCents: Cents;
  readonly freeTotalCents: Cents;
  readonly premiumServiceFeeCents: Cents;
  readonly premiumTaxOnServiceFeeCents: Cents;
  readonly premiumTaxOnSuppliersCents: Cents;
  readonly premiumTaxCents: Cents;
  readonly premiumTotalCents: Cents;
}

const CONTINGENCY_PCT = 10 as Percent;

/**
 * Computes directly-usable Free and Premium totals from itemized tier lines,
 * adding a deterministic 10% unforeseen-expense contingency (`imprévus`) and
 * applying live `/pricing` economic rules (`premiumServiceFeeCents` + taxes).
 */
export function computeProposalTierTotals(
  input: ProposalTierTotalsInput,
): ProposalTierComputedTotals {
  const baseSubtotalCents = sumCents(input.lineAmountsCents);
  const contingencyCents = applyPercent(baseSubtotalCents, CONTINGENCY_PCT);
  const freeTotalCents = asCents(baseSubtotalCents + contingencyCents);
  const premiumServiceFeeCents = input.premiumServiceFeeCents;
  const premiumTaxOnServiceFeeCents =
    premiumServiceFeeCents > 0
      ? applyPercent(premiumServiceFeeCents, input.taxOnServiceFeePct)
      : ZERO_CENTS;
  const premiumTaxOnSuppliersCents =
    baseSubtotalCents > 0 ? applyPercent(baseSubtotalCents, input.taxOnSuppliersPct) : ZERO_CENTS;
  const premiumTaxCents = asCents(premiumTaxOnServiceFeeCents + premiumTaxOnSuppliersCents);
  const premiumTotalCents = asCents(freeTotalCents + premiumServiceFeeCents + premiumTaxCents);
  return {
    baseSubtotalCents,
    contingencyCents,
    freeTotalCents,
    premiumServiceFeeCents,
    premiumTaxOnServiceFeeCents,
    premiumTaxOnSuppliersCents,
    premiumTaxCents,
    premiumTotalCents,
  };
}
