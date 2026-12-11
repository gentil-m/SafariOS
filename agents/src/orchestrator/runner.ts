/**
 * The orchestrator runner: turns one `NextStepCommand` into one agent run and one `StepOutcome`
 * (prompt.md §4, §10.1).
 *
 * This is the piece the backend's `OrchestratorDO` needs in place of `StubAgentRunner`. Every method
 * is awaited by one alarm tick, so a step either finishes within the LLM budget (45 s + 1 retry) or
 * reports a failure the state machine can act on — never a half-applied run.
 *
 * The run's *effects* are returned, not performed: the DO owns notifications, trip status and
 * realtime, because those are platform concerns and this package stays pure TypeScript.
 */

import { type BookerOutput, createBooker } from '../agents/booker';
import { createFinance, type FinanceOutput } from '../agents/finance';
import type { AgentRunInput, AgentRunResult, BoundAgent, LlmRunner } from '../agents/harness';
import {
  createOperatorAssistant,
  type OperatorAssistantOutput,
} from '../agents/operator-assistant';
import { createPlanner, type PlannerOutput } from '../agents/planner';
import { createTravelAssistant, type TravelAssistantOutput } from '../agents/travel-assistant';
import { createTripMonitor, type MonitorOutput } from '../agents/trip-monitor';
import type { AgentContext } from '../ports';
import type { AgentName } from './routing';
import { route } from './routing';
import {
  applyStep,
  type NextStepCommand,
  type RunEffect,
  type RunState,
  type StepOutcome,
} from './state-machine';

/** The agents a runner can dispatch to, keyed by their canonical (snake_case) name. */
export interface AgentSet {
  readonly planner: BoundAgent<PlannerOutput>;
  readonly finance: BoundAgent<FinanceOutput>;
  readonly booker: BoundAgent<BookerOutput>;
  readonly trip_monitor: BoundAgent<MonitorOutput>;
  readonly operator_assistant: BoundAgent<OperatorAssistantOutput>;
  readonly travel_assistant: BoundAgent<TravelAssistantOutput>;
}

/** Builds the six agents from one LLM client (the Worker does this once per request). */
export function createAgents(llm: LlmRunner): AgentSet {
  return {
    planner: createPlanner({ llm }),
    finance: createFinance({ llm }),
    booker: createBooker({ llm }),
    trip_monitor: createTripMonitor({ llm }),
    operator_assistant: createOperatorAssistant({ llm }),
    travel_assistant: createTravelAssistant({ llm }),
  };
}

/** Dispatches one agent by its canonical name. */
export function agentFor(agents: AgentSet, name: AgentName): BoundAgent<unknown> {
  return agents[name] as BoundAgent<unknown>;
}

/* ------------------------------------------------------------------------- */
/* Step execution                                                            */
/* ------------------------------------------------------------------------- */

export interface StepRunResult {
  readonly state: RunState;
  readonly outcome: StepOutcome;
  /** Tool calls the DO logs and broadcasts (§10.2). */
  readonly toolCalls: AgentRunResult<unknown>['toolCalls'];
  /** Present when the step produced a text for the user. */
  readonly text: string | null;
}

/**
 * Runs one step of a run. `command` is what `nextStep(state)` returned.
 *
 * A `wait`/`done` command is not executed here — the caller handles those without an agent. This
 * function is only for `run_step`, so a stray call cannot silently skip work.
 */
export async function runStep(
  state: RunState,
  command: Extract<NextStepCommand, { kind: 'run_step' }>,
  deps: {
    readonly agents: AgentSet;
    readonly context: AgentContext;
    readonly now: () => string;
    readonly signal?: AbortSignal;
  },
): Promise<StepRunResult> {
  const agent = agentFor(deps.agents, command.step.agent);
  const input: AgentRunInput = {
    text: command.inputText,
    facts: command.facts,
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
    ...(historyOf(state) === null
      ? {}
      : { history: historyOf(state) as NonNullable<AgentRunInput['history']> }),
  };

  // The run owns its trip and its resolved facts; a context handed to the DO is per-instance, so
  // the step's view is derived here rather than assumed. Without this a Finance step would price
  // "no trip" while the run clearly had one.
  const context: AgentContext = {
    ...deps.context,
    runId: state.runId,
    tripRef: state.tripRef,
    room: state.tripRef === null ? 'operator' : `trip:${state.tripRef}`,
    facts: { ...deps.context.facts, ...state.facts },
  };

  const result = await agent.run(input, context);
  const outcome = outcomeOf(command.step.kind, result);
  const nextState = applyStep(state, command, outcome, deps.now());

  return { state: nextState, outcome, toolCalls: result.toolCalls, text: result.text };
}

/** The conversation so far, rebuilt from the event payload when the host supplies it. */
function historyOf(state: RunState): AgentRunInput['history'] | null {
  const raw = state.event.payload['history'];
  if (!Array.isArray(raw)) return null;
  const history: { role: 'user' | 'assistant'; content: string }[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as { role?: unknown; content?: unknown };
    if (record.role !== 'user' && record.role !== 'assistant') continue;
    if (typeof record.content !== 'string') continue;
    history.push({ role: record.role, content: record.content });
  }
  return history.length === 0 ? null : history;
}

/**
 * Turns an agent result into a `StepOutcome`.
 *
 * This is where the routing table's semantics live: a Planner that could not validate an itinerary
 * **halts** the run (so Finance is never asked to price something that does not exist), and a
 * Finance run that hits `route_not_offered` halts too (R8).
 */
export function outcomeOf(
  kind: Extract<NextStepCommand, { kind: 'run_step' }>['step']['kind'],
  result: AgentRunResult<unknown>,
): StepOutcome {
  const usedFallback = result.usedFallback;
  const base = { usedFallback } as const;

  if (result.status === 'failed' || result.output === null) {
    return {
      ...base,
      status: 'failed',
      message: result.failure?.message ?? 'The agent produced no usable output.',
      halt: { reason: result.failure?.message ?? 'The agent failed and had no fallback.' },
    };
  }

  switch (kind) {
    case 'plan': {
      const output = result.output as PlannerOutput;
      if (output.blockedBecause !== null) {
        return {
          ...base,
          status: 'failed',
          message: output.blockedBecause,
          halt: { reason: output.blockedBecause },
        };
      }
      return {
        ...base,
        status: 'ok',
        message: null,
        carry: {
          itineraryJson: JSON.stringify(output.itinerary),
          templateRef: output.templateRef,
          language: output.language,
          text: result.text,
        },
      };
    }
    case 'quote': {
      const output = result.output as FinanceOutput;
      if (output.blockedBecause !== null) {
        return {
          ...base,
          status: 'failed',
          message: output.blockedBecause,
          halt: { reason: output.blockedBecause },
        };
      }
      return {
        ...base,
        status: 'ok',
        message: null,
        carry: {
          quoteRef: output.quoteRef,
          quoteVersion: output.version,
          quoteTotalCents: output.totalCents,
          depositCents: output.depositCents,
          text: result.text,
        },
      };
    }
    case 'invoice_deposit': {
      const output = result.output as (FinanceOutput & { invoiceRef?: string | null }) | null;
      if (output === null || output.blockedBecause !== null) {
        const reason = output?.blockedBecause ?? 'the deposit invoice could not be issued';
        return { ...base, status: 'failed', message: reason, halt: { reason } };
      }
      return {
        ...base,
        status: 'ok',
        message: null,
        carry: { invoiceRef: output.invoiceRef ?? null, text: result.text },
      };
    }
    case 'record_payment': {
      const output = result.output as (FinanceOutput & { paymentRef?: string | null }) | null;
      if (output === null || output.blockedBecause !== null) {
        const reason = output?.blockedBecause ?? 'the payment could not be recorded';
        return { ...base, status: 'failed', message: reason, halt: { reason } };
      }
      return {
        ...base,
        status: 'ok',
        message: null,
        carry: { paymentRef: output.paymentRef ?? null, text: result.text },
      };
    }
    case 'book': {
      const output = result.output as BookerOutput;
      return {
        ...base,
        status: output.refusedCount > 0 && output.heldCount === 0 ? 'ok' : 'ok',
        message: output.escalations.length === 0 ? null : output.escalations.join(' '),
        carry: { bookedCount: output.heldCount, text: result.text },
      };
    }
    case 'monitor': {
      const output = result.output as MonitorOutput;
      return {
        ...base,
        status: 'ok',
        message: output.summary,
        carry: { incidentRef: output.incidentRef, text: result.text },
      };
    }
    case 'assistant':
    case 'travel_answer':
    case 'note_payment_failure':
    case 'record_order_result':
      return {
        ...base,
        status: 'ok',
        message: null,
        carry: { text: result.text },
      };
  }
}

/* ------------------------------------------------------------------------- */
/* The port the DO implements                                                */
/* ------------------------------------------------------------------------- */

/**
 * The shape `backend/src/orchestrator/stub-runner.ts` occupies today. Implement this and the
 * `OrchestratorDO` drives real agents with no change to its own code.
 */
export interface OrchestratorStepRunner {
  readonly name: string;
  /** The trigger → first agent mapping (§10.1). */
  route(trigger: RunState['event']['trigger']): string;
  /** One step. The DO persists `state` and performs `effects` when the run is done. */
  nextStep(input: {
    readonly state: RunState;
    readonly context: AgentContext;
    readonly now: () => string;
    readonly agents: AgentSet;
    readonly signal?: AbortSignal;
  }): Promise<{
    readonly state: RunState;
    readonly effects: readonly RunEffect[];
    readonly toolCalls: AgentRunResult<unknown>['toolCalls'];
    readonly done: boolean;
  }>;
}

/**
 * The real runner. `nextStep` executes at most one agent and returns the updated state; the DO calls
 * it again from its alarm until `done` is true. Nothing here blocks longer than one LLM budget.
 */
export function createStepRunner(): OrchestratorStepRunner {
  return {
    name: 'safarios-agents',
    route(trigger) {
      const first = route(trigger).steps[0];
      return first === undefined ? 'planner' : first.agent;
    },
    async nextStep(input) {
      const { nextStep, effectsOf } = await import('./state-machine');
      const command = nextStep(input.state);

      if (command.kind === 'done') {
        return {
          state: input.state,
          effects: command.effects,
          toolCalls: [],
          done: true,
        };
      }
      if (command.kind === 'wait') {
        return {
          state: {
            ...input.state,
            status: 'waiting',
            message: command.reason,
            updatedAt: input.now(),
          },
          effects: [],
          toolCalls: [],
          done: true,
        };
      }

      const executed = await runStep(input.state, command, {
        agents: input.agents,
        context: input.context,
        now: input.now,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      return {
        state: executed.state,
        effects: executed.state.status === 'succeeded' ? effectsOf(executed.state) : [],
        toolCalls: executed.toolCalls,
        done: executed.state.status === 'succeeded' || executed.state.status === 'failed',
      };
    },
  };
}
