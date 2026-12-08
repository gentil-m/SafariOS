/**
 * The LLM runner for the Worker, with token accounting and a per-run budget guard
 * (prompt.md §4, §6.4; brief §F).
 *
 * Three jobs, all of them at the one seam the agents already expose (`LlmRunner`):
 *
 *  1. **build the client from configuration** — region, model id and credentials come from bindings,
 *     so switching a Mistral model or AWS region is an env change (§6.4);
 *  2. **no credentials ⇒ the deterministic path, cleanly** — `failingLlmRunner()` reports
 *     `reason: 'no_config'` and every agent falls back to its deterministic code, which is how a
 *     keyless CI run and a broken-key demo both still finish a trip. Which path was taken is logged
 *     once per run, loudly;
 *  3. **measure the money** — every LLM turn's `usage` is accumulated per run, and a run that
 *     crosses `AGENT_TOKEN_BUDGET` logs a warning with the actual numbers. That is the budget guard:
 *     the demo's prepaid balance is small, and a runaway tool loop must be visible, not silent.
 *
 * The accounting lives here rather than in `agents/` because it is an operational concern of the
 * host (the Worker knows the budget, the model price and the log sink), and because `agents/`
 * must stay pure.
 */

import type { Logger } from '@safarios/agents';
import {
  BedrockClient,
  type BedrockConfig,
  type FetchLike,
  LLM_TIMEOUT_MS,
  type LlmRunner,
  type LlmTurn,
  type LlmTurnFailure,
  MAX_TOOL_ITERATIONS,
  RETRY_AFTER_MAX_MS,
} from '@safarios/agents';
import type { LlmConfig } from '../env';

/** Tokens one run consumed, by direction, plus the calls that produced them. */
export interface RunUsage {
  readonly runId: string;
  promptTokens: number;
  completionTokens: number;
  llmCalls: number;
  /** Set once when the run first crossed the budget, so the warning fires once per run. */
  warned: boolean;
}

export interface UsageTotals {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly llmCalls: number;
  readonly runs: number;
}

/** Per-million-token prices of the configured model, when known (USD). */
export interface TokenPrices {
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
}

/**
 * On-demand Bedrock prices for `mistral.mistral-large-2402-v1:0` (USD per 1M tokens).
 * Display only — see https://aws.amazon.com/bedrock/pricing/
 */
export const MISTRAL_LARGE_2402_PRICES: TokenPrices = {
  inputPerMillion: 8.0,
  outputPerMillion: 24.0,
};

/** Global inference profile `global.xai.grok-4.7` (USD per 1M tokens, display only). */
export const GROK_47_GLOBAL_PRICES: TokenPrices = {
  inputPerMillion: 2.0,
  outputPerMillion: 12.0,
};

export function tokenPricesForModel(modelId: string): TokenPrices {
  const id = modelId.trim().toLowerCase();
  if (id.includes('grok')) return GROK_47_GLOBAL_PRICES;
  return MISTRAL_LARGE_2402_PRICES;
}

export interface BudgetedLlm {
  readonly llm: LlmRunner;
  /** Usage of one run, or `null` when the run has not called the model. */
  usageOf(runId: string): RunUsage | null;
  totals(): UsageTotals;
  /** Clears the counters (the smoke script measures one demo at a time). */
  reset(): void;
}

/**
 * Builds the runner. `config === null` means "no Bedrock auth": the deterministic path is used, and the
 * reason is logged at `warn` so an operator running the demo can see it immediately.
 */
export function createBudgetedLlm(input: {
  readonly config: LlmConfig | null;
  readonly logger: Logger;
  readonly tokenBudget: number;
  readonly prices?: TokenPrices;
  /**
   * Injected by the e2e test, which scripts the model at the fetch boundary. When absent the
   * global `fetch` is used — always through a bound arrow, because workerd refuses a detached one.
   */
  readonly fetchImpl?: FetchLike | undefined;
}): BudgetedLlm {
  const usages = new Map<string, RunUsage>();
  const prices =
    input.prices ??
  (input.config === null ? MISTRAL_LARGE_2402_PRICES : tokenPricesForModel(input.config.model));

  const record = (runId: string, turn: LlmTurn | LlmTurnFailure): void => {
    const usage = usages.get(runId) ?? {
      runId,
      promptTokens: 0,
      completionTokens: 0,
      llmCalls: 0,
      warned: false,
    };
    usage.llmCalls += 1;
    if (turn.ok) {
      usage.promptTokens += turn.usage.promptTokens;
      usage.completionTokens += turn.usage.completionTokens;
    }
    usages.set(runId, usage);

    const spent = usage.promptTokens + usage.completionTokens;
    if (!usage.warned && spent > input.tokenBudget) {
      usage.warned = true;
      input.logger.log('warn', 'agent run exceeded its token budget', {
        runId,
        tokenBudget: input.tokenBudget,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: spent,
        overBy: spent - input.tokenBudget,
        llmCalls: usage.llmCalls,
        estimatedCostUsd: Number(
          estimateCostUsd(usage.promptTokens, usage.completionTokens, prices).toFixed(6),
        ),
      });
    }
  };

  if (input.config === null) {
    input.logger.log(
      'warn',
      'no Bedrock credentials configured: agents use their deterministic path',
      {
        consequence: 'every agent step runs its code-built fallback; no network call is made',
      },
    );
    return {
      llm: deterministicOnlyRunner(input.logger),
      usageOf: (runId) => usages.get(runId) ?? null,
      totals: () => summarise(usages),
      reset: () => usages.clear(),
    };
  }

  const client = new BedrockClient({
    config: bedrockConfigOf(input.config),
    fetchImpl: input.fetchImpl ?? ((url, init) => fetch(url, init)),
  });
  const llm: LlmRunner = {
    runToolLoop: (request) =>
      client.runToolLoop({
        ...request,
        onLlmTurn: async (turn) => {
          record(request.runId, turn);
          await request.onLlmTurn?.(turn);
        },
      }),
  };

  return {
    llm,
    usageOf: (runId) => usages.get(runId) ?? null,
    totals: () => summarise(usages),
    reset: () => usages.clear(),
  };
}

/**
 * A runner that never calls a model. It reports the *reason* (`no_config`) instead of throwing,
 * which is what lets the harness log "falling back to its deterministic path" with a cause.
 */
export function deterministicOnlyRunner(logger?: Logger): LlmRunner {
  return {
    runToolLoop: async (request: {
      readonly agent: string;
      readonly runId: string;
      readonly messages: readonly import('@safarios/agents').WireMessage[];
    }) => {
      logger?.log('info', 'agent step took the deterministic path', {
        agent: request.agent,
        runId: request.runId,
        reason: 'no_config',
      });
      return {
        status: 'failed' as const,
        text: '',
        messages: request.messages,
        iterations: 0,
        llmCalls: 0,
        toolCalls: [],
        usedFallbackModel: false,
        hitIterationCap: false,
        failure: {
          ok: false as const,
          reason: 'no_config' as const,
          message: 'No LLM is configured for this run; the deterministic path produced the result.',
          status: null,
          usedFallbackModel: false,
        },
      };
    },
  };
}

/** Maps the decoded bindings onto the agents' Bedrock client configuration. */
export function bedrockConfigOf(config: LlmConfig): BedrockConfig {
  return {
    region: config.region,
    model: config.model,
    fallbackModel: config.fallbackModel,
    bearerToken: config.bearerToken,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    sessionToken: config.sessionToken,
    timeoutMs: LLM_TIMEOUT_MS,
    maxIterations: MAX_TOOL_ITERATIONS,
    maxLlmCallsPerRun: MAX_TOOL_ITERATIONS + 4,
    retryAfterMaxMs: RETRY_AFTER_MAX_MS,
    temperature: 0.2,
    reasoningEffort: config.reasoningEffort,
    maxOutputTokens: config.maxOutputTokens,
  };
}

/** USD cost estimate of a token split. Display only. */
export function estimateCostUsd(
  promptTokens: number,
  completionTokens: number,
  prices: TokenPrices = MISTRAL_LARGE_2402_PRICES,
): number {
  return (
    (promptTokens / 1_000_000) * prices.inputPerMillion +
    (completionTokens / 1_000_000) * prices.outputPerMillion
  );
}

function summarise(usages: ReadonlyMap<string, RunUsage>): UsageTotals {
  let promptTokens = 0;
  let completionTokens = 0;
  let llmCalls = 0;
  for (const usage of usages.values()) {
    promptTokens += usage.promptTokens;
    completionTokens += usage.completionTokens;
    llmCalls += usage.llmCalls;
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    llmCalls,
    runs: usages.size,
  };
}
