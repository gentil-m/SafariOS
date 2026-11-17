/**
 * Agent runner port (prompt.md §4, §10.1).
 *
 * `agents/` is another worker's folder: this backend does not implement prompts or LLM calls. It
 * owns the *orchestration loop* — persistence, idempotency, the 8-iteration cap, the 45 s
 * per-call timeout with one retry, and alarm-driven continuation — and delegates the actual work
 * to an `AgentRunner`.
 *
 * Two models are deliberately kept apart:
 *  - `OrchestratorTrigger` is what wakes a run (§10.1's routing table: `trip.requested`,
 *    `payment.succeeded`, `incident.flight_delay`…). It is an internal name, not a wire format.
 *  - `EventEnvelope` is the realtime wire contract of `shared/src/events.ts`, which has its own
 *    eleven types. A run publishes *those* envelopes; it is never addressed by one.
 */

/* ------------------------------------------------------------------------- */
/* Triggers (prompt.md §10.1)                                                */
/* ------------------------------------------------------------------------- */

export const ORCHESTRATOR_TRIGGERS = [
  'trip.requested',
  'trip.message',
  'channel.message_received',
  'quote.accepted',
  'payment.succeeded',
  'payment.failed',
  'incident.flight_delay',
  'incident.vehicle_breakdown',
  'incident.park_closed',
  'operator.command',
  'order.applied',
  'order.rejected',
  'tourist.question',
] as const;

export type OrchestratorTrigger = (typeof ORCHESTRATOR_TRIGGERS)[number];

export function isOrchestratorTrigger(value: unknown): value is OrchestratorTrigger {
  return typeof value === 'string' && (ORCHESTRATOR_TRIGGERS as readonly string[]).includes(value);
}

/** One intake: what woke the run, for which trip, and the payload the runner may use. */
export interface OrchestratorEvent {
  /** Stable id used for idempotency (a webhook id, a message ref, a simulator call id…). */
  readonly eventId: string;
  readonly trigger: OrchestratorTrigger;
  readonly tripRef: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** Which agent handles an event (prompt.md §10.1 routing). */
export type AgentName =
  | 'planner'
  | 'booker'
  | 'finance'
  | 'trip_monitor'
  | 'operator_assistant'
  | 'travel_assistant';

/** The state of a run. */
export type RunStatus = 'running' | 'waiting' | 'succeeded' | 'failed';

/** The subset of run state a runner may read and advance. */
export interface RunState {
  readonly runId: string;
  readonly tripRef: string | null;
  readonly agent: AgentName;
  readonly event: OrchestratorEvent;
  /** 1-based count of steps already executed. */
  readonly stepIndex: number;
  /** Tool-call iterations consumed so far, capped by `MAX_TOOL_ITERATIONS`. */
  readonly iterations: number;
  /** Runner-owned scratch state, persisted as JSON between alarms. */
  readonly scratch: Readonly<Record<string, unknown>>;
  readonly status: RunStatus;
}

/** One tool call the runner wants recorded (the DO logs and broadcasts it). */
export interface RunnerToolCall {
  readonly tool: string;
  readonly input: unknown;
  readonly output: unknown;
  readonly status: 'ok' | 'error' | 'timeout';
  readonly durationMs: number;
}

/** A side effect the DO performs on the run's behalf. */
export type RunnerEffect =
  /** Publish a tourist-visible notification on the trip room. */
  | {
      readonly kind: 'notify_tourist';
      readonly level: 'info' | 'warning' | 'error';
      readonly title: string;
      readonly body: string;
    }
  /** Publish an operator notification. */
  | {
      readonly kind: 'notify_operator';
      readonly level: 'info' | 'warning' | 'error';
      readonly title: string;
      readonly body: string;
    };

/** What one `nextStep` call produced. */
export interface StepOutcome {
  /** `continue` schedules another step; `wait` parks the run; `done`/`fail` end it. */
  readonly kind: 'continue' | 'wait' | 'done' | 'fail';
  readonly status: RunStatus;
  /** Iterations consumed by this step (0 when the step ran no tool). */
  readonly iterations: number;
  /** Scratch state to persist (replaces the previous one). */
  readonly scratch: Readonly<Record<string, unknown>>;
  /** Tool calls to log, in order. */
  readonly toolCalls: readonly RunnerToolCall[];
  /** Effects the DO should perform. */
  readonly effects: readonly RunnerEffect[];
  /** Why the run ended, for a failed or parked run. */
  readonly message: string | null;
  /** Deterministic fallback was used (the run still counts as succeeded). */
  readonly usedFallback: boolean;
}

export interface NextStepInput {
  readonly state: RunState;
  /** Injected so the runner is testable and so timeouts are measurable. */
  readonly now: () => number;
}

export interface AgentRunner {
  /** Stable name, logged with every run. */
  readonly name: string;
  /** Maps a trigger to the agent that handles it (prompt.md §10.1). */
  route(trigger: OrchestratorTrigger): AgentName;
  /** Computes the next step of a run. Must be idempotent for a given state. */
  nextStep(input: NextStepInput): Promise<StepOutcome>;
}

/** Maximum tool-call iterations per run (prompt.md §4). */
export const MAX_TOOL_ITERATIONS = 8;
/** Timeout of a single LLM call, in milliseconds. */
export const LLM_TIMEOUT_MS = 45_000;
/** Retries after the first LLM timeout (one retry, then the deterministic fallback). */
export const LLM_TIMEOUT_RETRIES = 1;
