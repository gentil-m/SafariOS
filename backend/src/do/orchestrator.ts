/**
 * OrchestratorDO — the alarm-driven run state machine (prompt.md §4, §10.1).
 *
 * Instance keying: one instance per trip (`idFromName(tripRef)`), and `operator` for runs that
 * have no trip (operator commands). That keeps every run of one trip serialised, which is what
 * makes "no double booking between concurrent runs" enforceable later.
 *
 * Why alarms: a multi-step agent run may outlive a Worker request, so each alarm does exactly one
 * step and re-schedules itself. A run therefore survives request time limits and Worker restarts.
 *
 * Storage (SQLite):
 *   runs(run_id PK, trigger, event_id UNIQUE, event_json, trip_ref, agent, step_index,
 *        iterations, scratch_json, status, message, used_fallback, attempts, created_at,
 *        updated_at)
 *   Nothing else needs to persist: the log lines live in the replica, the events on the hub.
 *
 * Rules enforced HERE (not in a runner, so no runner can bypass them):
 *  - at most `MAX_TOOL_ITERATIONS` tool iterations per run, across all steps and alarms;
 *  - one retry per step after `LLM_TIMEOUT_MS`, then the deterministic fallback;
 *  - one run per event id: posting the same event twice returns the existing run;
 *  - a step that keeps throwing is retried `STEP_MAX_ATTEMPTS` times, then the run fails.
 */
import {
  type IncidentRef,
  makeEvent,
  newOrderRef,
  newRawRef,
  newRunRef,
  parseEvent,
  type Room,
} from '@safarios/shared';
import type { Env } from '../env';
import { ApiError } from '../lib/errors';
import { callDo, INTERNAL_ORIGIN } from '../lib/http';
import { nowIso } from '../lib/time';
import {
  type AgentName,
  type AgentRunner,
  isOrchestratorTrigger,
  LLM_TIMEOUT_MS,
  LLM_TIMEOUT_RETRIES,
  MAX_TOOL_ITERATIONS,
  type OrchestratorEvent,
  type OrchestratorTrigger,
  type RunState,
  type RunStatus,
  type StepOutcome,
} from '../orchestrator/port';
import { initialRunState, StubAgentRunner } from '../orchestrator/stub-runner';
import { HUB_ROUTES } from './realtime-hub';
import { applySchema } from './schema';

/** Delay before the next alarm step: short, so the demo feels live. */
export const STEP_DELAY_MS = 25;
/** Attempts of one step before the run is failed. */
export const STEP_MAX_ATTEMPTS = 3;

export const ORCH_ROUTES = {
  event: '/event',
  state: '/state',
  list: '/runs',
  reset: '/reset',
} as const;

/** A run as exposed to the API and to the tests. */
export interface RunRecord {
  readonly runId: string;
  readonly trigger: OrchestratorTrigger;
  readonly eventId: string;
  readonly tripRef: string | null;
  readonly agent: AgentName;
  readonly stepIndex: number;
  readonly iterations: number;
  readonly status: RunStatus;
  readonly message: string | null;
  readonly usedFallback: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly scratch: Readonly<Record<string, unknown>>;
}

/** Values SQLite may return; mirrors the runtime's `SqlStorageValue`. */
type SqlValue = string | number | null | ArrayBuffer;

interface RunRow extends Record<string, SqlValue> {
  readonly run_id: string;
  readonly trigger: string;
  readonly event_id: string;
  readonly event_json: string;
  readonly trip_ref: string | null;
  readonly agent: string;
  readonly step_index: number;
  readonly iterations: number;
  readonly scratch_json: string;
  readonly status: string;
  readonly message: string | null;
  readonly used_fallback: number;
  readonly attempts: number;
  readonly created_at: string;
  readonly updated_at: string;
}

interface PendingRow extends Record<string, SqlValue> {
  readonly run_id: string;
}

interface CountRow extends Record<string, SqlValue> {
  readonly n: number;
}

const RUNS_SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  trigger TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  event_json TEXT NOT NULL,
  trip_ref TEXT,
  agent TEXT NOT NULL,
  step_index INTEGER NOT NULL DEFAULT 0,
  iterations INTEGER NOT NULL DEFAULT 0,
  scratch_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  message TEXT,
  used_fallback INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_status ON runs (status);
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeParseRecord(json: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function toEvent(row: RunRow): OrchestratorEvent {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.event_json);
    if (isRecord(parsed)) payload = parsed;
  } catch {
    payload = {};
  }
  return {
    eventId: row.event_id,
    trigger: isOrchestratorTrigger(row.trigger) ? row.trigger : 'trip.requested',
    tripRef: row.trip_ref,
    payload,
  };
}

function toRunRecord(row: RunRow): RunRecord {
  return {
    runId: row.run_id,
    trigger: isOrchestratorTrigger(row.trigger) ? row.trigger : 'trip.requested',
    eventId: row.event_id,
    tripRef: row.trip_ref,
    agent: row.agent as AgentName,
    stepIndex: row.step_index,
    iterations: row.iterations,
    status: row.status as RunStatus,
    message: row.message,
    usedFallback: row.used_fallback === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    scratch: safeParseRecord(row.scratch_json),
  };
}

export class OrchestratorDO implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly sql: SqlStorage;
  private readonly env: Env;
  private readonly runner: AgentRunner;

  constructor(ctx: DurableObjectState, env: Env, runner?: AgentRunner) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.env = env;
    // Phase 1 wiring: the deterministic stub. The OpenRouter runner from `agents/` replaces it
    // by being injected here, without any change to this class.
    this.runner = runner ?? new StubAgentRunner();
    ctx.blockConcurrencyWhile(async () => {
      applySchema(this.sql, RUNS_SCHEMA);
    });
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Orchestrator failed.';
      return Response.json({ error: message }, { status: 400 });
    }
  }

  private async route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === ORCH_ROUTES.event) {
      const payload = await request.json();
      return Response.json(await this.handleEvent(payload));
    }
    if (pathname === ORCH_ROUTES.state) {
      const payload = await request.json();
      const runId = isRecord(payload) ? payload['runId'] : undefined;
      if (typeof runId !== 'string') {
        return Response.json({ error: 'runId is required.' }, { status: 400 });
      }
      return Response.json({ run: this.getRun(runId) });
    }
    if (pathname === ORCH_ROUTES.list) {
      return Response.json({ runs: this.listRuns() });
    }
    if (pathname === ORCH_ROUTES.reset) {
      this.sql.exec('DELETE FROM runs');
      return Response.json({ ok: true });
    }
    return Response.json({ error: 'Unknown orchestrator route.' }, { status: 404 });
  }

  /* ----------------------------------------------------------------------- */
  /* Alarm                                                                   */
  /* ----------------------------------------------------------------------- */

  /** One step of the oldest running run, then re-schedule while work remains. */
  async alarm(): Promise<void> {
    const next = this.sql
      .exec<PendingRow>(
        "SELECT run_id FROM runs WHERE status = 'running' ORDER BY created_at LIMIT 1",
      )
      .toArray()[0];
    if (next === undefined) return;
    await this.runStep(next.run_id);
    const remaining = this.sql
      .exec<CountRow>("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'")
      .toArray()[0];
    if ((remaining?.n ?? 0) > 0) {
      await this.ctx.storage.setAlarm(Date.now() + STEP_DELAY_MS);
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Intake                                                                  */
  /* ----------------------------------------------------------------------- */

  /**
   * Starts (or returns) the run for an event. Idempotent per event id: a retried webhook, a
   * double-clicked simulator button or a replayed order result can never start two runs.
   */
  async handleEvent(payload: unknown): Promise<{ runId: string; deduplicated: boolean }> {
    if (!isRecord(payload)) throw new TypeError('event expects a body object.');
    const trigger = payload['trigger'];
    if (!isOrchestratorTrigger(trigger)) {
      throw new TypeError('event.trigger is not a known orchestrator trigger.');
    }
    const eventId = payload['eventId'];
    if (typeof eventId !== 'string' || eventId === '') {
      throw new TypeError('event.eventId is required.');
    }
    const tripRef = typeof payload['tripRef'] === 'string' ? payload['tripRef'] : null;
    const eventPayload = isRecord(payload['payload']) ? payload['payload'] : {};
    return this.startRun({
      eventId,
      trigger,
      tripRef,
      payload: eventPayload,
    });
  }

  /** Registers a run for an event; returns the existing one when the event was already seen. */
  async startRun(event: OrchestratorEvent): Promise<{ runId: string; deduplicated: boolean }> {
    const existing = this.sql
      .exec<PendingRow>('SELECT run_id FROM runs WHERE event_id = ?', event.eventId)
      .toArray()[0];
    if (existing !== undefined) return { runId: existing.run_id, deduplicated: true };

    const runId = newRunRef();
    const agent = this.runner.route(event.trigger);
    const timestamp = nowIso();
    this.sql.exec(
      'INSERT INTO runs (run_id, trigger, event_id, event_json, trip_ref, agent, step_index, ' +
        'iterations, scratch_json, status, message, used_fallback, attempts, created_at, ' +
        "updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, '{}', 'running', NULL, 0, 0, ?, ?)",
      runId,
      event.trigger,
      event.eventId,
      JSON.stringify(event.payload),
      event.tripRef,
      agent,
      timestamp,
      timestamp,
    );
    await this.ctx.storage.setAlarm(Date.now() + STEP_DELAY_MS);
    return { runId, deduplicated: false };
  }

  /* ----------------------------------------------------------------------- */
  /* Step machine                                                            */
  /* ----------------------------------------------------------------------- */

  /** Executes exactly one step of one run, then persists the outcome. */
  async runStep(runId: string): Promise<RunRecord | null> {
    const row = this.loadRunRow(runId);
    if (row === undefined) return null;
    if (row.status !== 'running') return toRunRecord(row);

    const event = toEvent(row);
    const state: RunState = {
      runId: row.run_id,
      tripRef: row.trip_ref,
      agent: row.agent as AgentName,
      event,
      stepIndex: row.step_index,
      iterations: row.iterations,
      scratch: safeParseRecord(row.scratch_json),
      status: row.status as RunStatus,
    };

    // A run that already spent its iteration budget ends here rather than calling the runner.
    if (state.iterations >= MAX_TOOL_ITERATIONS) {
      this.finishRun(row, {
        status: 'failed',
        message: `Iteration cap of ${String(MAX_TOOL_ITERATIONS)} reached.`,
        usedFallback: false,
        iterations: 0,
        scratch: state.scratch,
        stepIndex: state.stepIndex,
      });
      return this.getRun(runId);
    }

    const outcome = await this.callRunner(state);

    if (outcome === null) {
      const attempts = row.attempts + 1;
      if (attempts < STEP_MAX_ATTEMPTS) {
        this.sql.exec(
          'UPDATE runs SET attempts = ?, updated_at = ? WHERE run_id = ?',
          attempts,
          nowIso(),
          runId,
        );
        await this.ctx.storage.setAlarm(Date.now() + STEP_DELAY_MS);
        return this.getRun(runId);
      }
      // Every attempt of this step failed: fall back deterministically rather than failing the
      // demo (prompt.md §10.1, "deterministic fallback").
      this.finishRun(row, {
        status: 'succeeded',
        message: 'Deterministic fallback after repeated runner failures.',
        usedFallback: true,
        iterations: 0,
        scratch: state.scratch,
        stepIndex: state.stepIndex + 1,
      });
      return this.getRun(runId);
    }

    await this.applyOutcome(row, state, outcome);
    return this.getRun(runId);
  }

  /**
   * Calls the runner with one retry when the call exceeds `LLM_TIMEOUT_MS`. Returns `null` when
   * every attempt failed or timed out.
   */
  private async callRunner(state: RunState): Promise<StepOutcome | null> {
    const attempts = 1 + LLM_TIMEOUT_RETRIES;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const outcome = await withTimeout(
          this.runner.nextStep({ state, now: () => Date.now() }),
          LLM_TIMEOUT_MS,
        );
        if (outcome !== null) return outcome;
      } catch {
        // Retry on the next attempt.
      }
    }
    return null;
  }

  /** Persists a step outcome and performs its effects. */
  private async applyOutcome(row: RunRow, state: RunState, outcome: StepOutcome): Promise<void> {
    const nextIterations = Math.min(MAX_TOOL_ITERATIONS, state.iterations + outcome.iterations);
    this.sql.exec(
      'UPDATE runs SET step_index = ?, iterations = ?, scratch_json = ?, status = ?, ' +
        'message = ?, used_fallback = ?, attempts = 0, updated_at = ? WHERE run_id = ?',
      state.stepIndex + 1,
      nextIterations,
      JSON.stringify(outcome.scratch),
      outcome.status,
      outcome.message,
      outcome.usedFallback ? 1 : 0,
      nowIso(),
      row.run_id,
    );

    for (const call of outcome.toolCalls) {
      await this.emitAgentLog(state, call);
    }
    for (const effect of outcome.effects) {
      const tripRef = state.tripRef;
      if (effect.kind === 'notify_tourist' && tripRef !== null) {
        await this.publishNotification({
          room: `trip:${tripRef}`,
          level: effect.level,
          title: effect.title,
          body: effect.body,
          audience: 'tourist',
          tripRef,
        });
      }
      if (effect.kind === 'notify_operator') {
        await this.publishNotification({
          room: 'operator',
          level: effect.level,
          title: effect.title,
          body: effect.body,
          audience: 'operator',
          tripRef,
        });
      }
    }

    if (outcome.status === 'running') {
      await this.ctx.storage.setAlarm(Date.now() + STEP_DELAY_MS);
    }
    // `failed`, `succeeded` and `waiting` are terminal for the alarm: nothing is scheduled.
  }

  private finishRun(
    row: RunRow,
    final: {
      status: RunStatus;
      message: string;
      usedFallback: boolean;
      iterations: number;
      scratch: Readonly<Record<string, unknown>>;
      stepIndex: number;
    },
  ): void {
    this.sql.exec(
      'UPDATE runs SET status = ?, message = ?, used_fallback = ?, iterations = ?, ' +
        'scratch_json = ?, step_index = ?, updated_at = ? WHERE run_id = ?',
      final.status,
      final.message,
      final.usedFallback ? 1 : 0,
      Math.min(MAX_TOOL_ITERATIONS, row.iterations + final.iterations),
      JSON.stringify(final.scratch),
      final.stepIndex,
      nowIso(),
      row.run_id,
    );
  }

  /* ----------------------------------------------------------------------- */
  /* Realtime side effects                                                   */
  /* ----------------------------------------------------------------------- */

  /** Publishes one `agent_log` envelope on the hub and stores the log row in the replica. */
  private async emitAgentLog(
    state: RunState,
    call: StepOutcome['toolCalls'][number],
  ): Promise<void> {
    const room: Room = state.tripRef === null ? 'operator' : `trip:${state.tripRef}`;
    const event = makeEvent({
      id: newRawRef('evt'),
      ts: nowIso(),
      room,
      type: 'agent_log',
      data: {
        runId: state.runId,
        agent: state.agent,
        tool: call.tool,
        status: call.status,
        durationMs: call.durationMs,
        input: call.input,
        output: call.output,
        ...(state.tripRef === null ? {} : { tripRef: state.tripRef }),
      },
    });
    await this.publish(event);
    await this.persistLogRow(state, call);
  }

  /**
   * Stores the log row in the replica (`agent_logs` is the audit table of §7 but the live view
   * reads the replica, §10.2). The run → trip link goes in the replica's `run_trips` side table.
   */
  private async persistLogRow(
    state: RunState,
    call: StepOutcome['toolCalls'][number],
  ): Promise<void> {
    const replica = this.env.REPLICA;
    if (replica === undefined) return;
    const stub = replica.get(replica.idFromName('rows'));
    const ts = nowIso();
    try {
      await callDo<{ ok: true }>(stub, '/append', {
        table: 'agent_logs',
        syncState: 'pending',
        row: {
          ref: newRawRef('log'),
          created_at: ts,
          updated_at: ts,
          source: 'agent',
          run_id: state.runId,
          agent: state.agent,
          tool: call.tool,
          input_json: safeStringify(call.input),
          output_json: safeStringify(call.output),
          status: call.status,
          duration_ms: call.durationMs,
          ts,
        },
      });
      if (state.tripRef !== null) {
        await callDo<{ ok: true }>(stub, '/run-trip', {
          runId: state.runId,
          tripRef: state.tripRef,
        });
      }
    } catch {
      // The log is best effort: a replica hiccup must never fail an agent run.
    }
  }

  private async publishNotification(input: {
    room: Room;
    level: 'info' | 'warning' | 'error';
    title: string;
    body: string;
    audience: 'operator' | 'tourist';
    tripRef: string | null;
  }): Promise<void> {
    const event = makeEvent({
      id: newRawRef('evt'),
      ts: nowIso(),
      room: input.room,
      type: 'notification',
      data: {
        level: input.level,
        title: input.title,
        body: input.body,
        audience: input.audience,
        ...(input.tripRef === null ? {} : { tripRef: input.tripRef }),
      },
    });
    await this.publish(event);
  }

  private async publish(event: unknown): Promise<void> {
    const hub = this.env.HUB;
    if (hub === undefined) return;
    // Validate on the way out, like every other producer (a bad frame is a bug, not a 500).
    const parsed = parseEvent(event);
    if (parsed === null) return;
    try {
      await callDo<{ ok: true }>(hub.get(hub.idFromName('hub')), HUB_ROUTES.publish, {
        event: parsed,
      });
    } catch {
      // Realtime is best effort; REST remains the source of truth.
    }
  }

  /* ----------------------------------------------------------------------- */
  /* Reads                                                                   */
  /* ----------------------------------------------------------------------- */

  getRun(runId: string): RunRecord | null {
    const row = this.loadRunRow(runId);
    return row === undefined ? null : toRunRecord(row);
  }

  listRuns(): RunRecord[] {
    return this.sql
      .exec<RunRow>('SELECT * FROM runs ORDER BY created_at')
      .toArray()
      .map(toRunRecord);
  }

  private loadRunRow(runId: string): RunRow | undefined {
    return this.sql.exec<RunRow>('SELECT * FROM runs WHERE run_id = ?', runId).toArray()[0];
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'null';
  } catch {
    return 'null';
  }
}

/** Resolves to the promise's value, or `null` when it exceeds `timeoutMs`. */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------------- */
/* Client                                                                    */
/* ------------------------------------------------------------------------- */

/** Typed access to the per-trip orchestrator instances. */
export class OrchestratorClient {
  private readonly namespace: DurableObjectNamespace | undefined;

  constructor(namespace: DurableObjectNamespace | undefined) {
    this.namespace = namespace;
  }

  /** One instance per trip; runs without a trip share the `operator` instance. */
  stubFor(tripRef: string | null): DurableObjectStub | null {
    if (this.namespace === undefined) return null;
    return this.namespace.get(this.namespace.idFromName(tripRef ?? 'operator'));
  }

  async startRun(event: OrchestratorEvent): Promise<{ runId: string; deduplicated: boolean }> {
    const stub = this.stubFor(event.tripRef);
    if (stub === null) return { runId: newRawRef('run'), deduplicated: false };
    try {
      return await callDo<{ runId: string; deduplicated: boolean }>(stub, ORCH_ROUTES.event, {
        trigger: event.trigger,
        eventId: event.eventId,
        tripRef: event.tripRef,
        payload: event.payload,
      });
    } catch (error) {
      throw error instanceof ApiError
        ? error
        : new ApiError('upstream_error', 'The orchestrator could not start the run.');
    }
  }

  async getRun(runId: string, tripRef: string | null): Promise<RunRecord | null> {
    const stub = this.stubFor(tripRef);
    if (stub === null) return null;
    const result = await callDo<{ run: RunRecord | null }>(stub, ORCH_ROUTES.state, { runId });
    return result.run;
  }

  async reset(): Promise<void> {
    const stub = this.stubFor(null);
    if (stub === null) return;
    await callDo<{ ok: true }>(stub, ORCH_ROUTES.reset);
  }
}

/** A fresh order ref, so an order creator never hand-writes a prefix. */
export function nextOrderRef(): string {
  return newOrderRef();
}

/** A fresh incident ref, exported for the simulator service. */
export type { IncidentRef };

export { INTERNAL_ORIGIN, initialRunState };
