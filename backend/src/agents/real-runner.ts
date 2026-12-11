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
 * `StepOutcome` shape the DO already persists and acts on. It adds exactly three things the agents
 * cannot know:
 *
 *  1. **facts resolution** before the first step (`resolveRunFacts`), so a monitor run knows which
 *     incident it is about and a quote step knows the itinerary the Planner just produced;
 *  2. **the conversation of the trip** (`request_extraction`, `request_scope_places`): every
 *     message of the trip folded with the agents' own `mergeRequests`, so a revision
 *     ("cheaper hotel in Rubavu") is resolved against what was agreed instead of against the last
 *     message alone — the A1 defect, where a six-day trip became a three-day one;
 *  3. **conversation history** for a revision, read from the trip's own `channel_messages` rather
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
  BOOKING_INVENTORY_FACT_KEY,
  buildBookingInventory,
  buildRevisionBaseline,
  type Clock,
  createRunState,
  type EventBus,
  type ExtractedRequest,
  type effectsOf,
  foldConversation,
  type Logger,
  type OrchestratorStepRunner,
  parseItineraryValue,
  parseRunState,
  REVISION_BASELINE_FACT_KEY,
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
/**
 * Fact keys carrying the folded conversation. The extraction is the agents' own
 * `ExtractedRequest` (plain JSON), persisted in the run's `scratch` like every other fact: it must
 * survive the eviction between two alarms, and it must be the *conversation*, never the last
 * message alone.
 */
export const REQUEST_FACT_KEY = 'request_extraction';
export const REQUEST_SCOPE_FACT_KEY = 'request_scope_places';
/**
 * The itinerary the trip already has. A revision amends it: rebuilding from the template's defaults
 * re-decides the comfort tier and the vehicle category the tourist was quoted for, which is how a
 * "cheaper hotel in Rubavu" revision was measured $597 *more* expensive than the trip it replaced.
 */
export const PREVIOUS_ITINERARY_FACT_KEY = 'previous_itinerary';

/**
 * The triggers whose run plans an itinerary from the tourist's own words (prompt.md §10.1).
 * Their messages are folded into the `request_extraction` fact; every other trigger (a payment, an
 * incident, an operator command) has its own input and must not be handed a request.
 */
const PLANNING_CONVERSATION_TRIGGERS: ReadonlySet<OrchestratorTrigger> =
  new Set<OrchestratorTrigger>(['trip.requested', 'trip.message', 'channel.message_received']);

/** The triggers that receive the earlier turns as agent `history` (a revision, a question). */
const HISTORY_TRIGGERS: ReadonlySet<OrchestratorTrigger> = new Set<OrchestratorTrigger>([
  'trip.message',
  'tourist.question',
]);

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
      ...(input.signal === undefined ? {} : { signal: input.signal }),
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

    const messages = await this.conversationFor(state);

    // The earlier turns, for the agents that answer on top of a conversation. The newest message is
    // the run's own input (it is in `input.text`), so it is not repeated as history.
    const history = HISTORY_TRIGGERS.has(state.event.trigger) ? messages.slice(0, -1) : [];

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
      facts: {
        ...resolved,
        ...this.correlationFacts(state),
        ...(await this.conversationFacts(state, messages)),
        ...(await this.bookingInventoryFact(state)),
        ...state.scratch,
      },
    });
  }

  private async bookingInventoryFact(state: RunState): Promise<Record<string, unknown>> {
    if (state.event.trigger !== 'payment.succeeded') return {};
    try {
      const inventory = await buildBookingInventory({
        ...this.deps.context,
        runId: state.runId,
        tripRef: state.tripRef,
        room: state.tripRef === null ? 'operator' : `trip:${state.tripRef}`,
        facts: {},
      });
      if (inventory === null) return {};
      return { [BOOKING_INVENTORY_FACT_KEY]: inventory };
    } catch (error) {
      this.deps.logger.log('warn', 'booking inventory could not be built', {
        runId: state.runId,
        message: error instanceof Error ? error.message : 'unknown error',
      });
      return {};
    }
  }

  /**
   * The folded request of the whole conversation, as the run's facts (`request_extraction`,
   * `request_scope_places`), plus the itinerary the trip already has when this run revises it.
   *
   * A `trip.message` run states only what the tourist wants to **change**: "cheaper hotel in
   * Rubavu" carries no pax, no days and no places. Planning from that message alone rebuilt the
   * trip from scratch and produced a three-day safari for a six-day gorillas-and-Kivu request (the
   * A1 defect). So the messages of the trip are folded with the agents' own `mergeRequests` before
   * any step runs, and the Planner, its `extract_request` tool and its deterministic path all read
   * that one fact.
   *
   * **Why the run's facts and not the trip row.** The extraction is derived state, so it is stored
   * in the run's `scratch` (which survives an alarm and an eviction — that was the requirement) and
   * **recomputed from `channel_messages` on the first step of every run**. That record is the
   * durable one: it is the Inbox, it survives a demo reset only as far as the seeded history does,
   * and `trips` has no column to hold an extraction (the contract in `shared/` is frozen). A reset
   * that clears the runs therefore loses nothing that matters — the next revision re-folds the
   * messages and reaches the same answer, deterministically.
   *
   * Only the triggers that *plan* receive it: a pricing or monitor step must not start believing the
   * conversation is its input.
   */
  private async conversationFacts(
    state: RunState,
    messages: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[],
  ): Promise<Record<string, unknown>> {
    if (!PLANNING_CONVERSATION_TRIGGERS.has(state.event.trigger)) return {};
    if (messages.length === 0) return {};
    const folded = foldConversation(
      messages.filter((message) => message.role === 'user').map((message) => message.content),
      { referenceYear: Number(this.deps.context.clock.todayKigali().slice(0, 4)) },
    );
    if (folded.request === null) return {};
    const previous = await this.previousItineraryFact(state);
    return {
      [REQUEST_FACT_KEY]: folded.request satisfies ExtractedRequest,
      [REQUEST_SCOPE_FACT_KEY]: [...folded.scopePlaces],
      ...previous,
      ...(await this.revisionBaselineFact(state, folded.request, previous)),
    };
  }

  /**
   * The trip's current itinerary, for a revision to amend (`previous_itinerary`).
   *
   * `trip.message` is the only trigger that revises: every other planning trigger either starts a
   * trip (`trip.requested`) or opens a new one from a channel message. A trip with no itinerary yet
   * contributes nothing, which is the honest answer — there is nothing to carry. A read failure is
   * logged and treated the same way: the planner then plans from the request alone, which is the old
   * behaviour rather than a crash.
   */
  private async latestQuoteTotalCents(tripRef: string | null): Promise<number | null> {
    if (tripRef === null) return null;
    try {
      const rows = await this.deps.replica.listRows('quotes', { filter: { trip_ref: tripRef } });
      let best: number | null = null;
      let version = -1;
      for (const entry of rows) {
        const parsed = parseRow('quotes', entry.row);
        if (parsed === null) continue;
        if (parsed.version > version) {
          version = parsed.version;
          best = parsed.total_usd;
        }
      }
      return best;
    } catch (error) {
      this.deps.logger.log('warn', 'latest quote total could not be read for a revision', {
        tripRef,
        message: error instanceof Error ? error.message : 'unknown error',
      });
      return null;
    }
  }

  private async revisionBaselineFact(
    state: RunState,
    request: ExtractedRequest,
    previous: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (state.event.trigger !== 'trip.message') return {};
    const raw = previous[PREVIOUS_ITINERARY_FACT_KEY];
    if (raw === undefined) return {};
    const itinerary = parseItineraryValue(raw);
    if (itinerary === null) return {};
    try {
      const accommodationRows = (await this.deps.replica.listRows('accommodations', { limit: 500 }))
        .map((entry) => parseRow('accommodations', entry.row))
        .filter((row): row is NonNullable<typeof row> => row !== null);
      const total = await this.latestQuoteTotalCents(state.tripRef);
      const baseline = buildRevisionBaseline(
        itinerary,
        request,
        this.deps.templates,
        accommodationRows,
        total,
      );
      if (baseline === null) return {};
      return { [REVISION_BASELINE_FACT_KEY]: baseline };
    } catch (error) {
      this.deps.logger.log('warn', 'revision baseline could not be built', {
        runId: state.runId,
        message: error instanceof Error ? error.message : 'unknown error',
      });
      return {};
    }
  }

  private async previousItineraryFact(state: RunState): Promise<Record<string, unknown>> {
    if (state.event.trigger !== 'trip.message') return {};
    const tripRef = state.tripRef;
    if (tripRef === null) return {};
    try {
      const row = await this.deps.replica.getRow('trips', tripRef);
      const raw = row === null ? null : (parseRow('trips', row)?.itinerary_json ?? null);
      if (raw === null) return {};
      return { [PREVIOUS_ITINERARY_FACT_KEY]: JSON.parse(raw) as unknown };
    } catch (error) {
      this.deps.logger.log('warn', 'the previous itinerary could not be read for a revision', {
        runId: state.runId,
        tripRef,
        message: error instanceof Error ? error.message : 'unknown error',
      });
      return {};
    }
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
   * Every tourist message on this trip, oldest first, as the agent conversation.
   *
   * Read from `channel_messages` (the Inbox is the record of every channel) rather than from the
   * event: a webhook retry would carry a different payload, and a revision must still resolve
   * against what was actually agreed. `trip.requested` reads it too, so the very first message of
   * the trip is folded the same way a revision is.
   */
  private async conversationFor(
    state: RunState,
  ): Promise<{ role: 'user' | 'assistant'; content: string }[]> {
    if (state.tripRef === null) return [];
    if (!PLANNING_CONVERSATION_TRIGGERS.has(state.event.trigger)) {
      if (!HISTORY_TRIGGERS.has(state.event.trigger)) return [];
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
