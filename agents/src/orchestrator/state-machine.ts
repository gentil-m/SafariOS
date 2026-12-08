/**
 * The orchestrator state machine (prompt.md §4 "Cloudflare Worker limits", §10.1).
 *
 * Design constraints that shaped this file:
 *  - **A Worker request must stay short** (prompt.md §4), so a run is not a function call: it is a
 *    serialisable `RunState` and a pure `nextStep(state)` that the Durable Object drives with
 *    alarms. One call does one step and returns.
 *  - **Idempotent per event id**: `startRun` refuses a second run for an `eventId` already seen and
 *    returns the first one. A retried webhook, a double-clicked simulator button, a replayed order
 *    result can never produce two runs (and therefore never two quotes or two booking sets).
 *  - **Resumable**: the state is plain JSON (no class instances, no functions), so `OrchestratorDO`
 *    can persist it in SQLite between alarms and a restart loses nothing.
 *
 * The state machine deliberately does **not** know about Durable Objects, WebSockets or SQL: it is
 * pure logic plus the port calls the steps need. That is what makes it testable without a Worker.
 */
import type { AgentName } from '../agents/harness';
import { readTable } from '../data/rows';
import { loadTrip } from '../domain/catalogue';
import type { AgentContext } from '../ports';
import {
  type OrchestratorEvent,
  type OrchestratorTrigger,
  type RoutedStep,
  route,
} from './routing';

/* ------------------------------------------------------------------------- */
/* State                                                                     */
/* ------------------------------------------------------------------------- */

export type RunStatus = 'running' | 'waiting' | 'succeeded' | 'failed';

/** One step's outcome, in the shape the action log and the DO need. */
export interface StepRecord {
  readonly index: number;
  readonly kind: RoutedStep['kind'];
  readonly agent: AgentName;
  readonly status: 'ok' | 'failed' | 'skipped';
  readonly usedFallback: boolean;
  readonly message: string | null;
  readonly completedAt: string;
}

/** What a step produced, carried into the next step (a quote needs the itinerary, etc.). */
export interface RunCarry {
  /** The validated itinerary JSON the Planner produced. */
  readonly itineraryJson: string | null;
  readonly templateRef: string | null;
  readonly quoteRef: string | null;
  readonly quoteVersion: number | null;
  readonly quoteTotalCents: number | null;
  readonly depositCents: number | null;
  readonly invoiceRef: string | null;
  readonly paymentRef: string | null;
  readonly incidentRef: string | null;
  readonly bookedCount: number | null;
  /** The final text the tourist or the operator reads. */
  readonly text: string | null;
  readonly language: string | null;
  /** True when any step needed its deterministic fallback. */
  readonly usedFallback: boolean;
}

/**
 * The whole state of a run. **Plain JSON only** — the DO stores it and resumes it later.
 */
export interface RunState {
  readonly runId: string;
  readonly event: OrchestratorEvent;
  readonly tripRef: string | null;
  readonly status: RunStatus;
  /** 0-based index of the next step in the route. */
  readonly stepIndex: number;
  readonly steps: readonly StepRecord[];
  readonly carry: RunCarry;
  /** Why the run stopped, when it did not succeed. */
  readonly message: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Facts resolved for this run (the incident ref, the tourist message…), plain JSON. */
  readonly facts: Readonly<Record<string, unknown>>;
}

/** What the DO does next. */
export type NextStepCommand =
  | {
      /** Run one agent step and call `applyStep` with the outcome. */
      readonly kind: 'run_step';
      readonly step: RoutedStep;
      readonly index: number;
      /** The input text the agent receives. */
      readonly inputText: string;
      /** Extra facts for the agent prompt (incident type, budget…). */
      readonly facts: Readonly<Record<string, unknown>>;
    }
  | {
      /** The run is finished. */
      readonly kind: 'done';
      /** Effects to perform (notifications, trip status changes). */
      readonly effects: readonly RunEffect[];
    }
  | {
      /** The run cannot continue and needs a human or a new event. */
      readonly kind: 'wait';
      readonly reason: string;
    };

/** A side effect the DO performs on the run's behalf. */
export type RunEffect =
  | {
      readonly kind: 'set_trip_status';
      readonly status: 'quoted' | 'confirmed' | 'accepted';
    }
  | {
      readonly kind: 'notify_tourist';
      readonly level: 'info' | 'warning' | 'error';
      readonly title: string;
      readonly body: string;
    }
  | {
      readonly kind: 'notify_operator';
      readonly level: 'info' | 'warning' | 'error';
      readonly title: string;
      readonly body: string;
    }
  | {
      readonly kind: 'trip_updated';
      readonly status: 'quoted' | 'confirmed' | 'accepted';
    };

/* ------------------------------------------------------------------------- */
/* Creation and idempotency                                                  */
/* ------------------------------------------------------------------------- */

export const EMPTY_CARRY: RunCarry = {
  itineraryJson: null,
  templateRef: null,
  quoteRef: null,
  quoteVersion: null,
  quoteTotalCents: null,
  depositCents: null,
  invoiceRef: null,
  paymentRef: null,
  incidentRef: null,
  bookedCount: null,
  text: null,
  language: null,
  usedFallback: false,
};

/** Builds the initial state of a run for an event. Pure: the caller supplies the run id and time. */
export function createRunState(input: {
  readonly runId: string;
  readonly event: OrchestratorEvent;
  readonly now: string;
  readonly facts?: Readonly<Record<string, unknown>>;
}): RunState {
  return {
    runId: input.runId,
    event: input.event,
    tripRef: input.event.tripRef,
    status: 'running',
    stepIndex: 0,
    steps: [],
    carry: EMPTY_CARRY,
    message: null,
    createdAt: input.now,
    updatedAt: input.now,
    facts: input.facts ?? {},
  };
}

/** An idempotency ledger: at most one run per event id. */
export interface EventLedger {
  /** The run id already created for this event, when there is one. */
  findRunId(eventId: string): Promise<string | null>;
  /** Records the mapping. Must not overwrite an existing one. */
  record(eventId: string, runId: string): Promise<void>;
}

/**
 * Starts a run for an event, **idempotently**. Returns the existing run id when the event was
 * already seen, with `deduplicated: true` so the caller can log it instead of re-running the work.
 *
 * This is the single entry point the backend's `OrchestratorDO.startRun` should use: the DO keeps
 * `event_id UNIQUE` in SQLite, and this function gives the same guarantee when the ledger is a table
 * or a KV entry.
 */
export async function startRun(
  event: OrchestratorEvent,
  deps: {
    readonly ledger: EventLedger;
    readonly newRunId: () => string;
    readonly now: () => string;
    readonly facts?: Readonly<Record<string, unknown>>;
  },
): Promise<{ state: RunState; deduplicated: boolean }> {
  const existing = await deps.ledger.findRunId(event.eventId);
  if (existing !== null) {
    return {
      state: {
        runId: existing,
        event,
        tripRef: event.tripRef,
        status: 'running',
        stepIndex: 0,
        steps: [],
        carry: EMPTY_CARRY,
        message: 'This event was already handled; the run was not restarted.',
        createdAt: deps.now(),
        updatedAt: deps.now(),
        facts: {},
      },
      deduplicated: true,
    };
  }
  const runId = deps.newRunId();
  await deps.ledger.record(event.eventId, runId);
  return {
    state: createRunState({
      runId,
      event,
      now: deps.now(),
      ...(deps.facts === undefined ? {} : { facts: deps.facts }),
    }),
    deduplicated: false,
  };
}

/* ------------------------------------------------------------------------- */
/* The step machine                                                          */
/* ------------------------------------------------------------------------- */

/** The text an agent receives for a step, derived from the event payload and the carry. */
export function inputTextFor(state: RunState, step: RoutedStep): string {
  const payload = state.event.payload;
  const text = typeof payload['text'] === 'string' ? payload['text'] : null;

  switch (step.kind) {
    case 'plan':
      return text ?? (typeof payload['request_text'] === 'string' ? payload['request_text'] : '');
    case 'quote':
      return (
        text ??
        `Price the itinerary of trip ${state.tripRef ?? ''}. Produce the quote and explain it.`
      );
    case 'invoice_deposit':
      return `The tourist accepted quote ${state.carry.quoteRef ?? String(payload['quoteRef'] ?? '')}. Issue the deposit invoice.`;
    case 'record_payment':
      return `Record the payment ${String(payload['paymentRef'] ?? '')} on invoice ${String(payload['invoiceRef'] ?? '')}.`;
    case 'book':
      return 'The deposit is paid. Hold the rooms and permits, and assign the vehicle, the driver and the guides.';
    case 'monitor':
      return (
        text ??
        `An incident of type ${state.event.trigger} affects the trip. Reorganise it and explain each decision.`
      );
    case 'assistant':
      return text ?? 'Answer the operator command.';
    case 'travel_answer':
      return text ?? 'Answer the tourist question.';
    case 'note_payment_failure':
      return `The payment ${String(payload['paymentRef'] ?? '')} failed. Note it; the trip stays accepted.`;
    case 'record_order_result':
      return `Order ${String(payload['orderRef'] ?? '')} was ${state.event.trigger === 'order.applied' ? 'applied' : 'rejected'}.`;
  }
}

/** The facts a step needs, on top of the run's own. */
export function factsFor(state: RunState, step: RoutedStep): Record<string, unknown> {
  // `step_kind` tells a multi-purpose agent which of its jobs this step is: the Finance agent
  // prices, invoices or records a payment depending on the trigger, and the agent must know which
  // without re-deriving it from the event.
  const facts: Record<string, unknown> = { step_kind: step.kind, ...state.facts };
  if (state.tripRef !== null) facts['trip_ref'] = state.tripRef;
  if (step.kind === 'quote' && state.carry.itineraryJson !== null) {
    facts['itinerary_json'] = state.carry.itineraryJson;
  }
  const payload = state.event.payload;
  for (const key of [
    'budget_cents',
    'pax',
    'incident_ref',
    'hours',
    'park_ref',
    'vehicle_ref',
    'newArrivalAt',
    'new_arrival_at',
  ]) {
    if (payload[key] !== undefined) facts[key] = payload[key];
  }
  return facts;
}

/**
 * What to do next. Pure: it reads the state and returns a command, without performing anything.
 *
 * The DO loop is therefore:
 * ```ts
 * for (;;) {
 *   const command = nextStep(state);
 *   if (command.kind === 'done') { perform(command.effects); break; }
 *   if (command.kind === 'wait') { park(state, command.reason); break; }
 *   const outcome = await runAgent(command);       // one agent, one step
 *   state = applyStep(state, command, outcome);
 * }
 * ```
 */
export function nextStep(state: RunState): NextStepCommand {
  if (state.status === 'succeeded' || state.status === 'failed') {
    return { kind: 'done', effects: effectsOf(state) };
  }
  const plan = route(state.event.trigger);
  const step = plan.steps[state.stepIndex];
  if (step === undefined) {
    return { kind: 'done', effects: effectsOf(state) };
  }

  // A run that needs an incident but has none cannot do anything useful: park it for the operator.
  if (step.kind === 'monitor' && state.facts['incident_ref'] === undefined) {
    return {
      kind: 'wait',
      reason: 'No incident was supplied for this run; the monitor has nothing to reorganise.',
    };
  }

  return {
    kind: 'run_step',
    step,
    index: state.stepIndex,
    inputText: inputTextFor(state, step),
    facts: factsFor(state, step),
  };
}

/** The outcome of running one step. */
export interface StepOutcome {
  readonly status: 'ok' | 'failed' | 'skipped';
  readonly usedFallback: boolean;
  readonly message: string | null;
  /** Carry fields this step produces. */
  readonly carry?: Partial<RunCarry>;
  /** Steps to skip next (e.g. pricing is impossible when the route is not offered). */
  readonly halt?: { readonly reason: string };
}

/**
 * Applies a step outcome, returning the next state. Pure apart from `now`.
 *
 * A step that reports `halt` ends the run as `failed` with the reason — which is how "the route is
 * not offered" stops the pipeline *before* a quote is attempted, instead of producing a fake one.
 */
export function applyStep(
  state: RunState,
  command: { readonly step: RoutedStep; readonly index: number },
  outcome: StepOutcome,
  now: string,
): RunState {
  const record: StepRecord = {
    index: command.index,
    kind: command.step.kind,
    agent: command.step.agent,
    status: outcome.status,
    usedFallback: outcome.usedFallback,
    message: outcome.message,
    completedAt: now,
  };
  const incoming = outcome.carry ?? {};
  const carry: RunCarry = {
    ...state.carry,
    ...incoming,
    text: joinCarryText(state.carry.text, incoming.text),
    usedFallback: state.carry.usedFallback || outcome.usedFallback,
  };
  const steps = [...state.steps, record];

  if (outcome.halt !== undefined) {
    return {
      ...state,
      status: 'failed',
      stepIndex: command.index + 1,
      steps,
      carry,
      message: outcome.halt.reason,
      updatedAt: now,
    };
  }

  const isLast = command.index + 1 >= route(state.event.trigger).steps.length;
  return {
    ...state,
    status: outcome.status === 'failed' ? 'failed' : isLast ? 'succeeded' : 'running',
    stepIndex: command.index + 1,
    steps,
    carry,
    message: outcome.status === 'failed' ? (outcome.message ?? 'A step failed.') : null,
    updatedAt: now,
  };
}

/**
 * Keeps both agents' prose. Finance used to replace the Planner's day-by-day text; the tourist
 * on Telegram needs the itinerary and then the quote.
 */
function joinCarryText(
  previous: string | null,
  incoming: string | null | undefined,
): string | null {
  if (incoming === undefined || incoming === null) return previous;
  const prev = previous?.trim() ?? '';
  const next = incoming.trim();
  if (next === '') return previous;
  if (prev === '' || prev === next) return incoming;
  return `${previous}\n\n${incoming}`;
}

/** The effects a finished run performs. */
export function effectsOf(state: RunState): RunEffect[] {
  if (state.status !== 'succeeded') return [];
  const effects: RunEffect[] = [];
  const plan = route(state.event.trigger);

  if (plan.resultingTripStatus !== null && state.tripRef !== null) {
    effects.push({ kind: 'set_trip_status', status: plan.resultingTripStatus });
    effects.push({ kind: 'trip_updated', status: plan.resultingTripStatus });
  }

  if (state.carry.text !== null && state.tripRef !== null) {
    const audience = state.event.trigger === 'tourist.question' ? 'tourist' : 'operator';
    effects.push({
      kind: audience === 'tourist' ? 'notify_tourist' : 'notify_operator',
      level: state.carry.usedFallback ? 'warning' : 'info',
      title:
        state.event.trigger === 'tourist.question'
          ? 'Your trip assistant'
          : state.event.trigger === 'operator.command'
            ? 'Operator assistant'
            : 'Trip update',
      body: state.carry.text,
    });
  }

  if (state.carry.usedFallback) {
    effects.push({
      kind: 'notify_operator',
      level: 'warning',
      title: 'Deterministic fallback used',
      body: 'The model was unavailable for one step; the deterministic path produced the result.',
    });
  }

  return effects;
}

/* ------------------------------------------------------------------------- */
/* Helpers for the DO                                                        */
/* ------------------------------------------------------------------------- */

/** Serialises the state for storage. Plain JSON, so `JSON.parse` gives it back unchanged. */
export function serialiseRunState(state: RunState): string {
  return JSON.stringify(state);
}

/** Parses a stored state back; `null` when the stored JSON is not a run state. */
export function parseRunState(json: string): RunState | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (parsed === null || typeof parsed !== 'object') return null;
    const candidate = parsed as Partial<RunState>;
    if (typeof candidate.runId !== 'string') return null;
    if (candidate.event === undefined || typeof candidate.event.eventId !== 'string') return null;
    return candidate as RunState;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------------- */
/* Facts resolution                                                          */
/* ------------------------------------------------------------------------- */

/**
 * Resolves what a run needs before its first step: the trip, the incident, the tourist's message.
 *
 * Kept separate from `startRun` so the DO can resolve facts after it created the run (the trip may
 * be created by the same event, as with `channel.message_received`).
 */
export async function resolveRunFacts(
  event: OrchestratorEvent,
  context: AgentContext,
): Promise<Record<string, unknown>> {
  const facts: Record<string, unknown> = {};
  if (event.tripRef !== null) {
    const bundle = await loadTrip(context, event.tripRef);
    if (bundle !== null) {
      facts['trip_ref'] = bundle.trip.ref;
      facts['pax'] = bundle.trip.pax;
      if (bundle.trip.budget_usd !== null) facts['budget_cents'] = bundle.trip.budget_usd;
      if (bundle.trip.request_text !== null) facts['request_text'] = bundle.trip.request_text;
      if (bundle.trip.arrival_at !== null) facts['arrival_at'] = bundle.trip.arrival_at;
      if (bundle.trip.flight_number !== null) facts['flight_number'] = bundle.trip.flight_number;
    }

    // An incident run needs the incident it is about: the payload may name it, otherwise take the
    // newest open one on the trip.
    if (route(event.trigger).needsIncidentFacts) {
      const payloadRef = event.payload['incidentRef'];
      if (typeof payloadRef === 'string') {
        facts['incident_ref'] = payloadRef;
      } else {
        const incidents = await readTable(context.replica, 'incidents', {
          filter: { trip_ref: event.tripRef },
        });
        const open = incidents.rows
          .filter((incident) => incident.status === 'open' || incident.status === 'needs_operator')
          .sort((a, b) => a.created_at.localeCompare(b.created_at));
        const first = open[0];
        if (first !== undefined) facts['incident_ref'] = first.ref;
      }
    }
  }
  return facts;
}

/** A ledger backed by a `Map`, for tests and for the smoke script. */
export function createMemoryLedger(): EventLedger & { readonly entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    findRunId: async (eventId) => entries.get(eventId) ?? null,
    record: async (eventId, runId) => {
      if (!entries.has(eventId)) entries.set(eventId, runId);
    },
  };
}

export type { OrchestratorTrigger };
