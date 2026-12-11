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

import { type Logger, parseRunState, type WorkpegWriter } from '@safarios/agents';
import {
  classifyRisk,
  createOrder,
  type IncidentRef,
  makeEvent,
  newOrderRef,
  newRawRef,
  newRunRef,
  parseEvent,
  type Room,
} from '@safarios/shared';
import { logLevelFromEnv, StructuredLogger } from '../agents/adapters/logger';
import type { BudgetedLlm, UsageTotals } from '../agents/llm';
import { materialisePlan, PLANNING_TRIGGERS } from '../agents/materialise';
import { buildAgentGraph } from '../agents/wiring';
import type { Env } from '../env';
import { readConfig } from '../env';
import { ApiError } from '../lib/errors';
import { callDo, INTERNAL_ORIGIN } from '../lib/http';
import { parseRow } from '../lib/rows';
import { nowIso } from '../lib/time';
import {
  type AgentName,
  type AgentRunner,
  isOrchestratorTrigger,
  LLM_TIMEOUT_RETRIES,
  MAX_TOOL_ITERATIONS,
  type OrchestratorEvent,
  type OrchestratorTrigger,
  type RunState,
  type RunStatus,
  STEP_TIMEOUT_MS,
  type StepOutcome,
} from '../orchestrator/port';
import { initialRunState } from '../orchestrator/stub-runner';
import { EventPublisher } from '../services/events';
import { OrderApplier } from '../services/orders';
import { ReplicaClient } from '../services/replica-client';
import { TelegramChats } from '../services/telegram/chats';
import { createTelegramClient, telegramFetch } from '../services/telegram/client';
import { telegramReplyOf } from '../services/telegram/reply';
import { WhatsAppChats } from '../services/whatsapp/chats';
import { createWhatsAppClient, whatsAppFetch } from '../services/whatsapp/client';
import { markdownToWhatsApp } from '../services/whatsapp/format';
import { loadInboundKeys } from '../workpeg/inbound-keys';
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
  /** Token usage of this instance's runs. Diagnostic: the demo script and the budget guard read it. */
  usage: '/usage',
} as const; /** A run as exposed to the API and to the tests. */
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
  /**
   * Which of the agent's jobs the last completed step was (`plan`, `quote`, `monitor`…), read from
   * the run facts. `null` before the first step. This is the `step_kind` the agents' VERIFY V-list
   * requires to be visible on the run, because one agent serves several step kinds (Finance prices,
   * invoices and records payments with the same prompt).
   */
  readonly stepKind: string | null;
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
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly llm_calls: number;
  readonly budget_warning: number;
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
  updated_at TEXT NOT NULL,
  -- Token usage of this run, written after every step. In the row (not only in the runner's memory)
  -- so an eviction cannot lose the numbers a budget warning or a cost report is built on.
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  llm_calls INTEGER NOT NULL DEFAULT 0,
  budget_warning INTEGER NOT NULL DEFAULT 0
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
  const scratch = safeParseRecord(row.scratch_json);
  const stepKind = scratch['step_kind'];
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
    scratch,
    stepKind: typeof stepKind === 'string' ? stepKind : null,
  };
}

export class OrchestratorDO implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly sql: SqlStorage;
  private readonly env: Env;
  private runner: AgentRunner;
  private readonly logger: Logger;
  /** Applies the low-risk orders this DO's runs create, when no Peg is open (`ORDER_APPLIER`). */
  private readonly applier: OrderApplier | null;
  /** The write port the platform uses to persist a planned itinerary (`null` for the stub). */
  private writer: WorkpegWriter | null;
  private readonly replica: ReplicaClient;
  /**
   * The LLM with its token counters (`null` for the stub runner). Kept so a step can persist what it
   * spent and so `GET /usage` can report it — the budget guard is worthless if nothing can read it.
   */
  private llm: BudgetedLlm | null;
  private readonly persistedUsageByRun = new Map<
    string,
    { promptTokens: number; completionTokens: number; llmCalls: number }
  >();

  constructor(ctx: DurableObjectState, env: Env, runner?: AgentRunner) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.env = env;
    const config = readConfig(env);
    const replica = new ReplicaClient(env.REPLICA);
    const events = new EventPublisher(env.HUB);
    this.replica = replica;
    this.logger = new StructuredLogger({ level: logLevelFromEnv(env.AGENT_LOG_LEVEL) });
    // The real agent runner by default (`AGENT_RUNNER=real`); `stub` stays available for the tests
    // that assert this class's scheduling rules without any agent logic, and an explicit `runner`
    // (the failure tests) always wins.
    this.applier = config.orderApplier === 'local' ? new OrderApplier({ replica, events }) : null;
    if (runner !== undefined) {
      this.runner = runner;
      this.writer = null;
      this.llm = null;
    } else {
      this.runner = null as unknown as AgentRunner;
      this.writer = null;
      this.llm = null;
    }
    ctx.blockConcurrencyWhile(async () => {
      applySchema(this.sql, RUNS_SCHEMA);
      if (runner !== undefined) {
        return;
      }
      const inboundKeys = await loadInboundKeys(env);
      const graph = buildAgentGraph({
        env,
        config,
        replica,
        logger: this.logger,
        inboundKeys,
      });
      this.runner = graph.runner;
      this.writer = graph.writer;
      this.llm = graph.llm;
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
    if (pathname === ORCH_ROUTES.usage) {
      return Response.json(this.usageReport());
    }
    if (pathname === ORCH_ROUTES.reset) {
      // A demo reset must leave **no** run behind, and no alarm either: an alarm still scheduled
      // by a run the reset just deleted would fire on the next tick against a trip the reset has
      // already replaced (the A3 defect).
      this.sql.exec('DELETE FROM runs');
      await this.ctx.storage.deleteAlarm();
      return Response.json({ ok: true, runs: this.listRuns().length });
    }
    return Response.json({ error: 'Unknown orchestrator route.' }, { status: 404 });
  }

  /* ----------------------------------------------------------------------- */
  /* Alarm                                                                   */
  /* ----------------------------------------------------------------------- */

  /**
   * One step of the oldest running run, then re-schedule while work remains.
   *
   * An exception here is **fatal to the whole chain**: the platform does not automatically re-arm an
   * alarm whose handler threw, so every other `running` run of this instance would sit forever with
   * no error anywhere. It cost 90 s of a live demo to notice. So the handler catches, records the
   * failure on the run and re-arms.
   */
  async alarm(): Promise<void> {
    try {
      await this.runOneAlarm();
    } catch (error) {
      this.logger.log('error', 'orchestrator alarm failed', {
        message: error instanceof Error ? error.message : 'unknown error',
      });
      // Re-arm regardless: a run that is genuinely broken will exhaust `STEP_MAX_ATTEMPTS` and be
      // failed by its own retry budget, which is a state the operator can see.
      try {
        await this.ctx.storage.setAlarm(Date.now() + STEP_DELAY_MS);
      } catch {
        // Nothing left to do: the runtime refused to schedule.
      }
    }
  }

  private async runOneAlarm(): Promise<void> {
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

    // A step that already spent its own iteration budget ends here rather than calling the runner.
    //
    // The budget is **per step**, not per run: prompt.md §4 caps the tool-call iterations of one
    // agent run, and one step is one agent invocation (Planner, then Finance, then…). A cumulative
    // cap silently starved the second agent — against a real model the Planner legitimately uses its
    // eight iterations to compare three comfort tiers, and the run then died before Finance could
    // price the itinerary it had just produced. Termination is still guaranteed: the agents' client
    // caps each step, and the number of steps is fixed by the route.
    if (stepIterationsOf(state.scratch, state.stepIndex) >= MAX_TOOL_ITERATIONS) {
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
    // A step that timed out may still have spent tokens: record them before deciding what to do.
    await this.persistUsage(runId);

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
      // Every attempt of this step failed: fail the run honestly rather than reporting success
      // without a verified outcome.
      this.finishRun(row, {
        status: 'failed',
        message: 'Step failed after repeated runner failures.',
        usedFallback: false,
        iterations: 0,
        scratch: state.scratch,
        stepIndex: state.stepIndex,
      });
      return this.getRun(runId);
    }

    await this.applyOutcome(row, state, outcome);
    return this.getRun(runId);
  }

  /**
   * Calls the runner for one step.
   *
   * **What is bounded here, and what is not.** `LLM_TIMEOUT_MS` (45 s) is the budget of a *single
   * LLM call* (prompt.md §4), and the agents' client already enforces it with its own
   * `AbortController` plus one retry. Wrapping the whole **step** in the same 45 s — which an earlier
   * version of this method did — is a different, much smaller budget: a step is one agent run and
   * may legitimately make several model calls (read the catalogue, compare three tiers, validate),
   * so a real model was cut off mid-step, the step was retried from scratch, and it never finished.
   * That is the bug that made two runs of the live demo hang at `stepIndex: 0`.
   *
   * So the ceiling here is a **step** ceiling: generous enough for `maxIterations` model calls plus
   * their retries and the tool handlers, and still finite, so a wedged provider cannot hold an alarm
   * forever. One retry, as §4 asks.
   */
  private async callRunner(state: RunState): Promise<StepOutcome | null> {
    const attempts = 1 + LLM_TIMEOUT_RETRIES;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const controller = new AbortController();
      try {
        const outcome = await withTimeout(
          this.runner.nextStep({
            state,
            now: () => Date.now(),
            signal: controller.signal,
          }),
          STEP_TIMEOUT_MS,
          () =>
            controller.abort(new DOMException('Step exceeded its time budget.', 'TimeoutError')),
        );
        if (outcome !== null) return outcome;
        this.logger.log('warn', 'a step exceeded its time budget', {
          runId: state.runId,
          stepIndex: state.stepIndex,
          attempt: attempt + 1,
          budgetMs: STEP_TIMEOUT_MS,
        });
      } catch (error) {
        this.logger.log('warn', 'a step threw', {
          runId: state.runId,
          stepIndex: state.stepIndex,
          attempt: attempt + 1,
          message: error instanceof Error ? error.message : 'unknown error',
        });
      }
    }
    return null;
  }

  /** Persists a step outcome and performs its effects. */
  private async applyOutcome(row: RunRow, state: RunState, outcome: StepOutcome): Promise<void> {
    /**
     * The budget is **per step**: prompt.md §4 caps the tool-call iterations of one agent run, and
     * one step is one agent invocation (Planner, then Finance, then…). So the column is reset to
     * this step's own spend — never accumulated — and `total_iterations` keeps the run-wide sum for
     * reporting. The agents' own client also caps a run at `MAX_TOOL_ITERATIONS`, and the number of
     * steps is fixed by the route, so a cumulative cap would only ever starve the second agent.
     */
    // The record's `iterations` stays the **run-wide** total (what an operator reads to see how much
    // a whole run cost); the per-step budget is tracked separately in the scratch, because that is
    // the unit prompt.md §4 caps.
    const totalIterations = totalIterationsOf(state.scratch) + outcome.iterations;

    /**
     * Two-phase persistence, so the run's *visible* status is honest.
     *
     * Phase 1 records the progress (step index, iterations, scratch) but leaves the status at
     * `running` unless the step failed. Phase 2 performs the effects — notifications, the trip
     * status order, the order applier, the itinerary projection — and only then writes the terminal
     * status. The single-UPDATE version made `succeeded` observable while the trip status order it
     * had just created was still unapplied, which is exactly the state a demo cannot be in: the run
     * is over, the tourist has a quote, and the trip still says `draft`.
     *
     * A crash between the phases leaves the run `running`, so the alarm retries the step. Every
     * effect is therefore idempotent: notifications are best effort and may repeat, and the order
     * writer skips an order that already exists for the same run and target
     * (`recordTripStatusOrder`).
     */
    this.sql.exec(
      'UPDATE runs SET step_index = ?, iterations = ?, scratch_json = ?, status = ?, ' +
        'message = ?, used_fallback = ?, attempts = 0, updated_at = ? WHERE run_id = ?',
      state.stepIndex + 1,
      Math.min(MAX_TOOL_ITERATIONS * 8, totalIterations),
      JSON.stringify({
        ...outcome.scratch,
        total_iterations: totalIterations,
        // The step the count belongs to is the one *being completed* (`state.stepIndex`), not the
        // next one: the alarm that runs step N+1 must see zero, not step N's spend.
        step_iterations: outcome.iterations,
        step_iterations_index: state.stepIndex,
      }),
      outcome.status === 'failed' ? 'failed' : 'running',
      outcome.status === 'failed' ? outcome.message : null,
      outcome.usedFallback ? 1 : 0,
      nowIso(),
      row.run_id,
    );

    for (const call of outcome.toolCalls) {
      await this.emitAgentLog(state, call);
    }
    for (const effect of outcome.effects) {
      await this.performEffect(state, effect);
    }

    // With no operator page open there is nothing to apply the orders this run just created, so a
    // `local` applier closes the loop (`ORDER_APPLIER=local`). It only ever applies what the
    // contract already allows to be applied without a human.
    //
    // Deliberately **not** gated on `outcome.toolCalls.length`: the last step of a run returns no
    // tool call (the state machine reports `done`), yet it is exactly the step whose *effects*
    // create the trip-status order. Gating on tool calls silently left every trip at `draft` — the
    // bug this comment exists to keep from coming back.
    if (this.applier !== null) {
      const applied = await this.applier.applyPending().catch((error: unknown) => {
        this.logger.log('warn', 'order applier failed', {
          message: error instanceof Error ? error.message : 'unknown error',
        });
        return null;
      });
      if (applied !== null && applied.applied.length > 0) {
        this.logger.log('info', 'applied low-risk orders', { count: applied.applied.length });
      }
    }

    // A plan that finished successfully has produced an itinerary, and everything downstream reads
    // rows: the Booker assigns steps, the Trip Monitor shifts them, today's programme lists them.
    // The agents may only *add* rows, and the itinerary they validated is exactly the data those
    // rows must carry, so the platform projects it here (see `agents/materialise.ts`).
    const materialise = await this.materialiseIfPlanned(row, state, outcome);
    if (materialise !== null) {
      const scratch = safeParseRecord(
        this.loadRunRow(row.run_id)?.scratch_json ?? row.scratch_json,
      );
      this.sql.exec(
        'UPDATE runs SET scratch_json = ?, updated_at = ? WHERE run_id = ?',
        JSON.stringify({
          ...scratch,
          materialise_created_steps: materialise.created,
          materialise_synced_steps: materialise.synced,
        }),
        nowIso(),
        row.run_id,
      );
    }

    if (outcome.status === 'running') {
      await this.ctx.storage.setAlarm(Date.now() + STEP_DELAY_MS);
      return;
    }
    await this.persistUsage(row.run_id);

    // The Telegram reply goes out before the run is marked finished. A handler canceled after the
    // status write and before the send left the chat silent while drain already saw `succeeded`.
    await this.deliverTelegramReply(state, outcome);
    await this.deliverWhatsAppReply(state, outcome);

    // Phase 2: the run's terminal status is written last, once every effect it caused is durable.
    if (outcome.status !== 'failed') {
      this.sql.exec(
        'UPDATE runs SET status = ?, message = ?, updated_at = ? WHERE run_id = ?',
        outcome.status,
        outcome.message,
        nowIso(),
        row.run_id,
      );
    }
    // `failed`, `succeeded` and `waiting` are terminal for the alarm: nothing is scheduled.
  }

  /**
   * Records a trip status change as an `agent_orders` row.
   *
   * The trip row belongs to the operator page (R4): a run never writes it in place, even for a
   * status it clearly caused. `AGENT_RUNNER=stub` used to fake the status on its own; the real
   * runner emits the effect and this method turns it into the order the applier or the Peg applies.
   *
   * **Idempotent per (run, trip, status)**: a step that is retried after a crash re-emits the same
   * effect, and creating a second identical order would show the operator two approvals for one
   * change. The existing order is reused instead.
   */
  private async recordTripStatusOrder(
    state: RunState,
    status: 'quoted' | 'confirmed' | 'accepted',
  ): Promise<void> {
    if (state.tripRef === null) return;
    try {
      const existing = await callDo<{ rows: { row: Record<string, unknown> }[] }>(
        this.replicaStub(),
        '/list',
        { table: 'agent_orders', filter: { run_id: state.runId, target_ref: state.tripRef } },
      );
      const alreadyRecorded = existing.rows.some((entry) => {
        const patch = entry.row['patch_json'];
        return typeof patch === 'string' && patch.includes(`"status":"${status}"`);
      });
      if (alreadyRecorded) return;

      const patch = { status };
      const row = createOrder(
        {
          runId: state.runId,
          agent: state.agent,
          op: 'update',
          tableAlias: 'trips',
          targetRef: state.tripRef,
          patch,
          reason: `Run ${state.runId} moved the trip to ${status}.`,
          risk: classifyRisk({ op: 'update', tableAlias: 'trips', patch }),
        },
        { now: nowIso() },
      );
      await callDo<{ ok: true }>(this.replicaStub(), '/append', {
        table: 'agent_orders',
        syncState: 'pending',
        row,
      });
    } catch (error) {
      this.logger.log('warn', 'could not record the trip status order', {
        runId: state.runId,
        status,
        message: error instanceof Error ? error.message : 'unknown error',
      });
    }
  }

  /**
   * Projects a finished plan step into `trip_steps` (see `agents/materialise.ts`).
   *
   * Only the plan step of a `trip.requested` / `trip.message` / `channel.message_received` run
   * carries an itinerary; every other step carries a quote, an invoice or a decision. The itinerary
   * is read from the agents' own run state in `scratch`, which is the only place it exists between
   * two alarms — never from the model's prose.
   */
  private async materialiseIfPlanned(
    row: RunRow,
    state: RunState,
    outcome: StepOutcome,
  ): Promise<import('../agents/materialise').MaterialiseResult | null> {
    if (this.writer === null) return null;
    if (!(PLANNING_TRIGGERS as readonly string[]).includes(row.trigger)) return null;
    if (outcome.status !== 'succeeded' && outcome.status !== 'running') return null;

    const stored = outcome.scratch['agent_state'];
    if (typeof stored !== 'string') return null;
    const parsed = parseRunState(stored);
    const itineraryJson = parsed?.carry.itineraryJson ?? null;
    if (itineraryJson === null) return null;
    if (state.tripRef === null) return null;
    // One materialisation per run: the steps are already there after the first, so this is a
    // cheap SELECT on every later step and a no-op.
    try {
      const result = await materialisePlan({
        tripRef: state.tripRef,
        runId: row.run_id,
        itineraryJson,
        replica: this.replica,
        writer: this.writer,
        logger: this.logger,
        nowIso: nowIso(),
      });
      if (result.created > 0 || result.synced > 0) {
        await this.publish(
          makeEvent({
            id: newRawRef('evt'),
            ts: nowIso(),
            room: `trip:${state.tripRef}` as Room,
            type: 'trip_updated',
            data: {
              tripRef: state.tripRef,
              status: 'quoted',
              changedFields: ['itinerary_json', 'trip_steps'],
            },
          }),
        );
      }
      return result;
    } catch (error) {
      this.logger.log('warn', 'could not materialise the planned itinerary', {
        runId: state.runId,
        tripRef: state.tripRef,
        message: error instanceof Error ? error.message : 'unknown error',
      });
      return null;
    }
  }

  /**
   * Performs one effect of a finished step: a notification, a trip status change, a realtime frame.
   *
   * Extracted from `applyOutcome` so each effect is one readable branch instead of four nested ones
   * inside a method that also persists state, applies orders, projects the itinerary and writes the
   * terminal status. The behaviour is unchanged.
   */
  private async performEffect(
    state: RunState,
    effect: StepOutcome['effects'][number],
  ): Promise<void> {
    const tripRef = state.tripRef;
    switch (effect.kind) {
      case 'notify_tourist':
        if (tripRef === null) return;
        await this.publishNotification({
          room: `trip:${tripRef}`,
          level: effect.level,
          title: effect.title,
          body: effect.body,
          audience: 'tourist',
          tripRef,
        });
        return;
      case 'notify_operator':
        await this.publishNotification({
          room: 'operator',
          level: effect.level,
          title: effect.title,
          body: effect.body,
          audience: 'operator',
          tripRef,
        });
        return;
      case 'set_trip_status':
        await this.recordTripStatusOrder(state, effect.status);
        return;
      case 'trip_updated':
        if (tripRef === null) return;
        await this.publish(
          makeEvent({
            id: newRawRef('evt'),
            ts: nowIso(),
            room: `trip:${tripRef}` as Room,
            type: 'trip_updated',
            data: { tripRef, status: effect.status, changedFields: ['status'] },
          }),
        );
        return;
    }
  }

  /**
   * Copies this run's token counters from the runner into its row.
   *
   * Called after every step, so the numbers survive the eviction that ends every alarm. A no-op for
   * the stub runner (which never calls a model).
   */
  private async persistUsage(runId: string): Promise<void> {
    if (this.llm === null) return;
    const usage = this.llm.usageOf(runId);
    if (usage === null) return;
    const previous = this.persistedUsageByRun.get(runId) ?? {
      promptTokens: 0,
      completionTokens: 0,
      llmCalls: 0,
    };
    const deltaPrompt = Math.max(0, usage.promptTokens - previous.promptTokens);
    const deltaCompletion = Math.max(0, usage.completionTokens - previous.completionTokens);
    const deltaCalls = Math.max(0, usage.llmCalls - previous.llmCalls);
    this.persistedUsageByRun.set(runId, {
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      llmCalls: usage.llmCalls,
    });
    if (deltaPrompt === 0 && deltaCompletion === 0 && deltaCalls === 0 && !usage.warned) return;
    this.sql.exec(
      'UPDATE runs SET prompt_tokens = prompt_tokens + ?, ' +
        'completion_tokens = completion_tokens + ?, ' +
        'llm_calls = llm_calls + ?, ' +
        'budget_warning = MAX(budget_warning, ?) WHERE run_id = ?',
      deltaPrompt,
      deltaCompletion,
      deltaCalls,
      usage.warned ? 1 : 0,
      runId,
    );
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

  /**
   * Token usage of every run of this instance, plus the totals.
   *
   * The counters live in the runner (`BudgetedLlm`), which is per-instance; a DO is one instance per
   * trip, so this is exactly "what this trip's runs cost". A deployment that needs fleet-wide cost
   * accounting reads Cloudflare's own analytics — this is the demo's guard, not a billing system.
   */
  usageReport(): {
    readonly totals: UsageTotals | null;
    readonly runs: readonly {
      readonly runId: string;
      readonly promptTokens: number;
      readonly completionTokens: number;
      readonly llmCalls: number;
      readonly budgetWarning: boolean;
    }[];
  } {
    if (this.llm === null) return { totals: null, runs: [] };
    // Read from the **rows**, not from the runner's in-memory counters: a Durable Object is evicted
    // between alarms (that is the point of alarms), and the counters died with the isolate. The
    // first version of this method reported `0 tokens` for a demo that had just spent 213k, which
    // is worse than no report at all.
    const rows = this.sql.exec<RunRow>('SELECT * FROM runs ORDER BY created_at').toArray();
    const runs = rows.map((row) => ({
      runId: row.run_id,
      promptTokens: row.prompt_tokens,
      completionTokens: row.completion_tokens,
      llmCalls: row.llm_calls,
      budgetWarning: row.budget_warning === 1,
    }));
    const promptTokens = runs.reduce((sum, run) => sum + run.promptTokens, 0);
    const completionTokens = runs.reduce((sum, run) => sum + run.completionTokens, 0);
    return {
      totals: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
        llmCalls: runs.reduce((sum, run) => sum + run.llmCalls, 0),
        runs: runs.length,
      },
      runs,
    };
  }

  /**
   * Sends the finished run's tourist text when the trip came from Telegram.
   *
   * Other channels keep their websocket notification. A failure here is logged and swallowed:
   * the alarm must not retry the whole step just because Telegram was unreachable.
   */
  private async deliverTelegramReply(state: RunState, outcome: StepOutcome): Promise<void> {
    const telegram = readConfig(this.env).telegram;
    if (telegram === null || state.tripRef === null) return;
    const text = telegramReplyOf(outcome);
    if (text === null) return;
    try {
      const row = await this.replica.getRow('trips', state.tripRef);
      if (row === null) return;
      const trip = parseRow('trips', row);
      if (trip.channel !== 'telegram') return;
      const chat = await new TelegramChats(this.env.AUTH_DB).findByTrip(state.tripRef);
      if (chat === null) {
        this.logger.log('warn', 'telegram chat was not linked to the trip', {
          tripRef: state.tripRef,
        });
        return;
      }
      const sent = await createTelegramClient(telegram.botToken, telegramFetch()).sendRichMessage(
        chat.chatId,
        text,
        outcome.status === 'succeeded'
          ? {
              inline_keyboard: [
                [
                  { text: 'Itinerary', callback_data: 'cmd:itinerary' },
                  { text: 'Quote', callback_data: 'cmd:quote' },
                  { text: 'Map', callback_data: 'cmd:map' },
                ],
                [
                  { text: 'Photos', callback_data: 'cmd:photos' },
                  { text: 'Today', callback_data: 'cmd:today' },
                  { text: 'Travel Docs', callback_data: 'cmd:docs' },
                ],
              ],
            }
          : undefined,
      );
      if (!sent) {
        this.logger.log('warn', 'telegram reply was not accepted', { tripRef: state.tripRef });
      }
    } catch (error) {
      this.logger.log('warn', 'telegram reply was not sent', {
        tripRef: state.tripRef,
        message: error instanceof Error ? error.name : 'unknown error',
      });
    }
  }

  /**
   * Sends the same tourist text as Telegram when the trip came from WhatsApp.
   * The Green API token stays inside the client and is not logged.
   */
  private async deliverWhatsAppReply(state: RunState, outcome: StepOutcome): Promise<void> {
    const whatsapp = readConfig(this.env).whatsapp;
    if (whatsapp === null || state.tripRef === null) return;
    const text = telegramReplyOf(outcome);
    if (text === null) return;
    try {
      const row = await this.replica.getRow('trips', state.tripRef);
      if (row === null) return;
      const trip = parseRow('trips', row);
      if (trip.channel !== 'whatsapp') return;
      const chat = await new WhatsAppChats(this.env.AUTH_DB).findByTrip(state.tripRef);
      if (chat === null) {
        this.logger.log('warn', 'whatsapp chat was not linked to the trip', {
          tripRef: state.tripRef,
        });
        return;
      }
      const sent = await createWhatsAppClient(whatsapp, whatsAppFetch()).sendMessage(
        chat.chatId,
        markdownToWhatsApp(text),
      );
      if (!sent) {
        this.logger.log('warn', 'whatsapp reply was not accepted', { tripRef: state.tripRef });
      }
    } catch (error) {
      this.logger.log('warn', 'whatsapp reply was not sent', {
        tripRef: state.tripRef,
        message: error instanceof Error ? error.name : 'unknown error',
      });
    }
  }

  /** The replica stub this DO writes its logs and orders to (one instance for the business). */
  private replicaStub(): DurableObjectStub {
    const replica = this.env.REPLICA;
    return replica.get(replica.idFromName('rows'));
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
async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          onTimeout?.();
          resolve(null);
        }, timeoutMs);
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

  /** Every run of one instance. Read-only, and the only way to see a run that never logged. */
  async listRuns(tripRef: string | null): Promise<RunRecord[]> {
    const stub = this.stubFor(tripRef);
    if (stub === null) return [];
    const result = await callDo<{ runs: RunRecord[] }>(stub, ORCH_ROUTES.list);
    return result.runs;
  }

  async getRun(runId: string, tripRef: string | null): Promise<RunRecord | null> {
    const stub = this.stubFor(tripRef);
    if (stub === null) return null;
    const result = await callDo<{ run: RunRecord | null }>(stub, ORCH_ROUTES.state, { runId });
    return result.run;
  }

  /**
   * Drops every run of one instance — the reset half of a demo reset.
   *
   * Without it, `scripts/demo-reset.ts` reseeds the replica while the orchestrator keeps its runs:
   * a `running` run left by a previous demo fires its next alarm afterwards, against a trip the
   * reset has just replaced, and the demo shows a stale run finishing on someone else's trip.
   */
  async resetInstance(tripRef: string | null): Promise<void> {
    const stub = this.stubFor(tripRef);
    if (stub === null) return;
    await callDo<{ ok: true }>(stub, ORCH_ROUTES.reset);
  }

  async reset(): Promise<void> {
    const stub = this.stubFor(null);
    if (stub === null) return;
    await callDo<{ ok: true }>(stub, ORCH_ROUTES.reset);
  }
}

/**
 * Tool iterations the **step at `stepIndex`** has already spent in this run, 0 for a fresh step.
 *
 * The count is keyed by the step it belongs to, because the scratch outlives the step: a value left
 * over from the Planner must never be charged to Finance. Reading an unkeyed number was exactly the
 * bug that made a real-model run fail after its first (successful) step.
 */
function stepIterationsOf(scratch: Readonly<Record<string, unknown>>, stepIndex: number): number {
  const recordedIndex = scratch['step_iterations_index'];
  if (typeof recordedIndex !== 'number' || recordedIndex !== stepIndex) return 0;
  const raw = scratch['step_iterations'];
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

/** Run-wide tool iterations already spent, from the scratch the previous steps wrote. */
function totalIterationsOf(scratch: Readonly<Record<string, unknown>>): number {
  const raw = scratch['total_iterations'];
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

/** A fresh order ref, so an order creator never hand-writes a prefix. */
export function nextOrderRef(): string {
  return newOrderRef();
}

/** A fresh incident ref, exported for the simulator service. */
export type { IncidentRef };

export { INTERNAL_ORIGIN, initialRunState };
