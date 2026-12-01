/**
 * Finance agent entry point (prompt.md §10, agent 3; §10.1 deterministic fallback).
 *
 * The LLM path and the fallback produce the **same numbers by construction**: both call
 * `computeStoredQuote`, which is `shared/pricing` over the saved itinerary. The only difference is
 * the explanation — the model writes it on the happy path, `explainQuoteDeterministically` writes
 * it when the model is unavailable. That is the whole point of R7: the text can degrade, the money
 * cannot.
 */

import type { InvoiceRow, Itinerary, PaymentRow, QuoteRow } from '@safarios/shared';
import {
  type Cents,
  classifyRisk,
  formatUsd,
  newInvoiceRef,
  newPaymentRef,
  parseItinerary,
  readPricingSettings,
} from '@safarios/shared';
import { readTable } from '../../data/rows';
import { loadCatalogue, loadTrip } from '../../domain/catalogue';
import { describeItineraryProse } from '../planner';
import {
  computeItineraryQuote,
  explainQuoteDeterministically,
  type QuoteContext,
  routeNotOfferedMessage,
} from '../../domain/quote';
import type { AgentContext } from '../../ports';
import { addDays } from '../../time';
import {
  type AgentDefinition,
  type AgentRunInput,
  type BoundAgent,
  createAgent,
  type LlmRunner,
} from '../harness';
import { promptSource } from './prompt.generated';
import { financeTools, storeQuoteVersion } from './tools';

/** The structured result of a Finance run. */
export interface FinanceOutput {
  /** The quote, already stored as a new version when the run could store one. */
  readonly quoteRef: string | null;
  readonly version: number | null;
  readonly totalCents: Cents;
  readonly depositCents: Cents;
  readonly subtotalCents: Cents;
  readonly marginCents: Cents;
  readonly taxCents: Cents;
  readonly touristNotes: readonly string[];
  readonly explanation: string;
  /** Budget the quote was judged against, and how far it is over it (cents). */
  readonly budgetCents: Cents | null;
  readonly overByCents: Cents | null;
  /** Set when the itinerary could not be priced at all (missing route, no itinerary). */
  readonly blockedBecause: string | null;
  readonly lines: readonly {
    readonly kind: string;
    readonly label: string;
    readonly partnerCostCents: Cents;
    readonly detail: string;
    readonly touristNotes: readonly string[];
    readonly day: number | null;
  }[];
}

/** Loads the pricing inputs of a trip. */
async function quoteContextOf(context: AgentContext): Promise<QuoteContext> {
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

/** The itinerary this run should price — run fact first, then the trip row. */
async function itineraryOf(context: AgentContext, tripRef: string): Promise<Itinerary | null> {
  const { itineraryForRun } = await import('../../domain/itinerary-source');
  return itineraryForRun(context, tripRef);
}

/**
 * The Finance agent's deterministic path depends on **which** Finance step the orchestrator asked
 * for: it prices a trip, issues the deposit invoice of an accepted quote, or records a payment.
 * All three are pure code; none of them involves the model's arithmetic.
 */
export async function financeDeterministically(
  input: AgentRunInput,
  context: AgentContext,
): Promise<{ output: FinanceOutput; log: string[] }> {
  const stepKind = typeof input.facts?.['step_kind'] === 'string' ? input.facts['step_kind'] : null;

  if (stepKind === 'invoice_deposit') {
    return depositDeterministically(input, context);
  }
  if (stepKind === 'record_payment' || stepKind === 'note_payment_failure') {
    return recordPaymentDeterministically(input, context);
  }
  return quoteDeterministically(input, context);
}

/** Issues the deposit invoice of the trip's accepted quote, idempotently. */
async function depositDeterministically(
  input: AgentRunInput,
  context: AgentContext,
): Promise<{ output: FinanceOutput; log: string[] }> {
  const tripRef = context.tripRef;
  if (tripRef === null) {
    return { output: blockedFinance('no trip to invoice'), log: ['no trip in this run'] };
  }
  const bundle = await loadTrip(context, tripRef);
  if (bundle === null) {
    return { output: blockedFinance('unknown trip'), log: [`unknown trip ${tripRef}`] };
  }

  const requested =
    typeof input.facts?.['quote_ref'] === 'string' ? input.facts['quote_ref'] : null;
  const quote =
    requested === null
      ? currentQuoteRow(bundle)
      : (bundle.quotes.find((row) => row.ref === requested) ?? null);
  if (quote === null) {
    const message = 'this trip has no quote to invoice yet';
    return { output: blockedFinance(message), log: [message] };
  }

  const issued = await issueInvoice(context, {
    tripRef,
    quoteRef: quote.ref,
    amountCents: quote.deposit_usd,
  });
  const output = quoteOutputFromRow(quote, `Invoice ${issued.number} for the deposit.`);
  return {
    output: { ...output, invoiceRef: issued.invoiceRef } as FinanceOutput & { invoiceRef: string },
    log: [
      `issued invoice ${issued.number} for the ${String(quote.deposit_usd)} cents deposit${issued.deduplicated ? ' (already issued)' : ''}`,
    ],
  };
}

/** Records a confirmed payment, or notes a failure; never marks money as received by itself. */
async function recordPaymentDeterministically(
  input: AgentRunInput,
  context: AgentContext,
): Promise<{ output: FinanceOutput; log: string[] }> {
  const tripRef = context.tripRef;
  const facts = input.facts ?? {};
  const failed = facts['step_kind'] === 'note_payment_failure';

  if (tripRef === null) {
    return { output: blockedFinance('no trip'), log: ['no trip in this run'] };
  }
  const bundle = await loadTrip(context, tripRef);
  if (bundle === null)
    return { output: blockedFinance('unknown trip'), log: [`unknown trip ${tripRef}`] };

  const invoiceRef = typeof facts['invoice_ref'] === 'string' ? facts['invoice_ref'] : null;
  const invoice =
    invoiceRef === null
      ? (bundle.invoices.find(
          (row) => row.status === 'issued' || row.status === 'partially_paid',
        ) ?? null)
      : (bundle.invoices.find((row) => row.ref === invoiceRef) ?? null);

  if (failed) {
    const message = 'The payment failed; the trip stays accepted and the tourist can retry.';
    return {
      output: { ...blockedFinance(message), blockedBecause: null },
      log: [message],
    };
  }
  if (invoice === null) {
    const message = 'there is no open invoice to mark as paid';
    return { output: blockedFinance(message), log: [message] };
  }

  // A payment already recorded for that invoice means the step is a retry: report it, do nothing.
  const alreadyPaid = bundle.invoices.some(
    (row) => row.ref === invoice.ref && row.status === 'paid',
  );
  const quote = bundle.quotes.find((row) => row.ref === invoice.quote_ref) ?? null;
  const base =
    quote === null
      ? outputFromInvoice(invoice)
      : quoteOutputFromRow(quote, `Payment recorded on invoice ${invoice.number}.`);

  if (alreadyPaid) {
    return {
      output: { ...base, paymentRef: null } as FinanceOutput,
      log: [`invoice ${invoice.number} is already paid: nothing recorded`],
    };
  }

  const now = context.clock.nowIso();
  const paymentRef = newPaymentRef();
  const row: PaymentRow = {
    ref: paymentRef,
    created_at: now,
    updated_at: now,
    source: 'agent',
    trip_ref: tripRef as PaymentRow['trip_ref'],
    invoice_ref: invoice.ref as PaymentRow['invoice_ref'],
    amount_usd: invoice.amount_usd,
    method: (typeof facts['method'] === 'string'
      ? facts['method']
      : 'card') as PaymentRow['method'],
    provider: (typeof facts['provider'] === 'string'
      ? facts['provider']
      : 'simulator') as PaymentRow['provider'],
    provider_tx_ref:
      typeof facts['provider_tx_ref'] === 'string' ? facts['provider_tx_ref'] : 'SIM-DEMO',
    status: 'succeeded',
  };
  await context.writer.appendRecord('payments', row as unknown as Record<string, unknown>);
  await context.writer.appendOrder({
    runId: context.runId,
    agent: 'finance',
    op: 'update',
    tableAlias: 'invoices',
    targetRef: invoice.ref,
    patch: { status: 'paid' },
    reason: `Payment ${paymentRef} received in full.`,
    risk: classifyRisk({ op: 'update', tableAlias: 'invoices', patch: { status: 'paid' } }),
  });

  return {
    output: { ...base, paymentRef } as FinanceOutput,
    log: [
      `recorded payment ${paymentRef} on invoice ${invoice.number}, and asked the operator page to mark it paid`,
    ],
  };
}

/**
 * Computes and explains the quote of a trip **without an LLM**, and stores it as a new quote
 * version — the deterministic core of the Finance agent, and its fallback.
 *
 * Storing is not a side effect of the LLM path: a fallback run must leave exactly the same state
 * behind (a `quotes` row, the previous versions superseded, a `quote_ready` event), otherwise the
 * demo would "work" while showing the tourist no quote at all.
 */
export async function quoteDeterministically(
  input: AgentRunInput,
  context: AgentContext,
): Promise<{ output: FinanceOutput; log: string[] }> {
  const log: string[] = [];
  const tripRef = context.tripRef;
  if (tripRef === null) {
    return {
      output: blockedFinance('no trip to price'),
      log: ['no trip in this run: Finance has nothing to price'],
    };
  }

  const itinerary = await itineraryOf(context, tripRef);
  if (itinerary === null) {
    return {
      output: blockedFinance('this trip has no valid itinerary yet'),
      log: ['no valid itinerary on the trip: the Planner must run first'],
    };
  }

  /** The budget the run was told about, else the one stored on the trip. */
  const statedBudget = readBudgetFact(input) ?? (await tripBudget(context, tripRef));
  const quoteContext = await quoteContextOf(context);
  const result = computeItineraryQuote(
    itinerary,
    quoteContext,
    statedBudget === null ? {} : { budgetCents: statedBudget },
  );

  if (!result.ok) {
    const message = routeNotOfferedMessage(result.route);
    log.push(
      `route not offered: ${result.route.from} → ${result.route.to} (${result.route.why}); no price computed`,
    );
    return {
      output: {
        ...blockedFinance(message),
        blockedBecause: message,
      },
      log,
    };
  }

  const quote = result.quote;
  const catalogue = await loadCatalogue(context);
  const budgetNoteCents = statedBudget;
  const explanation = [
    describeItineraryProse(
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
    ),
    '',
    `Total: ${formatUsd(quote.totalCents)} including ${formatUsd(quote.taxCents)} VAT.`,
    `Deposit to confirm: ${formatUsd(quote.depositCents)}.`,
  ].join('\n');
  log.push(
    `computed quote with shared/pricing: total ${String(quote.totalCents)} cents, deposit ${String(quote.depositCents)} cents`,
    `wrote the explanation from the quote lines (no number added)`,
  );

  // Store the version, exactly as the `create_quote_draft` tool does on the LLM path.
  const stored = await storeQuoteVersion(context, {
    tripRef,
    quote,
    explanation,
    status: 'sent',
    supersedePrevious: true,
  });
  log.push(
    `stored quote version ${String(stored.version)} and asked the operator page to supersede the previous one`,
  );

  return {
    output: {
      quoteRef: stored.quoteRef,
      version: stored.version,
      totalCents: quote.totalCents,
      depositCents: quote.depositCents,
      subtotalCents: quote.subtotalCents,
      marginCents: quote.marginCents,
      taxCents: quote.taxCents,
      touristNotes: quote.touristNotes,
      explanation,
      budgetCents: quote.budget === null ? null : quote.budget.budgetCents,
      overByCents:
        quote.budget === null || quote.budget.withinBudget ? null : quote.budget.overByCents,
      blockedBecause: null,
      lines: quote.lines.map((line) => ({
        kind: line.kind,
        label: line.label,
        partnerCostCents: line.partnerCostCents,
        detail: line.detail,
        touristNotes: line.touristNotes,
        day: line.day ?? null,
      })),
    },
    log,
  };
}

/** The trip's current quote row, by ref then by version. */
function currentQuoteRow(bundle: {
  readonly trip: { readonly current_quote_ref: string | null };
  readonly quotes: readonly QuoteRow[];
}): QuoteRow | null {
  if (bundle.trip.current_quote_ref !== null) {
    const byRef = bundle.quotes.find((row) => row.ref === bundle.trip.current_quote_ref);
    if (byRef !== undefined) return byRef;
  }
  return [...bundle.quotes].sort((a, b) => b.version - a.version)[0] ?? null;
}

/** A `FinanceOutput` built from a stored quote row (never recomputed, never re-derived). */
function quoteOutputFromRow(row: QuoteRow, explanation: string): FinanceOutput {
  return {
    quoteRef: row.ref,
    version: row.version,
    totalCents: row.total_usd,
    depositCents: row.deposit_usd,
    subtotalCents: row.subtotal_usd,
    marginCents: row.margin_usd,
    taxCents: row.tax_usd,
    touristNotes: safeNotes(row.tourist_notes_json),
    explanation: row.explanation ?? explanation,
    budgetCents: null,
    overByCents: null,
    blockedBecause: null,
    lines: [],
  };
}

/** A `FinanceOutput` when only the invoice is known (the quote row is gone or unreadable). */
function outputFromInvoice(invoice: InvoiceRow): FinanceOutput {
  return {
    quoteRef: invoice.quote_ref,
    version: null,
    totalCents: invoice.amount_usd,
    depositCents: invoice.amount_usd,
    subtotalCents: 0 as Cents,
    marginCents: 0 as Cents,
    taxCents: 0 as Cents,
    touristNotes: [],
    explanation: `Invoice ${invoice.number}.`,
    budgetCents: null,
    overByCents: null,
    blockedBecause: null,
    lines: [],
  };
}

function safeNotes(json: string | null): string[] {
  if (json === null) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed)
      ? parsed.filter((note): note is string => typeof note === 'string')
      : [];
  } catch {
    return [];
  }
}

/** Issues an invoice for a quote, idempotently (the tool and the fallback share this). */
async function issueInvoice(
  context: AgentContext,
  input: { readonly tripRef: string; readonly quoteRef: string; readonly amountCents: Cents },
): Promise<{ invoiceRef: string; number: string; deduplicated: boolean }> {
  const existing = (
    await readTable(context.replica, 'invoices', { filter: { quote_ref: input.quoteRef } })
  ).rows.find((row) => row.trip_ref === input.tripRef && row.status !== 'draft');
  if (existing !== undefined) {
    return { invoiceRef: existing.ref, number: existing.number, deduplicated: true };
  }

  const invoices = await readTable(context.replica, 'invoices');
  const year = context.clock.todayKigali().slice(0, 4);
  const highest = invoices.rows.reduce((max, row) => {
    const match = /^INV-(\d{4})-(\d{1,6})$/.exec(row.number);
    return match === null ? max : Math.max(max, Number(match[2]));
  }, 0);
  const number = `INV-${year}-${String(highest + 1).padStart(4, '0')}`;
  const now = context.clock.nowIso();
  const row: InvoiceRow = {
    ref: newInvoiceRef(),
    created_at: now,
    updated_at: now,
    source: 'agent',
    trip_ref: input.tripRef as InvoiceRow['trip_ref'],
    quote_ref: input.quoteRef as InvoiceRow['quote_ref'],
    number,
    amount_usd: input.amountCents,
    due_date: addDays(context.clock.todayKigali(), 14),
    status: 'issued',
  };
  await context.writer.appendRecord('invoices', row as unknown as Record<string, unknown>);
  return { invoiceRef: row.ref, number, deduplicated: false };
}

function blockedFinance(message: string): FinanceOutput {
  return {
    quoteRef: null,
    version: null,
    totalCents: 0 as Cents,
    depositCents: 0 as Cents,
    subtotalCents: 0 as Cents,
    marginCents: 0 as Cents,
    taxCents: 0 as Cents,
    touristNotes: [],
    explanation: message,
    budgetCents: null,
    overByCents: null,
    blockedBecause: message,
    lines: [],
  };
}

/** Reads `budget_cents` off the run facts, when the orchestrator passed one. */
function readBudgetFact(input: AgentRunInput): Cents | null {
  const raw = input.facts?.['budget_cents'];
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? (raw as Cents) : null;
}

/** The budget stored on the trip row. */
async function tripBudget(context: AgentContext, tripRef: string): Promise<Cents | null> {
  const bundle = await loadTrip(context, tripRef);
  return bundle?.trip.budget_usd ?? null;
}

/** The text a tourist reads for a quote. */
export function describeQuote(output: FinanceOutput): string {
  if (output.blockedBecause !== null) return output.blockedBecause;
  const lines = [
    output.explanation,
    '',
    `Total: ${formatUsd(output.totalCents)} including ${formatUsd(output.taxCents)} VAT.`,
    `Deposit to confirm: ${formatUsd(output.depositCents)}.`,
  ];
  if (output.touristNotes.length > 0) {
    lines.push('', 'Good to know:', ...output.touristNotes.map((note) => `- ${note}`));
  }
  return lines.join('\n');
}

/** Reads the stored quote back out of the tool log — the only trustworthy source of the figures. */
export function financeOutputFromToolCalls(
  toolCalls: readonly {
    readonly tool: string;
    readonly status: string;
    readonly output: unknown;
  }[],
): FinanceOutput | null {
  for (let index = toolCalls.length - 1; index >= 0; index -= 1) {
    const call = toolCalls[index];
    if (call === undefined || call.status !== 'ok') continue;
    if (call.tool !== 'compute_quote' && call.tool !== 'create_quote_draft') continue;

    const envelope = call.output as { ok?: boolean; output?: Record<string, unknown> } | null;
    if (envelope?.ok !== true || envelope.output === undefined) continue;
    const payload = envelope.output;

    const total = payload['totalCents'];
    const deposit = payload['depositCents'];
    if (typeof total !== 'number' || typeof deposit !== 'number') continue;

    const quoteRef = typeof payload['quoteRef'] === 'string' ? payload['quoteRef'] : null;
    const version = typeof payload['version'] === 'number' ? payload['version'] : null;
    const explanation = typeof payload['explanation'] === 'string' ? payload['explanation'] : '';
    const touristNotes = Array.isArray(payload['touristNotes'])
      ? payload['touristNotes'].filter((note): note is string => typeof note === 'string')
      : [];

    return {
      quoteRef,
      version,
      totalCents: total as Cents,
      depositCents: deposit as Cents,
      subtotalCents: (typeof payload['subtotalCents'] === 'number'
        ? payload['subtotalCents']
        : 0) as Cents,
      marginCents: (typeof payload['marginCents'] === 'number'
        ? payload['marginCents']
        : 0) as Cents,
      taxCents: (typeof payload['taxCents'] === 'number' ? payload['taxCents'] : 0) as Cents,
      touristNotes,
      explanation,
      budgetCents: null,
      overByCents: null,
      blockedBecause: null,
      lines: [],
    };
  }
  return null;
}

/* ------------------------------------------------------------------------- */
/* The agent                                                                 */
/* ------------------------------------------------------------------------- */

export interface FinanceAgent extends BoundAgent<FinanceOutput> {
  /** The deterministic quote, for tests, the demo and the smoke script. */
  quote(
    input: AgentRunInput,
    context: AgentContext,
  ): Promise<{ output: FinanceOutput; log: string[] }>;
  /** The step-aware deterministic path (price, invoice or record a payment). */
  runAny(
    input: AgentRunInput,
    context: AgentContext,
  ): Promise<{ output: FinanceOutput; log: string[] }>;
}

export function createFinance(options: { llm: LlmRunner }): FinanceAgent {
  const definition: AgentDefinition<FinanceOutput> = {
    name: 'finance',
    promptSource,
    tools: financeTools,
    fallback: async (input, context) => {
      const quoted = await financeDeterministically(input, context);
      return { output: quoted.output, log: quoted.log, text: describeQuote(quoted.output) };
    },
  };

  const agent = createAgent({ definition, llm: options.llm });

  return {
    ...agent,
    quote: quoteDeterministically,
    runAny: financeDeterministically,
    async run(input, context) {
      const stepKind =
        typeof input.facts?.['step_kind'] === 'string' ? input.facts['step_kind'] : null;

      // Invoicing and payment recording are **not** LLM work: the figure is the deposit already
      // stored on the quote, and the amount paid is what the provider confirmed. Running them
      // through the model could only introduce a chance of a wrong number, so they take the
      // deterministic path directly (R7). The model's job there is the prose, which the
      // deterministic description already writes from the stored rows.
      if (
        stepKind === 'invoice_deposit' ||
        stepKind === 'record_payment' ||
        stepKind === 'note_payment_failure'
      ) {
        const resolved = await financeDeterministically(input, context);
        return {
          status: 'ok',
          text: describeQuote(resolved.output),
          output: resolved.output,
          usedFallback: false,
          fallbackTrigger: null,
          iterations: 0,
          llmCalls: 0,
          usedFallbackModel: false,
          toolCalls: [
            {
              run_id: context.runId,
              agent: 'finance',
              tool: stepKind === 'invoice_deposit' ? 'create_invoice' : 'record_payment',
              input: { step_kind: stepKind },
              output: { steps: resolved.log },
              status: 'ok',
              duration_ms: 0,
              ts: context.clock.nowIso(),
            },
          ],
          messages: [],
          promptVersion: agent.promptVersion,
          failure: null,
        };
      }

      const result = await agent.run(input, context);
      if (result.usedFallback) return result;

      // The LLM answered: read the numbers **back from its tool calls**, never from its prose.
      const fromTools = financeOutputFromToolCalls(result.toolCalls);
      if (fromTools !== null) return { ...result, output: fromTools };

      // It answered without ever pricing anything: the numbers still have to come from code, so
      // the deterministic path runs and its explanation replaces the model's text (§10.1, R7).
      const quoted = await financeDeterministically(input, context);
      return {
        ...result,
        text: describeQuote(quoted.output),
        output: quoted.output,
        usedFallback: true,
        fallbackTrigger: result.fallbackTrigger ?? 'invalid_final_output',
        toolCalls: [
          ...result.toolCalls,
          {
            run_id: context.runId,
            agent: 'finance',
            tool: 'deterministic_fallback',
            input: { reason: 'the model did not run compute_quote' },
            output: { steps: quoted.log },
            status: 'ok',
            duration_ms: 0,
            ts: context.clock.nowIso(),
          },
        ],
      };
    },
  };
}
