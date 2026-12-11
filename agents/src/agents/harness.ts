/**
 * The agent harness: one shape for all six agents (prompt.md §10).
 *
 * An agent is `{ name, prompt, tools, fallback }` plus a `run` that:
 *  1. builds the tool set bound to the run's `AgentContext`;
 *  2. calls the Bedrock Converse tool loop (max 8 iterations, 45 s + 1 retry + fallback model);
 *  3. if the LLM failed, runs the agent's **deterministic fallback** so the demo never blocks;
 *  4. returns one typed result either way, with the tool-call log the orchestrator persists.
 *
 * Prompts live in `prompt.md` files and are imported as text by each agent's `index.ts`, so the
 * prompt that produced a run is the prompt under version control — and its
 * `<!-- prompt: name@N -->` header is parsed so every log line can say which version ran.
 */
import { AgentInvariantError, type LlmFailureReason, type ToolResult } from '../errors';
import type {
  AgentTool,
  LlmTurn,
  LlmTurnFailure,
  ToolCallRecord,
  WireMessage,
} from '../llm/openrouter';
import type { AgentContext } from '../ports';
import { bindTools, definitionsOf, type ToolSpec } from '../tools/define';

/** Canonical agent names (they are also the `agent_logs.agent` values). */
export type AgentName =
  | 'planner'
  | 'booker'
  | 'finance'
  | 'trip_monitor'
  | 'operator_assistant'
  | 'travel_assistant';

/** What a run is asked to do, independent of the agent. */
export interface AgentRunInput {
  /** The request in the tourist's / operator's words. */
  readonly text: string;
  /** Prior turns, for `trip.message` (a revision) and the travel assistant. */
  readonly history?: readonly { readonly role: 'user' | 'assistant'; readonly content: string }[];
  /** Extra facts the agent's prompt may need (incident type, trip ref, command…). */
  readonly facts?: Readonly<Record<string, unknown>>;
  /** Optional abort signal from the orchestrator step timeout. */
  readonly signal?: AbortSignal;
}

/** Why the deterministic fallback ran. */
export type FallbackTrigger = LlmFailureReason | 'invalid_final_output';

export interface FallbackResult<TOutput> {
  readonly output: TOutput;
  /** What the fallback did and why — written to the action log (§10.1 "Every fallback must log"). */
  readonly log: readonly string[];
  /** Text the user reads instead of the model's answer. */
  readonly text: string;
}

/** A deterministic fallback: always produces something usable. */
export type AgentFallback<TOutput> = (
  input: AgentRunInput,
  context: AgentContext,
) => Promise<FallbackResult<TOutput>>;

export interface AgentRunResult<TOutput> {
  readonly status: 'ok' | 'failed';
  /** The final text the tourist/operator reads. */
  readonly text: string;
  /** The agent's structured output, when it produced one (fallbacks always do). */
  readonly output: TOutput | null;
  readonly usedFallback: boolean;
  readonly fallbackTrigger: FallbackTrigger | null;
  /** Tool iterations consumed (capped at 8 by the client). */
  readonly iterations: number;
  readonly llmCalls: number;
  readonly usedFallbackModel: boolean;
  readonly toolCalls: readonly ToolCallRecord[];
  readonly messages: readonly WireMessage[];
  readonly promptVersion: string;
  /** Machine-readable failure, when the LLM path failed (the fallback may still have succeeded). */
  readonly failure: LlmTurnFailure | null;
}

/** Parses `<!-- prompt: planner@3 -->` out of a prompt file. */
export function parsePromptVersion(source: string, agent: AgentName): string {
  const match = /<!--\s*prompt:\s*([a-z0-9_-]+)@([0-9]+)\s*-->/.exec(source);
  if (match === null) {
    throw new AgentInvariantError(
      `prompt.md of "${agent}" is missing its "<!-- prompt: ${agent}@N -->" header.`,
    );
  }
  const name = match[1] ?? '';
  const version = match[2] ?? '0';
  // `prompt.md` lives in the kebab-case folder; the agent name is the snake_case log value. They
  // must describe the same agent, so the comparison normalises the separator.
  if (name.replace(/_/g, '-') !== agent.replace(/_/g, '-')) {
    throw new AgentInvariantError(
      `prompt.md of "${agent}" declares prompt "${name}", which does not match the agent name.`,
    );
  }
  return `${name}@${version}`;
}

/** Strips the version header before sending the prompt to the model. */
export function promptBody(source: string): string {
  return source.replace(/^\uFEFF?<!--\s*prompt:[^>]*-->\s*/u, '').trim();
}

/** The static half of an agent definition. */
export interface ToolLoopHooks {
  readonly isPhaseComplete?: (
    records: readonly ToolCallRecord[],
    context: AgentContext,
  ) => boolean | Promise<boolean>;
  readonly idleNudge?: (records: readonly ToolCallRecord[], context: AgentContext) => string | null;
}

export interface AgentDefinition<TOutput> {
  readonly name: AgentName;
  /** Raw `prompt.md` content. */
  readonly promptSource: string;
  readonly tools: readonly ToolSpec[];
  readonly fallback: AgentFallback<TOutput>;
  /** Optional guard: rejects a model answer that cannot be used (→ fallback). */
  readonly acceptText?: (text: string) => boolean;
  readonly toolLoop?: ToolLoopHooks;
}

/** The LLM client port an agent needs (satisfied by `BedrockClient`). */
export interface LlmRunner {
  runToolLoop(request: {
    readonly agent: string;
    readonly runId: string;
    readonly systemPrompt: string;
    readonly messages: readonly WireMessage[];
    readonly tools: readonly AgentTool[];
    readonly onToolCall?: (record: ToolCallRecord) => void | Promise<void>;
    readonly onLlmTurn?: (turn: LlmTurn | LlmTurnFailure) => void | Promise<void>;
    readonly now: () => number;
    readonly signal?: AbortSignal;
    readonly skipWrapUp?: boolean;
    readonly isToolPhaseComplete?: (
      records: readonly ToolCallRecord[],
    ) => boolean | Promise<boolean>;
    readonly idleNudge?: (records: readonly ToolCallRecord[]) => string | null;
  }): Promise<{
    readonly status: 'ok' | 'failed';
    readonly text: string;
    readonly messages: readonly WireMessage[];
    readonly iterations: number;
    readonly llmCalls: number;
    readonly toolCalls: readonly ToolCallRecord[];
    readonly usedFallbackModel: boolean;
    readonly hitIterationCap: boolean;
    readonly failure: LlmTurnFailure | null;
  }>;
}

/** The function the orchestrator and the tests call: an agent is a callable. */
export interface BoundAgent<TOutput> {
  readonly name: AgentName;
  readonly promptVersion: string;
  readonly toolNames: readonly string[];
  run(input: AgentRunInput, context: AgentContext): Promise<AgentRunResult<TOutput>>;
}

/** An `LlmRunner` that always fails — the honest "no key configured" / test double. */
export function failingLlmRunner(
  reason: LlmFailureReason = 'no_config',
  message = 'No LLM is configured for this run.',
): LlmRunner {
  return {
    runToolLoop: async () => ({
      status: 'failed',
      text: '',
      messages: [],
      iterations: 0,
      llmCalls: 0,
      toolCalls: [],
      usedFallbackModel: false,
      hitIterationCap: false,
      failure: { ok: false, reason, message, status: null, usedFallbackModel: false },
    }),
  };
}

/** Builds the user message: facts, then the request itself. */
export function buildUserMessage(input: AgentRunInput): string {
  const parts: string[] = [];
  const entries = Object.entries(input.facts ?? {});
  if (entries.length > 0) {
    parts.push(
      ['Known facts for this run (authoritative, do not re-derive them):']
        .concat(entries.map(([key, value]) => `- ${key}: ${describeFact(value)}`))
        .join('\n'),
    );
  }
  parts.push(`Request:\n${input.text}`);
  return parts.join('\n\n');
}

function describeFact(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return JSON.stringify(value);
}

/**
 * Builds a bound agent. Everything environment-specific (the LLM client, the context) is passed
 * in, so the same code path runs in the Worker, in a test and in the smoke script.
 */
export function createAgent<TOutput>(options: {
  readonly definition: AgentDefinition<TOutput>;
  readonly llm: LlmRunner;
}): BoundAgent<TOutput> {
  const { definition, llm } = options;
  const promptVersion = parsePromptVersion(definition.promptSource, definition.name);
  const systemPrompt = promptBody(definition.promptSource);
  const acceptText = definition.acceptText ?? ((text: string) => text.trim() !== '');

  return {
    name: definition.name,
    promptVersion,
    toolNames: definitionsOf(definition.tools).map((tool) => tool.name),

    async run(input, context) {
      const tools = bindTools(definition.tools, context);
      const messages: WireMessage[] = [
        ...(input.history ?? []).map((message) => ({
          role: message.role,
          content: message.content,
        })),
        { role: 'user' as const, content: buildUserMessage(input) },
      ];

      const outcome = await llm.runToolLoop({
        agent: definition.name,
        runId: context.runId,
        systemPrompt,
        messages,
        tools,
        now: () => context.clock.nowMs(),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(definition.toolLoop?.isPhaseComplete === undefined
          ? {}
          : {
              isToolPhaseComplete: (records) =>
                definition.toolLoop?.isPhaseComplete?.(records, context) ?? false,
            }),
        ...(definition.toolLoop?.idleNudge === undefined
          ? {}
          : {
              idleNudge: (records) => definition.toolLoop?.idleNudge?.(records, context) ?? null,
            }),
        onToolCall: (record) => {
          context.logger.log(
            record.status === 'ok' ? 'info' : 'warn',
            `tool ${record.tool} ${record.status}`,
            {
              runId: record.run_id,
              agent: record.agent,
              tool: record.tool,
              durationMs: record.duration_ms,
            },
          );
        },
      });

      const toolPhaseDone =
        definition.toolLoop?.isPhaseComplete === undefined
          ? true
          : Boolean(await definition.toolLoop.isPhaseComplete(outcome.toolCalls, context));

      if (outcome.status === 'ok' && acceptText(outcome.text) && toolPhaseDone) {
        // `output` is null here: the agent's own `run` wrapper pulls the structured result out of
        // `toolCalls` (an itinerary that validated, a stored quote ref…), never out of the prose.
        return {
          status: 'ok',
          text: outcome.text,
          output: null,
          usedFallback: false,
          fallbackTrigger: null,
          iterations: outcome.iterations,
          llmCalls: outcome.llmCalls,
          usedFallbackModel: outcome.usedFallbackModel,
          toolCalls: outcome.toolCalls,
          messages: outcome.messages,
          promptVersion,
          failure: null,
        };
      }

      const trigger: FallbackTrigger =
        outcome.failure !== null ? outcome.failure.reason : 'invalid_final_output';
      const reason =
        outcome.failure?.message ??
        (outcome.hitIterationCap
          ? 'the model kept calling tools until the iteration cap'
          : 'the model produced no usable final answer');

      context.logger.log('warn', 'agent falling back to its deterministic path', {
        agent: definition.name,
        trigger,
        reason,
      });

      const fallback = await definition.fallback(input, context);
      const record: ToolCallRecord = {
        run_id: context.runId,
        agent: definition.name,
        tool: 'deterministic_fallback',
        input: { reason, trigger },
        output: { steps: fallback.log },
        status: 'ok',
        duration_ms: 0,
        ts: context.clock.nowIso(),
      };

      return {
        status: 'ok',
        text: fallback.text,
        output: fallback.output,
        usedFallback: true,
        fallbackTrigger: trigger,
        iterations: outcome.iterations,
        llmCalls: outcome.llmCalls,
        usedFallbackModel: outcome.usedFallbackModel,
        toolCalls: [...outcome.toolCalls, record],
        messages: outcome.messages,
        promptVersion,
        failure: outcome.failure,
      };
    },
  };
}

/** Narrows a handler result for the tests and the fallbacks. */
export function unwrap<T>(result: ToolResult<T>): T {
  if (result.ok === false) throw new AgentInvariantError(result.message);
  return result.output;
}
