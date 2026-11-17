/**
 * The real agent runner — what replaces `StubAgentRunner` in production (prompt.md §4, §10.1).
 *
 * The division of labour, which is the whole point of the seam:
 *  - **`agents/` owns the work**: the prompts, the tools, the deterministic fallbacks, and the run
 *    state machine (`nextStep` → one agent → `applyStep`). All of it pure TypeScript.
 *  - **this DO owns the platform**: persistence, idempotency per event id, one step per alarm, the
 *    45 s timeout with one retry, and the side effects (notifications, trip status, realtime).
 *
 * So this runner is thin on purpose: it keeps the agents' serialisable `RunState` inside the DO's
 * `scratch` column, asks `createStepRunner()` for one step, and translates the result into the
 * `StepOutcome` shape the DO already persists and acts on. It adds exactly two things the agents
 * cannot know:
 *
 *  1. **facts resolution** before the first step (`resolveRunFacts`), so a monitor run knows which
 *     incident it is about and a quote step knows the itinerary the Planner just produced;
 *  2. **conversation history** for a revision, read from the trip's own `channel_messages` rather
 *     than trusting the caller to resend it.
 *
 * Nothing here decides a number, a price or an availability: those come from the tool handlers.
 */
import {
  type AgentContext,
  type AgentRunResult,
  type RunState as AgentRunState,
  type AgentSet,
  type AgentTemplate,
  route as agentRoute,
  type Clock,
  createRunState,
  type EventBus,
  type effectsOf,
  type Logger,
  type OrchestratorStepRunner,
  parseRunState,
  type ReplicaReader,
  resolveRunFacts,
  type StepKind,
  serialiseRunState,
  type WorkpegWriter,
} from '@safarios/agents';
import { type CreateOrderInput, newRawRef, type TripRow } from '@safarios/shared';
import type { OrchestratorClient } from '../do/orchestrator';
import type { Env } from '../env';
import { parseRow } from '../lib/rows';
import { nowIso } from '../lib/time';
import type {
  AgentName,
  AgentRunner,
  NextStepInput,
  OrchestratorTrigger,
  RunnerEffect,
  RunnerToolCall,
  RunState,
  StepOutcome,
} from '../orchestrator/port';
import type { ReplicaClient } from '../services/replica-client';

/** The DO's `scratch` key holding the agents' run state (plain JSON, as the DO stores it). */
const AGENT_STATE_KEY = 'agent_state';
/** The key holding the facts resolved for this run, so they survive an alarm boundary. */
const AGENT_FACTS_KEY = 'agent_facts';

export interface RealAgentRunnerDeps {
  readonly agents: AgentSet;
  /** Everything an agent's tool handlers may touch, already wired to the real services. */
  readonly context: Omit<AgentContext, 'runId' | 'tripRef' | 'room' | 'facts'>;
  readonly templates: readonly AgentTemplate[];
  readonly replica: ReplicaClient;
  readonly logger: Logger;
  /** `agent_orders` writer, so `set_trip_status` becomes an order rather than an in-place edit. */
  readonly orders: (input: CreateOrderInput) => Promise<{ ref: string }>;
  /** The step runner from `agents/` (injected so a test can substitute one). */
  readonly stepRunner?: OrchestratorStepRunner;
}

export class RealAgentRunner implements AgentRunner {
  readonly name = 'safarios-agents';

  private readonly deps: RealAgentRunnerDeps;
  private readonly stepRunner: OrchestratorStepRunner;

  constructor(deps: RealAgentRunnerDeps) {
    this.deps = deps;
    this.stepRunner = deps.stepRunner ?? createDefaultStepRunner();
  }

  route(trigger: OrchestratorTrigger): AgentName {
    // One source of truth for the routing table: `agents/orchestrator/routing.ts`. The backend's
    // trigger union is structurally identical (a test pins that), so no cast is needed.
    const plan = agentRoute(trigger);
    const first = plan.steps[0];
    return first === undefined ? 'planner' : first.agent;
  }

  async nextStep(input: NextStepInput): Promise<StepOutcome> {
    const state = await this.agentStateOf(input.state);

    const result = await this.stepRunner.nextStep({
      state,
      context: this.contextFor(state),
      now: input.now === undefined ? () => nowIso() : () => new Date(input.now()).toISOString(),
      agents: this.deps.agents,
    });

    const toolCalls = result.toolCalls.map(toRunnerToolCall);
    const iterations = countIterations(result.toolCalls);
    const scratch: Record<string, unknown> = {
      ...input.state.scratch,
      [AGENT_STATE_KEY]: serialiseRunState(result.state),
      [AGENT_FACTS_KEY]: result.state.facts,
      step_kind: lastStepKind(result.state),
      step_index: result.state.stepIndex,
      agent_state_status: result.state.status,
    };

    const status = result.state.status;
    if (result.done) {
      if (status === 'failed') {
        return {
          kind: 'fail',
          status: 'failed',
          iterations,
          scratch,
          toolCalls,
          effects: [],
          message: result.state.message ?? 'The run failed.',
          usedFallback: result.state.carry.usedFallback,
        };
      }
      return {
        kind: 'done',
        status: status === 'waiting' ? 'waiting' : 'succeeded',
        iterations,
        scratch,
        toolCalls,
        effects: toRunnerEffects(result.effects),
        message: result.state.message,
        usedFallback: result.state.carry.usedFallback,
      };
    }

    return {
      kind: 'continue',
      status: 'running',
      iterations,
      scratch,
      toolCalls,
      effects: toRunnerEffects(result.effects),
      message: null,
      usedFallback: result.state.carry.usedFallback,
    };
  }

  /**
   * Rebuilds the agents' state for this run: the persisted one when there is one, otherwise a
   * fresh state with the facts the run needs resolved first (`resolveRunFacts`), plus the
   * conversation when the trigger carries one.
   */
  private async agentStateOf(state: RunState): Promise<AgentRunState> {
    const stored = state.scratch[AGENT_STATE_KEY];
    if (typeof stored === 'string') {
      const parsed = parseRunState(stored);
      if (parsed !== null) {
        // The DO's own copy of the event is authoritative: it may have been normalised on intake.
        return { ...parsed, event: { ...parsed.event, ...state.event } };
      }
    }

    const context = this.contextFor({
      ...createRunState({
        runId: state.runId,
        event: state.event,
        now: nowIso(),
      }),
    });

    const resolved = await resolveRunFacts(state.event, context).catch((error: unknown) => {
      this.deps.logger.log('warn', 'run facts could not be resolved', {
        runId: state.runId,
        message: error instanceof Error ? error.message : 'unknown error',
      });
      return {};
    });

    const history = await this.historyFor(state);

    return createRunState({
      runId: state.runId,
      event: {
        ...state.event,
        payload: {
          ...state.event.payload,
          ...(history.length === 0 ? {} : { history }),
        },
      },
      now: nowIso(),
      facts: { ...resolved, ...this.correlationFacts(state), ...state.scratch },
    });
  }

  /**
   * The payload keys an agent step needs to identify *which* money row it is about.
   *
   * `resolveRunFacts` (agents/) resolves the trip, the incident and the budget from the replica, but
   * it deliberately does not copy the payment and invoice refs out of the payload — and without them
   * the Finance agent has to guess which invoice a `payment.succeeded` event refers to. It then looks
   * for an *open* invoice, finds none (the payment service has already settled it), and fails the
   * whole run — so the Booker never ran and the demo's trip stayed unbooked. The refs are in the
   * payload; the runner is the layer that owns the event, so it hands them over.
   */
  private correlationFacts(state: RunState): Record<string, unknown> {
    const payload = state.event.payload;
    const facts: Record<string, unknown> = {};
    for (const key of [
      'paymentRef',
      'payment_ref',
      'invoiceRef',
      'invoice_ref',
      'quoteRef',
      'quote_ref',
      'provider',
      'provider_tx_ref',
      'method',
      'amountCents',
      'amount_cents',
    ]) {
      const value = payload[key];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string' && typeof value !== 'number') continue;
      facts[snakeCase(key)] = value;
    }
    return facts;
  }

  /**
   * The tourist's earlier messages on this trip, oldest first, as the agent conversation.
   *
   * Read from `channel_messages` (the Inbox is the record of every channel) rather than from the
   * event: a webhook retry would carry a different payload, and a revision must still resolve
   * against what was actually agreed.
   */
  private async historyFor(
    state: RunState,
  ): Promise<{ role: 'user' | 'assistant'; content: string }[]> {
    if (state.tripRef === null) return [];
    if (state.event.trigger !== 'trip.message' && state.event.trigger !== 'tourist.question') {
      return [];
    }
    try {
      const rows = await this.deps.replica.rows('channel_messages', {
        filter: { trip_ref: state.tripRef },
      });
      const messages = rows
        .map((row) => parseRow('channel_messages', row))
        .filter((message) => message.body.trim() !== '')
        .sort((a, b) => a.received_at.localeCompare(b.received_at));
      return messages.map((message) => ({ role: 'user' as const, content: message.body }));
    } catch {
      return [];
    }
  }

  /** The agent context of one run: the instance context plus this run's identity and facts. */
  private contextFor(state: AgentRunState): AgentContext {
    return {
      ...this.deps.context,
      templates: this.deps.templates,
      runId: state.runId,
      tripRef: state.tripRef,
      room: state.tripRef === null ? 'operator' : `trip:${state.tripRef}`,
      facts: state.facts,
    };
  }
}

/**
 * The default step runner: `agents/`'s own, whose `nextStep` executes at most one agent and
 * returns the updated state plus the effects the platform must perform.
 */
function createDefaultStepRunner(): OrchestratorStepRunner {
  // Imported lazily so the runner's module graph stays small on the hot path of a request that
  // never starts a run (the DO is constructed for every orchestrator call).
  return createLazyStepRunner();
}

/** A thin wrapper so the dynamic import happens once, on the first step of the first run. */
function createLazyStepRunner(): OrchestratorStepRunner {
  let inner: OrchestratorStepRunner | null = null;
  const load = async (): Promise<OrchestratorStepRunner> => {
    if (inner === null) {
      const { createStepRunner } = await import('@safarios/agents');
      inner = createStepRunner();
    }
    return inner;
  };
  return {
    name: 'safarios-agents',
    route: (trigger) => {
      // Synchronous by contract; the routing table is pure data, so this cannot need the import.
      const plan = agentRoute(trigger);
      const first = plan.steps[0];
      return first === undefined ? 'planner' : first.agent;
    },
    nextStep: async (input) => (await load()).nextStep(input),
  };
}

/** One tool call, in the shape the DO logs and broadcasts (§10.2). */
function toRunnerToolCall(call: AgentRunResult<unknown>['toolCalls'][number]): RunnerToolCall {
  return {
    tool: call.tool,
    input: call.input,
    output: call.output,
    status: call.status,
    durationMs: call.duration_ms,
  };
}

/**
 * Tool iterations consumed by one step. A `deterministic_fallback` record is appended by the
 * harness after the model gave up; it did not cost an LLM iteration, so it is not counted (the
 * run's budget must reflect what the model actually did).
 */
function countIterations(calls: AgentRunResult<unknown>['toolCalls']): number {
  return calls.filter((call) => call.tool !== 'deterministic_fallback').length;
}

/** The last step's kind, so `step_kind` is visible in the run record (VERIFY V-list). */
export function lastStepKind(state: AgentRunState): StepKind | null {
  const last = state.steps[state.steps.length - 1];
  return last === undefined ? null : last.kind;
}

/** The agents' effects are already the DO's shapes; the mapping is identity plus a type check. */
function toRunnerEffects(effects: readonly ReturnType<typeof effectsOf>[number][]): RunnerEffect[] {
  const out: RunnerEffect[] = [];
  for (const effect of effects) {
    switch (effect.kind) {
      case 'notify_tourist':
      case 'notify_operator':
        out.push(effect);
        break;
      case 'set_trip_status':
      case 'trip_updated':
        out.push(effect);
        break;
    }
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* Wiring                                                                    */
/* ------------------------------------------------------------------------- */

export interface RealRunnerComponents {
  readonly replica: ReplicaReader;
  readonly writer: WorkpegWriter;
  readonly events: EventBus;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly templates: readonly AgentTemplate[];
}

/**
 * Builds the runner from already-constructed adapters. Kept separate from the `Env` so the smoke
 * script and the tests can wire the same components without a Durable Object around them.
 */
export function createRealAgentRunner(input: {
  readonly components: RealRunnerComponents;
  readonly agents: AgentSet;
  readonly replica: ReplicaClient;
  readonly orderWriter: (order: CreateOrderInput) => Promise<{ ref: string }>;
  readonly logger: Logger;
  readonly payments?: AgentContext['payments'];
}): RealAgentRunner {
  return new RealAgentRunner({
    agents: input.agents,
    context: {
      replica: input.components.replica,
      writer: input.components.writer,
      events: input.components.events,
      clock: input.components.clock,
      logger: input.components.logger,
      ...(input.payments === undefined ? {} : { payments: input.payments }),
      templates: input.components.templates,
    },
    templates: input.components.templates,
    replica: input.replica,
    logger: input.logger,
    orders: input.orderWriter,
  });
}

/** `true` when the run's agent state says the route is finished (used by the DO's records). */
export function isFinished(state: RunState): boolean {
  const stored = state.scratch[AGENT_STATE_KEY];
  if (typeof stored !== 'string') return false;
  const parsed = parseRunState(stored);
  return parsed !== null && (parsed.status === 'succeeded' || parsed.status === 'failed');
}

/** A fresh correlation id for a run without a trip (the operator instance). */
export function newRunId(): string {
  return newRawRef('run');
}

/** A trip row as the runner's facts resolver needs it (kept for the smoke script). */
export type { Env, OrchestratorClient, TripRow };

/** `paymentRef` → `payment_ref`, so one payload key cannot produce two fact spellings. */
function snakeCase(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}
