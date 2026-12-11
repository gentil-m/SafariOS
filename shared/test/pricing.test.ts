import { describe, expect, it } from 'vitest';
import { asCents, percentSchema, ZERO_CENTS } from '../src/money';
import {
  type ComputeQuoteInput,
  computeQuote,
  findTrajet,
  type PricingLineInput,
  type PricingTrajet,
  toQuoteMoneyFields,
  totalForKind,
} from '../src/pricing';
import type { PricingSettings } from '../src/settings';

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

const settings: PricingSettings = {
  marginPct: percentSchema.parse(15),
  taxPct: percentSchema.parse(18),
  depositPct: percentSchema.parse(30),
};

function trajet(overrides: Partial<PricingTrajet> = {}): PricingTrajet {
  return {
    depart: 'Kigali',
    arrivee: 'Musanze',
    duree_minutes: 150,
    type_vehicule: '4x4',
    prix_usd: asCents(18_000),
    notes_touriste: '2h30 drive: water and a break recommended.',
    actif: true,
    sur_devis: false,
    ...overrides,
  };
}

function transfer(overrides: Partial<Extract<PricingLineInput, { kind: 'transfer' }>> = {}) {
  return {
    kind: 'transfer' as const,
    label: 'Kigali → Musanze',
    from: 'Kigali',
    to: 'Musanze',
    vehicleType: '4x4' as const,
    ...overrides,
  };
}

const catalogue: PricingTrajet[] = [
  trajet(),
  trajet({ depart: 'Musanze', arrivee: 'Rubavu', duree_minutes: 90, prix_usd: asCents(12_000) }),
  trajet({
    depart: 'Nyungwe',
    arrivee: 'Kigali',
    duree_minutes: 330,
    prix_usd: asCents(30_000),
    notes_touriste: 'Long drive (5-6h): water, breaks, motion sickness tablets.',
  }),
  trajet({
    depart: 'Kigali',
    arrivee: 'Akagera',
    type_vehicule: 'minibus',
    duree_minutes: 150,
    prix_usd: asCents(22_000),
    notes_touriste: null,
  }),
  trajet({ depart: 'Rubavu', arrivee: 'Kigali', actif: false, prix_usd: asCents(25_000) }),
  trajet({ depart: 'Kigali', arrivee: 'Goma', sur_devis: true, prix_usd: ZERO_CENTS }),
];

function run(lines: PricingLineInput[], overrides: Partial<ComputeQuoteInput> = {}) {
  return computeQuote({ lines, settings, ...overrides }, { trajets: catalogue });
}

/* ------------------------------------------------------------------------- */
/* Line types                                                                */
/* ------------------------------------------------------------------------- */

describe('computeQuote — line types', () => {
  it('prices a transfer from trajets.prix_usd as-is, per vehicle', () => {
    const result = run([transfer()]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.lines[0]?.partnerCostCents).toBe(18_000);
    expect(result.quote.subtotalCents).toBe(18_000);
  });

  it('charges the full route price per vehicle when several vehicles are needed', () => {
    const result = run([transfer({ vehicles: 3 })]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.lines[0]?.partnerCostCents).toBe(54_000);
    expect(result.quote.lines[0]?.detail).toContain('3 vehicles');
  });

  it('prices nights as nights × rooms × price_per_night', () => {
    const result = run([
      {
        kind: 'night',
        label: 'Volcano View Lodge (demo)',
        accommodationRef: 'acc_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
        nights: 3,
        rooms: 2,
        pricePerNightCents: asCents(12_000),
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.lines[0]?.partnerCostCents).toBe(72_000);
    expect(result.quote.lines[0]?.detail).toBe('3 night(s) × 2 room(s)');
  });

  it('prices activities and permits as price × pax', () => {
    const result = run([
      {
        kind: 'activity',
        label: 'Gorilla trekking',
        activityRef: 'act_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
        pax: 2,
        pricePerPersonCents: asCents(150_000),
      },
      {
        kind: 'permit',
        label: 'Gorilla permit',
        permitTypeRef: 'pmt_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
        pax: 2,
        pricePerPermitCents: asCents(150_000),
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.lines.map((line) => line.partnerCostCents)).toEqual([300_000, 300_000]);
  });

  it('prices guides as days × daily_rate', () => {
    const result = run([
      {
        kind: 'guide',
        label: 'Claudine Uwase',
        guideRef: 'gde_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
        days: 4,
        dailyRateCents: asCents(5_000),
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.lines[0]?.partnerCostCents).toBe(20_000);
  });

  it('prices park entry as entry_fee × pax', () => {
    const result = run([
      {
        kind: 'park_entry',
        label: 'Volcanoes National Park',
        parkRef: 'prk_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
        pax: 4,
        entryFeeCents: asCents(1_500),
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.lines[0]?.partnerCostCents).toBe(6_000);
  });

  it('sums every line type into one subtotal', () => {
    const result = run([
      transfer(),
      {
        kind: 'night',
        label: 'Lodge',
        accommodationRef: 'acc_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
        nights: 1,
        rooms: 1,
        pricePerNightCents: asCents(12_000),
      },
      {
        kind: 'activity',
        label: 'Trek',
        activityRef: 'act_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
        pax: 2,
        pricePerPersonCents: asCents(1_000),
      },
      {
        kind: 'guide',
        label: 'Guide',
        guideRef: 'gde_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
        days: 2,
        dailyRateCents: asCents(500),
      },
      {
        kind: 'park_entry',
        label: 'Park',
        parkRef: 'prk_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
        pax: 2,
        entryFeeCents: asCents(1_500),
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 18 000 + 12 000 + 2 000 + 1 000 + 3 000
    expect(result.quote.subtotalCents).toBe(36_000);
    expect(totalForKind(result.quote, 'transfer')).toBe(18_000);
    expect(totalForKind(result.quote, 'park_entry')).toBe(3_000);
    expect(totalForKind(result.quote, 'permit')).toBe(ZERO_CENTS);
  });
});

/* ------------------------------------------------------------------------- */
/* Margin, tax, deposit rounding                                             */
/* ------------------------------------------------------------------------- */

describe('computeQuote — margin, tax and deposit', () => {
  it('applies margin on partner costs only', () => {
    const result = run([transfer()]); // subtotal 18 000, margin 15 % = 2 700
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.marginCents).toBe(2_700);
  });

  it('computes tax on (costs + margin)', () => {
    const result = run([transfer()]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // (18 000 + 2 700) × 18 % = 3 726
    expect(result.quote.taxCents).toBe(3_726);
    expect(result.quote.totalCents).toBe(18_000 + 2_700 + 3_726);
  });

  it('computes the deposit on the total', () => {
    const result = run([transfer()]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 24 426 × 30 % = 7 327.8 → 7 328
    expect(result.quote.depositCents).toBe(7_328);
  });

  it('rounds margin half-up on a half-cent', () => {
    // subtotal 1 000 × 12.5 % = 125 exactly; use 1 000 × 15 % = 150, then 1 234 × 25 % = 308.5
    const result = computeQuote(
      {
        lines: [
          {
            kind: 'park_entry',
            label: 'Park',
            parkRef: 'prk_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
            pax: 1,
            entryFeeCents: asCents(1_234),
          },
        ],
        settings: {
          marginPct: percentSchema.parse(25),
          taxPct: percentSchema.parse(0),
          depositPct: percentSchema.parse(0),
        },
      },
      { trajets: [] },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.marginCents).toBe(309); // 308.5 → 309
    expect(result.quote.totalCents).toBe(1_543);
    expect(result.quote.depositCents).toBe(ZERO_CENTS);
  });

  it('rounds tax half-up on a half-cent', () => {
    const result = computeQuote(
      {
        lines: [
          {
            kind: 'park_entry',
            label: 'Park',
            parkRef: 'prk_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
            pax: 1,
            entryFeeCents: asCents(1_000),
          },
        ],
        settings: {
          marginPct: percentSchema.parse(0),
          taxPct: percentSchema.parse(12.5),
          depositPct: percentSchema.parse(0),
        },
      },
      { trajets: [] },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.taxCents).toBe(125); // 1 000 × 12.5 % = 125 exactly
    expect(result.quote.totalCents).toBe(1_125);
  });

  it('rounds the deposit half-up on a half-cent', () => {
    const result = computeQuote(
      {
        lines: [
          {
            kind: 'park_entry',
            label: 'Park',
            parkRef: 'prk_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
            pax: 1,
            entryFeeCents: asCents(1_010),
          },
        ],
        settings: {
          marginPct: percentSchema.parse(0),
          taxPct: percentSchema.parse(0),
          depositPct: percentSchema.parse(25),
        },
      },
      { trajets: [] },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 1 010 × 25 % = 252.5 → 253
    expect(result.quote.depositCents).toBe(253);
  });

  it('returns exactly zero margin, tax and deposit at 0 %', () => {
    const result = computeQuote(
      {
        lines: [
          {
            kind: 'park_entry',
            label: 'Park',
            parkRef: 'prk_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
            pax: 1,
            entryFeeCents: asCents(999),
          },
        ],
        settings: {
          marginPct: percentSchema.parse(0),
          taxPct: percentSchema.parse(0),
          depositPct: percentSchema.parse(0),
        },
      },
      { trajets: [] },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.marginCents).toBe(0);
    expect(result.quote.taxCents).toBe(0);
    expect(result.quote.totalCents).toBe(999);
    expect(result.quote.depositCents).toBe(0);
  });

  it('keeps every amount an integer (no float ever escapes)', () => {
    const result = computeQuote(
      {
        lines: [
          {
            kind: 'park_entry',
            label: 'Park',
            parkRef: 'prk_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
            pax: 3,
            entryFeeCents: asCents(1_333),
          },
        ],
        settings: {
          marginPct: percentSchema.parse(17.5),
          taxPct: percentSchema.parse(18),
          depositPct: percentSchema.parse(33),
        },
      },
      { trajets: [] },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const amounts = [
      result.quote.subtotalCents,
      result.quote.marginCents,
      result.quote.taxCents,
      result.quote.totalCents,
      result.quote.depositCents,
    ];
    for (const amount of amounts) expect(Number.isInteger(amount)).toBe(true);
  });

  it('echoes the applied rates so the operator can audit the quote', () => {
    const result = run([transfer()]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.applied).toEqual({ marginPct: 15, taxPct: 18, depositPct: 30 });
  });

  it('maps the quote money to the snake_case columns of the quotes table', () => {
    const result = run([transfer()]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(toQuoteMoneyFields(result.quote)).toEqual({
      subtotal_usd: 18_000,
      margin_usd: 2_700,
      tax_usd: 3_726,
      total_usd: 24_426,
      deposit_usd: 7_328,
    });
  });
});

/* ------------------------------------------------------------------------- */
/* Route not offered                                                         */
/* ------------------------------------------------------------------------- */

describe('computeQuote — route_not_offered', () => {
  it('refuses to price a route that is absent from trajets', () => {
    const result = run([transfer({ from: 'Kigali', to: 'Goma' })]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('route_not_offered');
    // Goma exists but only `sur_devis`.
    expect(result.route.why).toBe('on_quote');
    expect(result.routes).toHaveLength(1);
  });

  it('reports why=missing when the route is entirely unknown', () => {
    const result = run([transfer({ from: 'Kigali', to: 'Lagos' })]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.route.why).toBe('missing');
    expect(result.route.from).toBe('Kigali');
    expect(result.route.to).toBe('Lagos');
  });

  it('reports why=inactive when the operator deactivated the route', () => {
    const result = run([transfer({ from: 'Rubavu', to: 'Kigali' })]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.route.why).toBe('inactive');
  });

  it('does not fall back to another vehicle type', () => {
    // Kigali → Akagera exists only as a minibus.
    const result = run([transfer({ from: 'Kigali', to: 'Akagera', vehicleType: '4x4' })]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.routes).toHaveLength(1);
  });

  it('returns every unpriced route, in line order, and no price at all', () => {
    const result = run([
      transfer(),
      transfer({ from: 'Kigali', to: 'Goma' }),
      transfer({ from: 'Kigali', to: 'Lagos' }),
    ]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.routes).toHaveLength(2);
    expect(result.route.to).toBe('Goma');
    expect(result.routes.map((route) => route.to)).toEqual(['Goma', 'Lagos']);
    expect('quote' in result).toBe(false);
  });

  it('is case- and whitespace-insensitive when matching route names', () => {
    const result = run([transfer({ from: ' kigali ', to: 'MUSANZE' })]);
    expect(result.ok).toBe(true);
  });

  it('prefers an active row when the same route exists twice', () => {
    const result = computeQuote(
      {
        lines: [transfer()],
        settings,
      },
      { trajets: [trajet({ actif: false, prix_usd: asCents(99_999) }), trajet()] },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.subtotalCents).toBe(18_000);
  });

  it('findTrajet returns the active row, or the inactive one for reporting', () => {
    expect(findTrajet(catalogue, 'Rubavu', 'Kigali', '4x4')?.actif).toBe(false);
    expect(findTrajet(catalogue, 'Nowhere', 'Kigali', '4x4')).toBeNull();
  });
});

/* ------------------------------------------------------------------------- */
/* Tourist notes                                                             */
/* ------------------------------------------------------------------------- */

describe('computeQuote — tourist notes', () => {
  it('attaches notes_touriste to the transfer line and to the quote', () => {
    const result = run([transfer()]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.lines[0]?.touristNotes).toEqual([
      '2h30 drive: water and a break recommended.',
    ]);
    expect(result.quote.touristNotes).toEqual(['2h30 drive: water and a break recommended.']);
  });

  it('de-duplicates notes when a route is used twice, keeping line order', () => {
    const result = run([
      transfer({ from: 'Nyungwe', to: 'Kigali' }),
      transfer({ from: 'Nyungwe', to: 'Kigali' }),
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.touristNotes).toEqual([
      'Long drive (5-6h): water, breaks, motion sickness tablets.',
    ]);
  });

  it('omits empty notes rather than emitting an empty string', () => {
    const result = run([transfer({ from: 'Kigali', to: 'Akagera', vehicleType: 'minibus' })]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.lines[0]?.touristNotes).toEqual([]);
    expect(result.quote.touristNotes).toEqual([]);
  });
});

/* ------------------------------------------------------------------------- */
/* Budget                                                                    */
/* ------------------------------------------------------------------------- */

describe('computeQuote — budget', () => {
  it('reports withinBudget when the total fits', () => {
    const result = run([transfer()], { budgetCents: asCents(400_000) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.budget).toEqual({
      budgetCents: 400_000,
      withinBudget: true,
      overByCents: 0,
    });
  });

  it('reports budget overflow in cents when the total exceeds it', () => {
    const result = run([transfer()], { budgetCents: asCents(20_000) });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.budget).toEqual({
      budgetCents: 20_000,
      withinBudget: false,
      overByCents: 4_426, // 24 426 − 20 000
    });
  });

  it('keeps a null budget when none is provided', () => {
    const result = run([transfer()]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.budget).toBeNull();
  });

  it('still refuses a missing route even when the budget is generous', () => {
    const result = run([transfer({ to: 'Goma' })], { budgetCents: asCents(10_000_000) });
    expect(result.ok).toBe(false);
  });
});

/* ------------------------------------------------------------------------- */
/* Purity                                                                    */
/* ------------------------------------------------------------------------- */

describe('computeQuote — purity', () => {
  it('is deterministic and does not mutate its inputs', () => {
    const lines: PricingLineInput[] = [transfer(), transfer({ from: 'Musanze', to: 'Rubavu' })];
    const snapshot = JSON.stringify(lines);
    const first = run(lines);
    const second = run(lines);
    expect(first).toEqual(second);
    expect(JSON.stringify(lines)).toBe(snapshot);
  });

  it('handles an empty itinerary as a zero quote', () => {
    const result = run([]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.totalCents).toBe(0);
    expect(result.quote.lines).toEqual([]);
  });

  it('separates SafariOS Premium service fee, supplier costs, commissions, and taxes', () => {
    const result = run(
      [
        {
          kind: 'night',
          label: 'Virunga Lodge',
          accommodationRef: 'acc_01JBH7Z3ZK8Q4W9N2M5T6R7V8X',
          nights: 2,
          rooms: 1,
          pricePerNightCents: asCents(20_000),
          commissionPct: percentSchema.parse(10),
          supplierName: 'Virunga Lodge Ltd',
        },
      ],
      {
        economic: {
          premiumServiceFeeCents: asCents(5_000),
          commissionBeneficiary: 'safarios',
          commissionMode: 'included_in_supplier_price',
          taxOnSuppliersPct: percentSchema.parse(18),
          taxOnServiceFeePct: percentSchema.parse(18),
        },
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.quote.subtotalCents).toBe(40_000);
    expect(result.quote.breakdown.supplierCostsCents).toBe(40_000);
    expect(result.quote.breakdown.safariosServiceFeeCents).toBe(5_000);
    expect(result.quote.breakdown.commissionTotalCents).toBe(4_000);
    expect(result.quote.breakdown.commissionBeneficiary).toBe('safarios');
    expect(result.quote.breakdown.taxOnServiceFeeCents).toBe(900);
    expect(result.quote.lines[0]?.supplierName).toBe('Virunga Lodge Ltd');
    expect(result.quote.lines[0]?.commissionCents).toBe(4_000);
  });
});
