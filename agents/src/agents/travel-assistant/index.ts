/**
 * Travel Assistant entry point (prompt.md §10, agent 6).
 *
 * Read-only and tourist-facing. The fallback answers the five questions a tourist actually asks on
 * a trip ("what am I doing today", "who is my driver", "when do I leave", "how much is my trip",
 * "who do I call") from `get_today_schedule` / `get_trip` / `get_contacts`, with **no numbers other
 * than the ones those tools returned**.
 */
import { formatUsd } from '@safarios/shared';
import { readTable } from '../../data/rows';
import { loadTrip } from '../../domain/catalogue';
import type { AgentContext } from '../../ports';
import { kigaliDate, kigaliTime } from '../../time';
import {
  type AgentDefinition,
  type AgentRunInput,
  type BoundAgent,
  createAgent,
  type LlmRunner,
} from '../harness';
import { promptSource } from './prompt.generated';
import { travelAssistantTools } from './tools';

export interface TravelAssistantOutput {
  readonly answer: string;
  readonly language: string;
  readonly usedTools: readonly string[];
}

/** What the tourist asked, in the five shapes we answer deterministically. */
export type TouristIntent = 'today' | 'contacts' | 'trip' | 'price' | 'unknown';

export function intentOf(text: string): TouristIntent {
  const lower = text.toLowerCase();
  if (
    /(driver|guide|contact|phone|number|appeler|téléphone|joindre|chauffeur|conducteur|numéro)/.test(
      lower,
    )
  ) {
    return 'contacts';
  }
  if (/(price|cost|total|pay|budget|prix|coût|payer|combien)/.test(lower)) return 'price';
  if (
    /(today|tomorrow|programme|program|schedule|pickup|leave|départ|aujourd|demain|horaire)/.test(
      lower,
    )
  ) {
    return 'today';
  }
  if (/(trip|voyage|date|when|quand|itinerary|itinéraire)/.test(lower)) return 'trip';
  return 'unknown';
}

/** Language of the question, so the answer can be written in it. */
export function languageOf(text: string): string {
  const lower = ` ${text.toLowerCase()} `;
  if (/\b(bonjour|merci|où|quand|quel|mon|notre| chauffeur|guide)\b/.test(lower)) return 'fr';
  if (/\b(muraho|nde|iki|amahoro)\b/.test(lower)) return 'rw';
  if (/\b(hola|gracias|dónde|cuándo|conductor)\b/.test(lower)) return 'es';
  return 'en';
}

/** Answers a tourist question without an LLM. */
export async function answerTourist(
  input: AgentRunInput,
  context: AgentContext,
): Promise<{ output: TravelAssistantOutput; log: string[] }> {
  const log: string[] = [];
  const language = languageOf(input.text);
  const intent = intentOf(input.text);

  if (context.tripRef === null) {
    return {
      output: {
        answer: 'I cannot find your trip in this conversation. Please open your trip page again.',
        language,
        usedTools: [],
      },
      log: ['no trip ref in the context: nothing to read'],
    };
  }

  const bundle = await loadTrip(context, context.tripRef);
  if (bundle === null) {
    return {
      output: {
        answer: 'I cannot find your trip. Please contact the operator.',
        language,
        usedTools: [],
      },
      log: ['trip not found in the replica'],
    };
  }

  if (intent === 'contacts') {
    const [drivers, guides] = await Promise.all([
      readTable(context.replica, 'drivers'),
      readTable(context.replica, 'guides'),
    ]);
    const driverRef = bundle.steps.find((step) => step.driver_ref !== null)?.driver_ref ?? null;
    const guideRef = bundle.steps.find((step) => step.guide_ref !== null)?.guide_ref ?? null;
    const driver =
      driverRef === null ? null : (drivers.rows.find((row) => row.ref === driverRef) ?? null);
    const guide =
      guideRef === null ? null : (guides.rows.find((row) => row.ref === guideRef) ?? null);
    log.push('read the driver and guide of the trip');

    if (driver === null && guide === null) {
      return {
        output: {
          answer:
            'Your driver and guide will be confirmed before departure. The operator can be reached from your trip page.',
          language,
          usedTools: ['get_contacts'],
        },
        log,
      };
    }
    const parts: string[] = [];
    if (driver !== null) parts.push(`your driver is ${driver.name} (${driver.phone})`);
    if (guide !== null) parts.push(`your guide is ${guide.name} (${guide.phone})`);
    return {
      output: {
        answer: `${capitalise(parts.join(' and '))}.`,
        language,
        usedTools: ['get_contacts'],
      },
      log,
    };
  }

  if (intent === 'price') {
    const quote =
      bundle.trip.current_quote_ref === null
        ? null
        : (bundle.quotes.find((row) => row.ref === bundle.trip.current_quote_ref) ?? null);
    log.push('read the current quote of the trip');
    if (quote === null) {
      return {
        output: {
          answer: 'Your quote is not ready yet. The operator will send it shortly.',
          language,
          usedTools: ['get_trip'],
        },
        log,
      };
    }
    return {
      output: {
        answer: `Your trip totals ${formatUsd(quote.total_usd)}, with a deposit of ${formatUsd(quote.deposit_usd)}.`,
        language,
        usedTools: ['get_trip'],
      },
      log,
    };
  }

  if (intent === 'trip') {
    log.push('read the trip dates and status');
    return {
      output: {
        answer: `Your trip ${bundle.trip.title} runs from ${bundle.trip.start_date ?? 'a date to confirm'} to ${bundle.trip.end_date ?? 'a date to confirm'} for ${String(bundle.trip.pax)} traveller(s).`,
        language,
        usedTools: ['get_trip'],
      },
      log,
    };
  }

  /* Default: today's programme. */
  const today = context.clock.todayKigali();
  const steps = bundle.steps.filter(
    (step) => step.start_at !== null && kigaliDate(step.start_at) === today,
  );
  log.push(`read ${String(steps.length)} step(s) planned for ${today}`);
  if (steps.length === 0) {
    return {
      output: {
        answer: `Nothing is planned for today (${today}). Your next day's programme is on your trip page.`,
        language,
        usedTools: ['get_today_schedule'],
      },
      log,
    };
  }
  const lines = steps.map((step) => {
    const time = step.start_at === null ? '' : `${kigaliTime(step.start_at)} `;
    return `${time}${step.kind}`;
  });
  return {
    output: {
      answer: `Today (${today}): ${lines.join(', ')}.`,
      language,
      usedTools: ['get_today_schedule'],
    },
    log,
  };
}

function capitalise(value: string): string {
  return value.length === 0 ? value : `${value[0]?.toUpperCase() ?? ''}${value.slice(1)}`;
}

/* ------------------------------------------------------------------------- */
/* The agent                                                                 */
/* ------------------------------------------------------------------------- */

export interface TravelAssistantAgent extends BoundAgent<TravelAssistantOutput> {
  answer(
    input: AgentRunInput,
    context: AgentContext,
  ): Promise<{ output: TravelAssistantOutput; log: string[] }>;
}

export function createTravelAssistant(options: { llm: LlmRunner }): TravelAssistantAgent {
  const definition: AgentDefinition<TravelAssistantOutput> = {
    name: 'travel_assistant',
    promptSource,
    tools: travelAssistantTools,
    acceptText: (text) => text.trim().length > 0 && text.trim().length <= 1200,
    fallback: async (input, context) => {
      const answered = await answerTourist(input, context);
      return { output: answered.output, log: answered.log, text: answered.output.answer };
    },
  };

  const agent = createAgent({ definition, llm: options.llm });

  return {
    ...agent,
    answer: answerTourist,
    async run(input, context) {
      const result = await agent.run(input, context);
      if (!result.usedFallback) {
        return {
          ...result,
          output: {
            answer: result.text,
            language: languageOf(input.text),
            usedTools: result.toolCalls.map((call) => call.tool),
          },
        };
      }

      const answered = await answerTourist(input, context);
      return {
        ...result,
        text: answered.output.answer,
        output: answered.output,
        usedFallback: true,
        fallbackTrigger: result.fallbackTrigger ?? 'invalid_final_output',
        toolCalls: [
          ...result.toolCalls,
          {
            run_id: context.runId,
            agent: 'travel_assistant',
            tool: 'deterministic_fallback',
            input: { reason: 'the model did not answer the question' },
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
