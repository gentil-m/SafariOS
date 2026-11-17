/**
 * Agent wiring: from the Worker's bindings to a ready runner (prompt.md §4, §10.1).
 *
 * One place decides *which* runner an `OrchestratorDO` gets, and builds everything the agents
 * need from services that already exist. The point of putting it here rather than inside the DO is
 * that the smoke script and the end-to-end test wire the same graph, so "it works in the test"
 * means "it works in the Worker".
 *
 *   Env ─┬─ config.llm ────────────► createBudgetedLlm ──► AgentSet (6 agents)
 *        ├─ REPLICA ──► ReplicaClient ──► ReplicaReaderAdapter
 *        ├─ WORKPEG_INBOUND_KEYS ──► WorkpegWriter ──► WorkpegWriterAdapter
 *        ├─ HUB ──► HubEventBus
 *        ├─ (clock) ──► KigaliClock          (Africa/Kigali, §18)
 *        ├─ generated/templates ──► parseTemplates ──► AgentContext.templates (R12)
 *        └─ AGENT_RUNNER ──► StubAgentRunner | RealAgentRunner
 *
 * The templates are parsed **eagerly** and loudly: an invalid `templates.json` must fail the
 * deployment, not a Planner run at 10:04 on demo day.
 */
import {
  type AgentContext,
  type AgentTemplate,
  type Clock,
  createAgents,
  type FetchLike,
  type Logger,
  type PaymentProviderPort,
  parseTemplates,
  type WorkpegWriter as WorkpegWriterPort,
} from '@safarios/agents';
import type { CreateOrderInput } from '@safarios/shared';
import { type Config, type Env, readInboundKeys } from '../env';
import { TEMPLATE_ROWS } from '../generated/templates';
import type { AgentRunner } from '../orchestrator/port';
import { FailingAgentRunner, StubAgentRunner } from '../orchestrator/stub-runner';
import type { ReplicaClient } from '../services/replica-client';
import { WorkpegWriter as InboundWorkpegWriter } from '../workpeg/writer';
import { KigaliClock } from './adapters/clock';
import { HubEventBus } from './adapters/events';
import { logLevelFromEnv, StructuredLogger } from './adapters/logger';
import { ReplicaReaderAdapter } from './adapters/replica-reader';
import { WorkpegWriterAdapter } from './adapters/writer';
import { type BudgetedLlm, createBudgetedLlm } from './llm';
import { createRealAgentRunner, RealAgentRunner } from './real-runner';
import { scriptedLlm } from './test-seams';

/** The four prepared templates, parsed once per isolate (they are immutable data). */
let templateCache: readonly AgentTemplate[] | null = null;

/** The templates every run receives. Throws on a malformed `templates.json` — at startup, once. */
export function loadTemplates(): readonly AgentTemplate[] {
  if (templateCache === null) templateCache = parseTemplates(TEMPLATE_ROWS);
  return templateCache;
}

export interface AgentGraph {
  readonly runner: AgentRunner;
  readonly logger: Logger;
  /** Present only when the real runner is selected. */
  readonly llm: BudgetedLlm | null;
  readonly clock: Clock;
  readonly templates: readonly AgentTemplate[];
  /** Tool-call counter of the runner that ran, for the run record and the smoke report. */
  readonly runnerName: string;
  /**
   * The write port the platform uses when it must persist an agent artefact itself (the planned
   * itinerary as `trip_steps`). `null` for the stub runner, which produces no artefacts.
   */
  readonly writer: WorkpegWriterPort | null;
}

export interface BuildGraphOptions {
  readonly env: Env;
  readonly config: Config;
  readonly replica: ReplicaClient;
  readonly logger?: Logger;
  /** Injected by a test that wants a specific runner (e.g. `FailingAgentRunner`). */
  readonly runner?: AgentRunner;
  readonly payments?: PaymentProviderPort;
  /** Fake the clock in a test or the smoke script. */
  readonly clock?: Clock;
  /** Overrides the agent set (a scripted LLM in the e2e test lives here). */
  readonly agents?: ReturnType<typeof createAgents>;
  /** Scripted fetch for the LLM client; the e2e test's model stub plugs in here. */
  readonly fetchImpl?: FetchLike;
}

/**
 * Builds the whole agent graph for one orchestrator instance.
 *
 * `AGENT_RUNNER=stub` keeps the deterministic Phase-1 runner available for the tests that assert
 * the DO's scheduling rules without any agent logic; `real` (the default) is the product path.
 */
export function buildAgentGraph(options: BuildGraphOptions): AgentGraph {
  const logger =
    options.logger ?? new StructuredLogger({ level: logLevelFromEnv(options.env.AGENT_LOG_LEVEL) });
  const clock = options.clock ?? new KigaliClock();
  const templates = loadTemplates();

  if (options.runner !== undefined) {
    return {
      runner: options.runner,
      logger,
      llm: null,
      clock,
      templates,
      runnerName: options.runner.name,
      writer: null,
    };
  }

  if (options.config.agentRunner === 'stub') {
    logger.log('warn', 'orchestrator runs the stub agent runner', {
      reason: 'AGENT_RUNNER=stub',
      consequence: 'tool calls are fabricated; no agent logic, no LLM',
    });
    return {
      runner: new StubAgentRunner(),
      logger,
      llm: null,
      clock,
      templates,
      runnerName: 'stub',
      writer: null,
    };
  }

  const llm = createBudgetedLlm({
    config: options.config.llm,
    logger,
    tokenBudget: options.config.llm?.tokenBudget ?? 20_000,
    fetchImpl: options.fetchImpl ?? scriptedLlm() ?? undefined,
  });
  const agents = options.agents ?? createAgents(llm.llm);

  const inbound = new InboundWorkpegWriter({
    ...(options.config.workpegInboundUrl === ''
      ? {}
      : { inboundUrl: options.config.workpegInboundUrl }),
    keys: readInboundKeys(options.env),
  });

  const writer = new WorkpegWriterAdapter({
    replica: options.replica,
    inbound,
    logger,
    // In `local-seed` mode there is no Peg: everything stays in the replica.
    mirrorToWorkpeg: options.config.dataMode === 'workpeg',
  });

  const reader = new ReplicaReaderAdapter(options.replica);
  const events = new HubEventBus(options.env.HUB, logger);

  const orderWriter = async (order: CreateOrderInput): Promise<{ ref: string }> => {
    const appended = await writer.appendOrder(order);
    return { ref: appended.ref };
  };

  const runner = createRealAgentRunner({
    components: { replica: reader, writer, events, clock, logger, templates },
    agents,
    replica: options.replica,
    orderWriter,
    logger,
    ...(options.payments === undefined ? {} : { payments: options.payments }),
  });

  logger.log('info', 'orchestrator runs the real agent runner', {
    model: options.config.llm?.model ?? null,
    baseUrl: options.config.llm?.baseUrl ?? null,
    // Never the key: only whether one exists, which is what an operator needs to know.
    keyConfigured: options.config.llm !== null,
    tokenBudget: options.config.llm?.tokenBudget ?? null,
    templateCount: templates.length,
    runner: runner.name,
  });

  return { runner, logger, llm, clock, templates, runnerName: runner.name, writer };
}

/** Builds the runner alone, for the places that only need to route (the DO's `startRun`). */
export function buildRunner(options: BuildGraphOptions): AgentRunner {
  return buildAgentGraph(options).runner;
}

export type { AgentContext };
export { FailingAgentRunner, RealAgentRunner, StubAgentRunner };
