/**
 * Operator Assistant entry point (prompt.md §10 agent 5, §10.3 the fallback for Workpeg AI).
 *
 * The three MVP commands are answered deterministically from the replica — this is a *fallback*
 * path, so it must work with no LLM at all. "who is free tomorrow", "remind unpaid invoices" and
 * "weekly report" are recognised from the operator's words by `commandOf`, then answered by the same
 * code the tools call.
 */
import { type Cents, formatUsd } from '@safarios/shared';
import { readTable } from '../../data/rows';
import { loadCatalogue } from '../../domain/catalogue';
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
import { commandOf, operatorAssistantTools } from './tools';

export interface OperatorAssistantOutput {
  readonly command: 'who_is_free' | 'remind_unpaid' | 'report' | 'unknown';
  readonly text: string;
  /** Structured payload for the Peg page that may render it (never money we did not sum). */
  readonly data: Readonly<Record<string, unknown>>;
  /** Always false: this agent drafts, it never sends. */
  readonly sent: boolean;
}

/* ------------------------------------------------------------------------- */
/* Deterministic answers                                                     */
/* ------------------------------------------------------------------------- */

/** Free resources on a date, from the live bookings. */
export async function whoIsFree(
  context: AgentContext,
  date: string,
): Promise<{ text: string; data: Record<string, unknown> }> {
  const catalogue = await loadCatalogue(context);
  const busy = new Set(
    catalogue.bookings
      .filter((booking) => booking.status !== 'released')
      .filter((booking) => booking.date_from <= date && booking.date_to >= date)
      .map((booking) => `${booking.kind}|${booking.resource_ref}`),
  );

  const vehicles = catalogue.vehicles
    .filter((row) => row.status === 'available' && !busy.has(`vehicle|${row.ref}`))
    .map((row) => ({ ref: row.ref, label: `${row.plate} ${row.model}` }));
  const drivers = catalogue.drivers
    .filter((row) => row.status === 'available' && !busy.has(`driver|${row.ref}`))
    .map((row) => ({ ref: row.ref, label: row.name }));
  const guides = catalogue.guides
    .filter((row) => row.status === 'available' && !busy.has(`guide|${row.ref}`))
    .map((row) => ({ ref: row.ref, label: row.name }));

  return {
    text: `Free on ${date}: ${String(vehicles.length)} vehicle(s), ${String(drivers.length)} driver(s), ${String(guides.length)} guide(s).`,
    data: { date, vehicles, drivers, guides },
  };
}

/** Drafts reminders — never sends. */
export async function draftUnpaid(
  context: AgentContext,
  asOf: string,
): Promise<{ text: string; data: Record<string, unknown> }> {
  const [invoices, trips, customers] = await Promise.all([
    readTable(context.replica, 'invoices'),
    readTable(context.replica, 'trips'),
    readTable(context.replica, 'customers'),
  ]);
  const tripByRef = new Map(trips.rows.map((row) => [row.ref, row]));
  const customerByRef = new Map(customers.rows.map((row) => [row.ref, row]));

  const overdue = invoices.rows
    .filter((row) => row.status !== 'paid' && row.status !== 'draft')
    .filter((row) => row.due_date <= asOf)
    .map((row) => {
      const trip = tripByRef.get(row.trip_ref);
      const name =
        (trip === undefined ? undefined : customerByRef.get(trip.customer_ref)?.name) ??
        'the customer';
      const daysLate = Math.max(
        0,
        Math.round(
          (Date.parse(`${asOf}T00:00:00.000Z`) - Date.parse(`${row.due_date}T00:00:00.000Z`)) /
            86_400_000,
        ),
      );
      return {
        invoiceRef: row.ref,
        number: row.number,
        customerName: name,
        amountCents: row.amount_usd,
        daysLate,
        draftReminder: `Hello ${name}, a friendly reminder for invoice ${row.number}: ${formatUsd(row.amount_usd as Cents)} is still outstanding (${String(daysLate)} day(s) past the due date). Thank you, Safari OS.`,
      };
    })
    .sort((a, b) => b.daysLate - a.daysLate);

  const total = overdue.reduce((sum, row) => sum + row.amountCents, 0);
  return {
    text:
      overdue.length === 0
        ? 'No overdue invoice. Nothing to remind.'
        : `${String(overdue.length)} overdue invoice(s), ${formatUsd(total as Cents)} outstanding. ${String(overdue.length)} draft reminder(s) prepared — nothing has been sent.`,
    data: { asOf, drafts: overdue, sent: false },
  };
}

/** The period report, with money summed in cents. */
export async function periodReport(
  context: AgentContext,
  period: 'today' | 'week' | 'month' | 'all',
): Promise<{ text: string; data: Record<string, unknown> }> {
  const [trips, invoices, payments, vehicles, bookings, incidents] = await Promise.all([
    readTable(context.replica, 'trips'),
    readTable(context.replica, 'invoices'),
    readTable(context.replica, 'payments'),
    readTable(context.replica, 'vehicles'),
    readTable(context.replica, 'bookings'),
    readTable(context.replica, 'incidents'),
  ]);

  const today = context.clock.todayKigali();
  const windowStart =
    period === 'today'
      ? today
      : period === 'week'
        ? addDays(today, -6)
        : period === 'month'
          ? addDays(today, -29)
          : null;
  const inWindow = (date: string | null): boolean =>
    windowStart === null || (date !== null && date >= windowStart);

  const tripsInWindow = trips.rows.filter((trip) => inWindow(trip.start_date));
  const revenueCents = payments.rows
    .filter((payment) => payment.status === 'succeeded')
    .filter(
      (payment) => windowStart === null || payment.created_at >= `${windowStart}T00:00:00.000Z`,
    )
    .reduce((sum, payment) => sum + payment.amount_usd, 0);
  const unpaidCents = invoices.rows
    .filter((invoice) => invoice.status !== 'paid' && invoice.status !== 'draft')
    .reduce((sum, invoice) => sum + invoice.amount_usd, 0);
  const busyVehicles = new Set(
    bookings.rows
      .filter((booking) => booking.status !== 'released' && booking.kind === 'vehicle')
      .map((booking) => booking.resource_ref),
  );
  const occupancyPct =
    vehicles.rows.length === 0
      ? 0
      : Math.min(100, Math.round((busyVehicles.size / vehicles.rows.length) * 1000) / 10);
  const openIncidents = incidents.rows.filter((incident) => incident.status !== 'resolved').length;

  const alerts: string[] = [];
  if (openIncidents > 0) alerts.push(`${String(openIncidents)} incident(s) still open.`);
  if (unpaidCents > 0) alerts.push(`${formatUsd(unpaidCents as Cents)} unpaid.`);

  return {
    text: `${String(tripsInWindow.length)} trip(s) starting in that period, ${formatUsd(
      revenueCents as Cents,
    )} collected, ${formatUsd(unpaidCents as Cents)} unpaid, fleet occupancy ${String(
      occupancyPct,
    )}%.${alerts.length === 0 ? '' : ` Alerts: ${alerts.join(' ')}`}`,
    data: {
      period,
      tripsCount: tripsInWindow.length,
      confirmedTrips: tripsInWindow.filter((trip) => trip.status === 'confirmed').length,
      revenueCents,
      unpaidCents,
      occupancyPct,
      alerts,
    },
  };
}

/** Answers an operator command without an LLM. */
export async function answerCommand(
  input: AgentRunInput,
  context: AgentContext,
): Promise<{ output: OperatorAssistantOutput; log: string[] }> {
  const command = commandOf(input.text);
  const today = context.clock.todayKigali();

  if (command === 'who_is_free') {
    const date = extractDate(input.text) ?? context.clock.todayKigali();
    const answer = await whoIsFree(context, date);
    return {
      output: { command, text: answer.text, data: answer.data, sent: false },
      log: [`answered who_is_free for ${date} from the replica bookings`],
    };
  }
  if (command === 'remind_unpaid') {
    const answer = await draftUnpaid(context, today);
    return {
      output: { command, text: answer.text, data: answer.data, sent: false },
      log: [
        `drafted ${String((answer.data['drafts'] as unknown[]).length)} reminder(s); nothing sent`,
      ],
    };
  }
  const answer = await periodReport(context, 'week');
  return {
    output: { command, text: answer.text, data: answer.data, sent: false },
    log: ['computed the weekly report from the replica (money summed in cents)'],
  };
}

/** `tomorrow`, `today`, `2026-12-05` (Kigali calendar). */
function extractDate(text: string): string | null {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text);
  if (iso !== null) return iso[1] ?? null;
  return null;
}

/** `tomorrow` needs the clock, so the deterministic path resolves it explicitly. */
export async function answerCommandWithClock(
  input: AgentRunInput,
  context: AgentContext,
): Promise<{ output: OperatorAssistantOutput; log: string[] }> {
  const lower = input.text.toLowerCase();
  if (/\btomorrow\b|\bdemain\b/.test(lower)) {
    const date = addDays(context.clock.todayKigali(), 1);
    const answer = await whoIsFree(context, date);
    return {
      output: { command: 'who_is_free', text: answer.text, data: answer.data, sent: false },
      log: [`answered who_is_free for tomorrow (${date})`],
    };
  }
  return answerCommand(input, context);
}

/* ------------------------------------------------------------------------- */
/* The agent                                                                 */
/* ------------------------------------------------------------------------- */

export interface OperatorAssistantAgent extends BoundAgent<OperatorAssistantOutput> {
  answer(
    input: AgentRunInput,
    context: AgentContext,
  ): Promise<{ output: OperatorAssistantOutput; log: string[] }>;
}

export function createOperatorAssistant(options: { llm: LlmRunner }): OperatorAssistantAgent {
  const definition: AgentDefinition<OperatorAssistantOutput> = {
    name: 'operator_assistant',
    promptSource,
    tools: operatorAssistantTools,
    fallback: async (input, context) => {
      const answered = await answerCommandWithClock(input, context);
      return { output: answered.output, log: answered.log, text: answered.output.text };
    },
  };

  const agent = createAgent({ definition, llm: options.llm });

  return {
    ...agent,
    answer: answerCommandWithClock,
    async run(input, context) {
      const result = await agent.run(input, context);
      if (!result.usedFallback) {
        // The model answered: the figures it used came from the tools, which are deterministic, so
        // its text is a faithful summary. Keep the command label for the caller.
        const command = commandOf(input.text);
        return {
          ...result,
          output: {
            command,
            text: result.text,
            data: { fromLlm: true, toolCalls: result.toolCalls.map((call) => call.tool) },
            sent: false,
          },
        };
      }

      const answered = await answerCommandWithClock(input, context);
      return {
        ...result,
        text: answered.output.text,
        output: answered.output,
        usedFallback: true,
        fallbackTrigger: result.fallbackTrigger ?? 'invalid_final_output',
        toolCalls: [
          ...result.toolCalls,
          {
            run_id: context.runId,
            agent: 'operator_assistant',
            tool: 'deterministic_fallback',
            input: { reason: 'the model did not answer the command' },
            output: { steps: answered.log },
            status: 'ok',
            duration_ms: 0,
            ts: context.clock.nowIso(),
          },
        ],
      };
    },
  };
}

export type { Cents };
