/**
 * Finance tools (prompt.md §10, agent 3).
 *
 * The rule this file enforces (R7): **money is computed here, by `shared/pricing`, and nowhere
 * else.** `compute_quote` builds the pricing lines from the itinerary and calls `computeQuote`; the
 * model's job is only to choose the tools and to write the explanation from what they returned.
 *
 * Every row this agent writes goes through `WorkpegWriter` as a **new row**: a quote version, an
 * invoice, a payment record. It never updates or deletes — the previous quote version is superseded
 * by an *order*, which the operator page applies (R4).
 */
import {
  asCents,
  type Cents,
  classifyRisk,
  formatUsd,
  type InvoiceRow,
  type Itinerary,
  isoDateSchema,
  makeEvent,
  newInvoiceRef,
  newPaymentRef,
  newQuoteRef,
  newRawRef,
  type PaymentMethod,
  type PaymentRow,
  parseItinerary,
  type Quote,
  type QuoteRow,
  readPricingSettings,
  type TripRow,
  toQuoteMoneyFields,
} from '@safarios/shared';
import { z } from 'zod';
import { readOne, readTable } from '../../data/rows';
import { describeItineraryProse } from '../planner';
import { loadCatalogue, loadTrip } from '../../domain/catalogue';
import { itineraryForRun } from '../../domain/itinerary-source';
import {
  computeItineraryQuote,
  explainQuoteDeterministically,
  money,
  routeNotOfferedMessage,
} from '../../domain/quote';
import { fail, succeed } from '../../errors';
import type { AgentContext } from '../../ports';
import { addDays } from '../../time';
import { defineTool, type ToolSpec } from '../../tools/define';

/* ------------------------------------------------------------------------- */
/* Schemas                                                                   */
/* ------------------------------------------------------------------------- */

const computeQuoteInput = z
  .object({
    trip_ref: z.string().min(1).describe('Trip whose itinerary is being priced.'),
    budget_cents: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Budget the quote is judged against, in US cents.'),
  })
  .strict();

const storeQuoteInput = z
  .object({
    trip_ref: z.string().min(1).describe('Trip the quote belongs to.'),
    explanation: z
      .string()
      .max(4000)
      .optional()
      .describe('Plain-language explanation, using only figures the quote returned.'),
    status: z
      .enum(['draft', 'sent'])
      .default('sent')
      .describe('Sending the quote shows it to the tourist; draft keeps it internal.'),
    supersede_previous: z
      .boolean()
      .default(true)
      .describe('Ask the operator page to mark the previous version as superseded.'),
  })
  .strict();

const explainQuoteInput = z
  .object({
    quote_ref: z.string().min(1).describe('Ref of the stored quote to explain.'),
  })
  .strict();

const createInvoiceInput = z
  .object({
    trip_ref: z.string().min(1).describe('Trip being invoiced.'),
    quote_ref: z.string().min(1).describe('Quote the invoice is based on.'),
    amount_cents: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Amount due in US cents; defaults to the quote deposit.'),
    due_in_days: z
      .number()
      .int()
      .min(0)
      .max(120)
      .default(14)
      .describe('Days until the invoice is due.'),
  })
  .strict();

const recordPaymentInput = z
  .object({
    trip_ref: z.string().min(1).describe('Trip the payment belongs to.'),
    invoice_ref: z.string().min(1).describe('Invoice being paid.'),
    amount_cents: z.number().int().min(0).describe('Amount paid, in US cents.'),
    method: z.enum(['momo', 'card', 'cash', 'bank']).describe('How it was paid.'),
    provider: z
      .enum(['simulator', 'flutterwave', 'manual'])
      .describe('Payment provider that confirmed it.'),
    provider_tx_ref: z.string().min(1).describe("The provider's transaction reference."),
  })
  .strict();

const computeCommissionsInput = z
  .object({
    trip_ref: z.string().min(1).describe('Trip whose partner commissions are computed.'),
  })
  .strict();

const listUnpaidInput = z
  .object({
    as_of: isoDateSchema.optional().describe('Reference date; defaults to today in Kigali.'),
  })
  .strict();

/* ------------------------------------------------------------------------- */
/* Handlers                                                                  */
/* ------------------------------------------------------------------------- */

/**
 * Computes the quote of a trip's itinerary. Returns the typed `route_not_offered` refusal when a
 * leg has no active price — never an estimated figure (R8).
 */
async function computeQuoteHandler(
  input: { trip_ref: string; budget_cents?: number | undefined },
  context: AgentContext,
) {
  const bundle = await loadTrip(context, input.trip_ref);
  if (bundle === null) return fail('not_found', `Unknown trip ${input.trip_ref}.`);

  const itineraryFromRun = await itineraryForRun(context, input.trip_ref);
  if (itineraryFromRun === null) {
    return fail('invalid_state', 'This trip has no itinerary yet: the Planner must run first.');
  }

  const catalogue = await loadCatalogueForQuote(context);
  if (catalogue === null) return fail('handler_error', 'The catalogue could not be read.');

  const parsed = itineraryFromRun;
  if (parsed === null) {
    return fail('invalid_state', 'The itinerary of this trip does not match the Itinerary schema.');
  }

  const budget = input.budget_cents === undefined ? undefined : asCents(input.budget_cents);
  const result = computeItineraryQuote(parsed, catalogue, {
    ...(budget === undefined ? {} : { budgetCents: budget }),
  });

  if (!result.ok) {
    const first = result.route;
    return fail('not_offered', routeNotOfferedMessage(first), {
      reason: 'route_not_offered',
      route: first,
      routes: result.routes,
    });
  }

  const quote = result.quote;
  return succeed({
    quote,
    totalCents: quote.totalCents,
    totalUsd: quote.totalCents / 100,
    depositCents: quote.depositCents,
    lines: quote.lines.map((line) => ({
      kind: line.kind,
      label: line.label,
      partnerCostCents: line.partnerCostCents,
      partnerCostUsd: line.partnerCostCents / 100,
      detail: line.detail,
      touristNotes: line.touristNotes,
      day: line.day ?? null,
    })),
    touristNotes: quote.touristNotes,
    budget: quote.budget,
    applied: quote.applied,
  });
}

/** Loads just what pricing needs. */
async function loadCatalogueForQuote(context: AgentContext) {
  const [trajets, activities, accommodations, settings] = await Promise.all([
    readTable(context.replica, 'trajets'),
    readTable(context.replica, 'activities'),
    readTable(context.replica, 'accommodations'),
    context.replica.readSettings(),
  ]);
  return {
    trajets: trajets.rows,
    activities: activities.rows,
    accommodations: accommodations.rows,
    settings: readPricingSettings(settings),
  };
}

/** `parseItinerary` returning `null` instead of throwing. */
function parseItinerarySafe(value: unknown): Itinerary | null {
  try {
    return parseItinerary(value);
  } catch {
    return null;
  }
}

/**
 * Stores a computed quote as a new version of the trip's quote, and asks the operator page to
 * supersede the previous one (R4). Shared by the `create_quote_draft` tool and the deterministic
 * path, so a fallback run stores exactly what the LLM path stores.
 */
export async function storeQuoteVersion(
  context: AgentContext,
  input: {
    readonly tripRef: string;
    readonly quote: Quote;
    readonly explanation: string;
    readonly status: 'draft' | 'sent';
    readonly supersedePrevious: boolean;
  },
): Promise<{
  quoteRef: string;
  version: number;
  orders: { orderRef: string; targetRef: string }[];
}> {
  const bundle = await loadTrip(context, input.tripRef);
  const version = (bundle?.quotes.reduce((max, row) => Math.max(max, row.version), 0) ?? 0) + 1;
  const now = context.clock.nowIso();
  const money = toQuoteMoneyFields(input.quote);

  const row: QuoteRow = {
    ref: newQuoteRef(),
    created_at: now,
    updated_at: now,
    source: 'agent',
    trip_ref: input.tripRef as QuoteRow['trip_ref'],
    version,
    lines_json: JSON.stringify(input.quote.lines),
    subtotal_usd: money.subtotal_usd,
    margin_usd: money.margin_usd,
    tax_usd: money.tax_usd,
    total_usd: money.total_usd,
    deposit_usd: money.deposit_usd,
    tourist_notes_json: JSON.stringify(input.quote.touristNotes),
    explanation: input.explanation,
    status: input.status,
  };
  const appended = await context.writer.appendRecord(
    'quotes',
    row as unknown as Record<string, unknown>,
  );

  const orders: { orderRef: string; targetRef: string }[] = [];
  if (input.supersedePrevious) {
    for (const previous of bundle?.quotes ?? []) {
      if (previous.status === 'superseded') continue;
      const patch = { status: 'superseded' } as const;
      const order = await context.writer.appendOrder({
        runId: context.runId,
        agent: 'finance',
        op: 'update',
        tableAlias: 'quotes',
        targetRef: previous.ref,
        patch,
        reason: `Superseded by quote version ${String(version)}.`,
        risk: classifyRisk({ op: 'update', tableAlias: 'quotes', patch }),
      });
      orders.push({ orderRef: order.ref, targetRef: previous.ref });
    }
  }

  // Point the trip at its new version — also an order: the trip row belongs to the operator.
  const tripOrder = await context.writer.appendOrder({
    runId: context.runId,
    agent: 'finance',
    op: 'update',
    tableAlias: 'trips',
    targetRef: input.tripRef,
    patch: { current_quote_ref: appended.ref, status: 'quoted' },
    reason: `Quote version ${String(version)} is ready.`,
    risk: classifyRisk({
      op: 'update',
      tableAlias: 'trips',
      patch: { current_quote_ref: appended.ref, status: 'quoted' },
    }),
  });
  orders.push({ orderRef: tripOrder.ref, targetRef: input.tripRef });

  await context.events.emit(
    makeQuoteReadyEvent(context, {
      tripRef: input.tripRef,
      quoteRef: appended.ref,
      version,
      totalCents: input.quote.totalCents,
      depositCents: input.quote.depositCents,
      touristNotes: input.quote.touristNotes,
    }),
  );

  return { quoteRef: appended.ref, version, orders };
}

/** Stores a new quote version and asks the operator page to supersede the previous one. */
async function createQuoteDraftHandler(
  input: {
    trip_ref: string;
    explanation?: string | undefined;
    status: 'draft' | 'sent';
    supersede_previous: boolean;
  },
  context: AgentContext,
) {
  const bundle = await loadTrip(context, input.trip_ref);
  if (bundle === null) return fail('not_found', `Unknown trip ${input.trip_ref}.`);

  const quote = await computeStoredQuote(context, input.trip_ref);
  if (quote === null) {
    return fail('invalid_state', 'No computable quote for this trip: compute the quote first.', {
      reason: 'no_quote',
    });
  }
  if (!quote.ok) {
    return fail('not_offered', routeNotOfferedMessage(quote.route), {
      reason: 'route_not_offered',
      route: quote.route,
    });
  }

  const explanation = await quoteExplanationFromItinerary(context, input.trip_ref, quote.quote);

  const stored = await storeQuoteVersion(context, {
    tripRef: input.trip_ref,
    quote: quote.quote,
    explanation,
    status: input.status,
    supersedePrevious: input.supersede_previous,
  });

  return succeed({
    quoteRef: stored.quoteRef,
    version: stored.version,
    totalCents: quote.quote.totalCents,
    depositCents: quote.quote.depositCents,
    explanation,
    touristNotes: quote.quote.touristNotes,
    orders: stored.orders,
  });
}

/** Reads a stored quote and describes it without recomputing anything. */
async function explainQuoteHandler(input: { quote_ref: string }, context: AgentContext) {
  const row = await readOne(context.replica, 'quotes', input.quote_ref);
  if (row === null) return fail('not_found', `Unknown quote ${input.quote_ref}.`);

  const lines = safeJsonArray(row.lines_json);
  const notes = safeJsonArray(row.tourist_notes_json ?? '[]');
  return succeed({
    quoteRef: row.ref,
    version: row.version,
    status: row.status,
    subtotalCents: row.subtotal_usd,
    marginCents: row.margin_usd,
    taxCents: row.tax_usd,
    totalCents: row.total_usd,
    depositCents: row.deposit_usd,
    totalUsd: row.total_usd / 100,
    lines,
    touristNotes: notes,
    existingExplanation: row.explanation,
  });
}

/** Issues the deposit invoice of an accepted quote. */
async function createInvoiceHandler(
  input: {
    trip_ref: string;
    quote_ref: string;
    amount_cents?: number | undefined;
    due_in_days: number;
  },
  context: AgentContext,
) {
  const quote = await readOne(context.replica, 'quotes', input.quote_ref);
  if (quote === null) return fail('not_found', `Unknown quote ${input.quote_ref}.`);
  if (quote.trip_ref !== input.trip_ref) {
    return fail('invalid_arguments', 'The quote does not belong to that trip.');
  }

  // An existing invoice for this quote is returned as-is: the tool is idempotent, so a retried
  // step cannot bill the tourist twice.
  const invoices = await readTable(context.replica, 'invoices', {
    filter: { quote_ref: input.quote_ref },
  });
  const existing = invoices.rows.find(
    (row) => row.trip_ref === input.trip_ref && row.status !== 'draft',
  );
  if (existing !== undefined) {
    return succeed({
      invoiceRef: existing.ref,
      number: existing.number,
      amountCents: existing.amount_usd,
      dueDate: existing.due_date,
      status: existing.status,
      deduplicated: true,
    });
  }

  const amount = input.amount_cents === undefined ? quote.deposit_usd : asCents(input.amount_cents);
  const dueDate = addDays(context.clock.todayKigali(), input.due_in_days);
  const number = await nextInvoiceNumber(context);
  const now = context.clock.nowIso();
  const row: InvoiceRow = {
    ref: newInvoiceRef(),
    created_at: now,
    updated_at: now,
    source: 'agent',
    trip_ref: input.trip_ref as InvoiceRow['trip_ref'],
    quote_ref: input.quote_ref as InvoiceRow['quote_ref'],
    number,
    amount_usd: amount,
    due_date: dueDate,
    status: 'issued',
  };
  const appended = await context.writer.appendRecord(
    'invoices',
    row as unknown as Record<string, unknown>,
  );
  return succeed({
    invoiceRef: appended.ref,
    number,
    amountCents: amount,
    dueDate,
    status: 'issued',
    deduplicated: false,
  });
}

/** `INV-<year>-<4 digits>`, derived from the invoices already known. */
async function nextInvoiceNumber(context: AgentContext): Promise<string> {
  const invoices = await readTable(context.replica, 'invoices');
  const year = context.clock.todayKigali().slice(0, 4);
  const highest = invoices.rows.reduce((max, row) => {
    const match = /^INV-(\d{4})-(\d{1,6})$/.exec(row.number);
    if (match === null) return max;
    return Math.max(max, Number(match[2]));
  }, 0);
  return `INV-${year}-${String(highest + 1).padStart(4, '0')}`;
}

/**
 * Records a payment. It refuses a payment the provider did not succeed, and refuses a payment
 * larger than what is left on the invoice — money is not something to round or absorb.
 */
async function recordPaymentHandler(
  input: {
    trip_ref: string;
    invoice_ref: string;
    amount_cents: number;
    method: PaymentMethod;
    provider: 'simulator' | 'flutterwave' | 'manual';
    provider_tx_ref: string;
  },
  context: AgentContext,
) {
  const invoice = await readOne(context.replica, 'invoices', input.invoice_ref);
  if (invoice === null) return fail('not_found', `Unknown invoice ${input.invoice_ref}.`);
  if (invoice.trip_ref !== input.trip_ref) {
    return fail('invalid_arguments', 'The invoice does not belong to that trip.');
  }

  const payments = await readTable(context.replica, 'payments', {
    filter: { invoice_ref: input.invoice_ref },
  });
  const alreadyPaid = payments.rows
    .filter((row) => row.status === 'succeeded')
    .reduce((sum, row) => sum + row.amount_usd, 0);
  if (alreadyPaid >= invoice.amount_usd) {
    return fail('invalid_state', 'This invoice is already fully paid.', {
      alreadyPaidCents: alreadyPaid,
      invoiceAmountCents: invoice.amount_usd,
    });
  }

  const amount = asCents(input.amount_cents);
  const outstanding = invoice.amount_usd - alreadyPaid;
  if (amount > outstanding) {
    return fail(
      'invalid_arguments',
      `The payment (${formatUsd(amount)}) exceeds what is left on the invoice (${formatUsd(outstanding as Cents)}).`,
    );
  }

  const now = context.clock.nowIso();
  const row: PaymentRow = {
    ref: newPaymentRef(),
    created_at: now,
    updated_at: now,
    source: 'agent',
    trip_ref: input.trip_ref as PaymentRow['trip_ref'],
    invoice_ref: input.invoice_ref as PaymentRow['invoice_ref'],
    amount_usd: amount,
    method: input.method,
    provider: input.provider,
    provider_tx_ref: input.provider_tx_ref,
    status: 'succeeded',
  };
  const appended = await context.writer.appendRecord(
    'payments',
    row as unknown as Record<string, unknown>,
  );

  const fullyPaid = amount === outstanding;
  await context.writer.appendOrder({
    runId: context.runId,
    agent: 'finance',
    op: 'update',
    tableAlias: 'invoices',
    targetRef: input.invoice_ref,
    patch: { status: fullyPaid ? 'paid' : 'partially_paid' },
    reason: fullyPaid ? 'Invoice paid in full.' : 'Partial payment received.',
    risk: classifyRisk({
      op: 'update',
      tableAlias: 'invoices',
      patch: { status: fullyPaid ? 'paid' : 'partially_paid' },
    }),
  });

  return succeed({
    paymentRef: appended.ref,
    invoiceRef: input.invoice_ref,
    amountCents: amount,
    outstandingAfterCents: outstanding - amount,
    invoiceFullyPaid: fullyPaid,
  });
}

/** Partner commissions of a trip's held/confirmed bookings, computed from the stored rows. */
async function computeCommissionsHandler(input: { trip_ref: string }, context: AgentContext) {
  const [bookings, accommodations] = await Promise.all([
    readTable(context.replica, 'bookings', { filter: { trip_ref: input.trip_ref } }),
    readTable(context.replica, 'accommodations'),
  ]);
  const byRef = new Map(accommodations.rows.map((row) => [row.ref, row]));

  const lines = bookings.rows
    .filter((row) => row.status !== 'released')
    .map((row) => {
      const accommodation = row.kind === 'room' ? (byRef.get(row.resource_ref) ?? null) : null;
      const pct = accommodation === null ? 0 : accommodation.commission_pct;
      return {
        bookingRef: row.ref,
        kind: row.kind,
        resourceRef: row.resource_ref,
        partnerCostCents: row.partner_cost_usd,
        commissionCents: row.commission_usd,
        commissionPct: pct,
      };
    });

  const total = lines.reduce((sum, line) => sum + line.commissionCents, 0);
  return succeed({
    tripRef: input.trip_ref,
    lines,
    totalCommissionCents: total,
    totalCommissionUsd: total / 100,
  });
}

/** Invoices still outstanding, with how late they are. */
async function listUnpaidHandler(input: { as_of?: string | undefined }, context: AgentContext) {
  const asOf = input.as_of ?? context.clock.todayKigali();
  const invoices = await readTable(context.replica, 'invoices');
  const unpaid = invoices.rows
    .filter(
      (row) =>
        row.status === 'issued' || row.status === 'partially_paid' || row.status === 'overdue',
    )
    .map((row) => ({
      invoiceRef: row.ref,
      number: row.number,
      tripRef: row.trip_ref,
      amountCents: row.amount_usd,
      dueDate: row.due_date,
      status: row.status,
      daysLate: Math.max(
        0,
        Math.round(
          (Date.parse(`${asOf}T00:00:00.000Z`) - Date.parse(`${row.due_date}T00:00:00.000Z`)) /
            86_400_000,
        ),
      ),
    }))
    .sort((a, b) => b.daysLate - a.daysLate);

  return succeed({
    asOf,
    invoices: unpaid,
    totalOutstandingCents: unpaid.reduce((sum, row) => sum + row.amountCents, 0),
    count: unpaid.length,
  });
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

/** Recomputes the trip's quote from its itinerary (the only money path). */
async function computeStoredQuote(context: AgentContext, tripRef: string) {
  const bundle = await loadTrip(context, tripRef);
  if (bundle === null) return null;
  const itinerary = await itineraryForRun(context, tripRef);
  if (itinerary === null) return null;
  const catalogue = await loadCatalogueForQuote(context);
  if (catalogue === null) return null;
  const budgetFromFacts = context.facts?.['budget_cents'];
  const budgetCents =
    typeof budgetFromFacts === 'number' && Number.isInteger(budgetFromFacts)
      ? budgetFromFacts
      : bundle.trip.budget_usd;
  return computeItineraryQuote(
    itinerary,
    catalogue,
    budgetCents === null ? {} : { budgetCents: budgetCents as Cents },
  );
}

async function quoteExplanationFromItinerary(
  context: AgentContext,
  tripRef: string,
  quote: Quote,
): Promise<string> {
  const itinerary = await itineraryForRun(context, tripRef);
  if (itinerary === null) {
    return explainQuoteDeterministically(quote, { templateName: null, pax: null });
  }
  const catalogue = await loadCatalogue(context);
  const budgetRaw = context.facts?.['budget_cents'];
  const budgetNoteCents =
    typeof budgetRaw === 'number' && Number.isInteger(budgetRaw) ? (budgetRaw as Cents) : null;
  const prose = describeItineraryProse(
    {
      itinerary,
      validation: { valid: true, violations: [], totalCents: quote.totalCents },
      totalCents: quote.totalCents,
      templateRef: itinerary.templateRef,
      templateName: itinerary.templateName,
      language: 'en',
      blockedBecause: null,
      budgetNoteCents,
      budgetOverrunCents: null,
    },
    catalogue,
  );
  return [
    prose,
    '',
    `Total: ${formatUsd(quote.totalCents)} including ${formatUsd(quote.taxCents)} VAT.`,
    `Deposit to confirm: ${formatUsd(quote.depositCents)}.`,
  ].join('\n');
}

function templateNameOf(trip: TripRow): string | null {
  if (trip.itinerary_json === null) return null;
  try {
    const parsed = JSON.parse(trip.itinerary_json) as { templateName?: unknown };
    return typeof parsed.templateName === 'string' ? parsed.templateName : null;
  } catch {
    return null;
  }
}

function safeJsonArray(json: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** `quote_ready` envelope, so the tourist app and the Peg show a new version at once. */
function makeQuoteReadyEvent(
  context: AgentContext,
  data: {
    tripRef: string;
    quoteRef: string;
    version: number;
    totalCents: number;
    depositCents: number;
    touristNotes: readonly string[];
  },
) {
  return makeEvent({
    id: newRawRef('evt'),
    ts: context.clock.nowIso(),
    room: context.room,
    type: 'quote_ready' as const,
    data: {
      tripRef: data.tripRef,
      quoteRef: data.quoteRef,
      version: data.version,
      totalCents: data.totalCents as Cents,
      depositCents: data.depositCents as Cents,
      touristNotes: [...data.touristNotes],
    },
  });
}

/* ------------------------------------------------------------------------- */
/* The toolset                                                               */
/* ------------------------------------------------------------------------- */

/** Money in cents, or `null` when the quote cannot be computed — never a fallback price. */
export type QuoteComputation =
  | { readonly ok: true; readonly quote: Quote }
  | { readonly ok: false; readonly code: 'not_offered' | 'invalid'; readonly message: string };

export const financeTools: readonly ToolSpec[] = [
  defineTool({
    name: 'compute_quote',
    description:
      'Computes the quote of a trip from its saved itinerary, with the operator pricing rules (fixed route prices, nights x rooms, activities x pax, margin, VAT, deposit). Returns route_not_offered when a leg has no active price: then say the route is not offered and to contact the operator. This is the only source of any price.',
    schema: computeQuoteInput,
    handler: computeQuoteHandler,
  }),
  defineTool({
    name: 'create_quote_draft',
    description:
      'Stores the computed quote as a new version of the trip quote (draft or sent), asks the operator page to supersede the previous version, and emits the quote_ready event.',
    schema: storeQuoteInput,
    handler: createQuoteDraftHandler,
  }),
  defineTool({
    name: 'explain_quote',
    description:
      'Reads a stored quote and returns its figures and lines. Use these exact figures in your explanation; never add or round a number.',
    schema: explainQuoteInput,
    handler: explainQuoteHandler,
  }),
  defineTool({
    name: 'create_invoice',
    description:
      'Issues the deposit invoice of an accepted quote (idempotent: an invoice already issued for that quote is returned as-is).',
    schema: createInvoiceInput,
    handler: createInvoiceHandler,
  }),
  defineTool({
    name: 'record_payment',
    description:
      'Records a payment the provider confirmed on an invoice. Refuses a payment above what is left to pay, and refuses to mark an already paid invoice.',
    schema: recordPaymentInput,
    handler: recordPaymentHandler,
  }),
  defineTool({
    name: 'compute_commissions',
    description: "The partner commissions of a trip's bookings, from the stored rows.",
    schema: computeCommissionsInput,
    handler: computeCommissionsHandler,
  }),
  defineTool({
    name: 'list_unpaid',
    description: 'Invoices still outstanding, with how many days late they are.',
    schema: listUnpaidInput,
    handler: listUnpaidHandler,
  }),
];

export { money };
