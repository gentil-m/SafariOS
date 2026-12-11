/**
 * OpenRouter Chat Completions client with a tool-calling loop (prompt.md §4, §10, §14).
 *
 * Plain `fetch` — no SDK: this package runs inside a Cloudflare Worker and an SDK would only add
 * weight. The contract is the OpenAI-compatible one OpenRouter exposes:
 * `POST {baseUrl}/chat/completions` with `messages`, `tools`, `tool_choice`, and a response whose
 * assistant message may carry `tool_calls`.
 *
 * The resilience ladder (prompt.md §4) is implemented here once, so every agent inherits it:
 *
 *   call → timeout/5xx/429/garbage → 1 retry → fallback model (same ladder) → give up
 *
 *   ... and the *caller* then uses its deterministic fallback, so the demo never blocks.
 *
 * Deliberate design choices:
 *  - every LLM call is bounded by `config.timeoutMs` (45 s) through an `AbortController`;
 *  - `Retry-After` is honoured but capped (`retryAfterMaxMs`), because the demo cannot wait a
 *    minute for a rate limit to clear;
 *  - a tool the model invents, arguments that are not JSON, and a handler that throws are all
 *    reported back to the model as a `role: "tool"` error — never to the caller — so the model
 *    can correct itself within the same run (that is what makes the loop robust);
 *  - the loop stops after `maxIterations` tool iterations and asks for a final answer with
 *    `tool_choice: "none"`, so a model that loops forever still produces text;
 *  - no streaming: the Worker drives step by step and wants whole turns.
 *
 * `// VERIFY(openrouter)` items are collected in `agents/VERIFY.md`.
 */
import type { ZodType } from 'zod';
import { z } from 'zod';
import type { OpenRouterConfig } from '../config';
import type { LlmFailureReason } from '../errors';
import { isoFromMs } from '../time';
import { serialiseToolOutputForLlm } from './tool-transcript';

/* ------------------------------------------------------------------------- */
/* Wire schemas (validated, because a gateway can return anything)           */
/* ------------------------------------------------------------------------- */

const toolCallSchema = z.object({
  id: z.string().min(1),
  type: z.literal('function').optional(),
  function: z.object({
    name: z.string().min(1),
    /** JSON *text*; frequently malformed and that is the model's problem, not ours. */
    arguments: z.string().default('{}'),
  }),
});

export type LlmToolCall = z.infer<typeof toolCallSchema>;

const assistantMessageSchema = z.object({
  role: z.literal('assistant').optional(),
  content: z.string().nullable().optional(),
  tool_calls: z.array(toolCallSchema).optional(),
  /** Some providers add a non-standard `reasoning` field; kept out of the typed surface. */
  reasoning: z.string().nullable().optional(),
});

const completionResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  choices: z
    .array(
      z.object({
        index: z.number().optional(),
        message: assistantMessageSchema,
        finish_reason: z.string().nullable().optional(),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().optional(),
      completion_tokens: z.number().optional(),
      total_tokens: z.number().optional(),
    })
    .optional(),
  error: z
    .object({ message: z.string().optional(), code: z.union([z.string(), z.number()]).optional() })
    .optional(),
});

/* ------------------------------------------------------------------------- */
/* Tools                                                                     */
/* ------------------------------------------------------------------------- */

/** One tool as the model sees it. */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** JSON Schema produced from the zod schema by `toJsonSchema`. */
  readonly parameters: Readonly<Record<string, unknown>>;
}

/** A tool the agent can execute: definition + zod validator + handler. */
export interface AgentTool<TInput = unknown, TOutput = unknown> {
  readonly definition: ToolDefinition;
  readonly schema: ZodType<TInput>;
  readonly handler: (input: TInput) => Promise<TOutput>;
  /**
   * Whether a returned value counts as `ok` or `error` in the action log. A business refusal
   * (a typed `{ ok: false }` from a handler) is a successful *call*, but the operator wants to
   * see it as a refusal, so this lets the tool decide.
   */
  readonly resultStatus?: (output: TOutput) => 'ok' | 'error';
}

/** Result of one executed tool call, as reported to `onToolCall` (the action log, §10.2). */
export interface ToolCallRecord {
  readonly run_id: string;
  readonly agent: string;
  readonly tool: string;
  readonly input: unknown;
  readonly output: unknown;
  readonly status: 'ok' | 'error' | 'timeout';
  readonly duration_ms: number;
  readonly ts: string;
}

/** OpenRouter `tools[]` entry. */
interface WireTool {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Readonly<Record<string, unknown>>;
  };
}

/** Builds the `tools[]` array of a request. */
export function wireTools(tools: readonly ToolDefinition[]): WireTool[] {
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

/** Converts a zod object schema into JSON Schema for the model (draft-07, input shape). */
export function toJsonSchema(schema: ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }) as Record<string, unknown>;
}

/* ------------------------------------------------------------------------- */
/* Messages                                                                  */
/* ------------------------------------------------------------------------- */

export interface WireMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | null;
  readonly tool_calls?: readonly LlmToolCall[];
  readonly tool_call_id?: string;
}

/* ------------------------------------------------------------------------- */
/* Call outcome                                                              */
/* ------------------------------------------------------------------------- */

export interface LlmUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
}

export interface LlmTurn {
  readonly ok: true;
  readonly model: string;
  readonly content: string;
  readonly toolCalls: readonly LlmToolCall[];
  readonly usage: LlmUsage;
  /** `true` when this turn came from the fallback model. */
  readonly usedFallbackModel: boolean;
}

export interface LlmTurnFailure {
  readonly ok: false;
  readonly reason: LlmFailureReason;
  readonly message: string;
  /** HTTP status of the last attempt, when there was one. */
  readonly status: number | null;
  readonly usedFallbackModel: boolean;
  /** Sanitized transport/provider metadata; never contains request or response bodies. */
  readonly diagnostic?: {
    readonly stage: 'fetch' | 'response_body';
    readonly errorName?: string;
    readonly causeName?: string;
    readonly causeCode?: string;
    readonly awsRequestId?: string;
    readonly awsErrorCode?: string;
    readonly stopReason?: string;
    readonly hasReasoning?: boolean;
  };
}

/* ------------------------------------------------------------------------- */
/* Configuration of one loop run                                             */
/* ------------------------------------------------------------------------- */

export interface ToolLoopRequest {
  readonly agent: string;
  readonly runId: string;
  /** System prompt (loaded from the agent's `prompt.md`). */
  readonly systemPrompt: string;
  /** Conversation so far, oldest first. The caller owns the history. */
  readonly messages: readonly WireMessage[];
  readonly tools: readonly AgentTool[];
  /** Called for every executed tool call with what the action log needs. */
  readonly onToolCall?: (record: ToolCallRecord) => void | Promise<void>;
  /** Called for every LLM turn (success or failure), for the agent log and for tests. */
  readonly onLlmTurn?: (turn: LlmTurn | LlmTurnFailure) => void | Promise<void>;
  /** Clock, injected so `ts` and `duration_ms` are deterministic in tests. */
  readonly now: () => number;
  /** Optional caller abort signal (e.g. client cancelled SSE stream or step timeout). */
  readonly signal?: AbortSignal;
  /** Skip the final wrap-up prose call once `isToolPhaseComplete` or a terminal tool succeeds. */
  readonly skipWrapUp?: boolean;
  /** When set, replaces the default “terminal tool” heuristic for ending the forced-tool phase. */
  readonly isToolPhaseComplete?: (records: readonly ToolCallRecord[]) => boolean | Promise<boolean>;
  /** Injected user turn when the model answers in prose before `isToolPhaseComplete` is true. */
  readonly idleNudge?: (records: readonly ToolCallRecord[]) => string | null;
}

export interface ToolLoopOutcome {
  /** `ok` = the model produced a final answer (possibly after the iteration cap). */
  readonly status: 'ok' | 'failed';
  readonly text: string;
  /** Full transcript including tool results — the caller persists it for `trip.message`. */
  readonly messages: readonly WireMessage[];
  /** Tool iterations consumed (each counts against `maxIterations`). */
  readonly iterations: number;
  /** LLM HTTP calls made (for cost reporting and to prove the retry ladder ran). */
  readonly llmCalls: number;
  /** Tool calls executed, in order. */
  readonly toolCalls: readonly ToolCallRecord[];
  readonly usedFallbackModel: boolean;
  /** `true` when the loop had to stop because it hit `maxIterations`. */
  readonly hitIterationCap: boolean;
  readonly failure: LlmTurnFailure | null;
}

/* ------------------------------------------------------------------------- */
/* Client                                                                    */
/* ------------------------------------------------------------------------- */

export type FetchLike = (
  input: string,
  init: {
    readonly method: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly body: string;
    readonly signal: AbortSignal;
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface OpenRouterClientOptions {
  readonly config: OpenRouterConfig;
  /** Injected in tests; defaults to the global `fetch`. */
  readonly fetchImpl?: FetchLike;
  /** Injected sleep, so a `Retry-After` wait does not slow the test suite. */
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** One HTTP attempt's parsed result. */
type Attempt =
  | { readonly kind: 'turn'; readonly turn: LlmTurn }
  | {
      readonly kind: 'retryable';
      readonly reason: LlmFailureReason;
      readonly message: string;
      readonly status: number | null;
      readonly retryAfterMs: number;
    }
  | {
      readonly kind: 'fatal';
      readonly reason: LlmFailureReason;
      readonly message: string;
      readonly status: number | null;
    };

/** Reads a `Retry-After` header (seconds or HTTP date) into milliseconds, capped. */
export function parseRetryAfter(header: string | null, nowMs: number, capMs: number): number {
  if (header === null) return 0;
  const trimmed = header.trim();
  if (trimmed === '') return 0;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(capMs, Math.round(seconds * 1000)));
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return 0;
  return Math.max(0, Math.min(capMs, dateMs - nowMs));
}

export class OpenRouterClient {
  private readonly config: OpenRouterConfig;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: OpenRouterClientOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** Models tried in order: the primary, then the fallback when one is configured. */
  private models(): string[] {
    return this.config.fallbackModel === null
      ? [this.config.model]
      : [this.config.model, this.config.fallbackModel];
  }

  /**
   * Runs one agent turn: send, execute tools, append results, repeat until the model answers in
   * text or the iteration cap is reached.
   */
  async runToolLoop(request: ToolLoopRequest): Promise<ToolLoopOutcome> {
    const tools = request.tools;
    const byName = new Map(tools.map((tool) => [tool.definition.name, tool]));
    const transcript: WireMessage[] = [
      { role: 'system', content: request.systemPrompt },
      ...request.messages,
    ];
    const records: ToolCallRecord[] = [];
    let iterations = 0;
    let llmCalls = 0;
    let usedFallbackModel = false;
    let hitIterationCap = false;
    let toolPhaseComplete = false;

    // One extra call is allowed for the forced wrap-up answer after the cap.
    for (;;) {
      const wantsWrapUp = toolPhaseComplete || iterations >= this.config.maxIterations;
      const turn = await this.complete(transcript, tools, wantsWrapUp, request);
      llmCalls += turn.llmCalls;
      if (turn.ok === false) {
        return {
          status: 'failed',
          text: '',
          messages: transcript,
          iterations,
          llmCalls,
          toolCalls: records,
          usedFallbackModel: turn.usedFallbackModel,
          hitIterationCap,
          failure: turn,
        };
      }
      usedFallbackModel = usedFallbackModel || turn.turn.usedFallbackModel;
      await request.onLlmTurn?.(turn.turn);

      const assistant = turn.turn;
      const requested = assistant.toolCalls;

      if (requested.length === 0) {
        if (assistant.content.trim() === '') {
          const failure: LlmTurnFailure = {
            ok: false,
            reason: 'empty_response',
            message: 'The model returned neither text nor a tool call.',
            status: null,
            usedFallbackModel,
          };
          await request.onLlmTurn?.(failure);
          return {
            status: 'failed',
            text: '',
            messages: transcript,
            iterations,
            llmCalls,
            toolCalls: records,
            usedFallbackModel,
            hitIterationCap,
            failure,
          };
        }
        const phaseDone = request.isToolPhaseComplete
          ? await request.isToolPhaseComplete(records)
          : toolPhaseComplete;
        if (!wantsWrapUp && !phaseDone) {
          const nudge = request.idleNudge?.(records) ?? null;
          if (nudge !== null && iterations < this.config.maxIterations) {
            transcript.push({ role: 'assistant', content: assistant.content });
            transcript.push({ role: 'user', content: nudge });
            iterations += 1;
            continue;
          }
        }
        transcript.push({ role: 'assistant', content: assistant.content });
        return {
          status: 'ok',
          text: assistant.content,
          messages: transcript,
          iterations,
          llmCalls,
          toolCalls: records,
          usedFallbackModel,
          hitIterationCap,
          failure: null,
        };
      }

      if (wantsWrapUp) {
        // The cap was already consumed by previous iterations and the model still wants tools.
        // Its text (usually empty) is all we take; the caller falls back deterministically.
        hitIterationCap = true;
        const text = assistant.content.trim();
        return {
          status: text === '' ? 'failed' : 'ok',
          text,
          messages: transcript,
          iterations,
          llmCalls,
          toolCalls: records,
          usedFallbackModel,
          hitIterationCap,
          failure:
            text === ''
              ? {
                  ok: false,
                  reason: 'iteration_cap',
                  message: `The model kept calling tools after ${String(this.config.maxIterations)} iterations.`,
                  status: null,
                  usedFallbackModel,
                }
              : null,
        };
      }

      // Echo the assistant turn (it is what the provider expects before the `tool` messages).
      transcript.push({
        role: 'assistant',
        content: assistant.content === '' ? null : assistant.content,
        tool_calls: requested,
      });

      const batch: ToolCallRecord[] = [];
      for (const call of requested) {
        const record = await executeToolCall(call, byName, request);
        records.push(record);
        batch.push(record);
        await request.onToolCall?.(record);
        transcript.push({
          role: 'tool',
          content: serialiseToolOutputForLlm(record),
          tool_call_id: call.id,
        });
      }
      if (request.isToolPhaseComplete) {
        toolPhaseComplete = await request.isToolPhaseComplete(records);
      }
      iterations += 1;
      if (iterations >= this.config.maxIterations) hitIterationCap = true;
    }
  }

  /**
   * One LLM turn, with the retry → fallback-model ladder. Returns the assistant message as soon
   * as a model answers with usable content.
   */
  private async complete(
    transcript: readonly WireMessage[],
    tools: readonly AgentTool[],
    wrapUp: boolean,
    request: ToolLoopRequest,
  ): Promise<
    | { readonly ok: true; readonly turn: LlmTurn; readonly llmCalls: number }
    | (LlmTurnFailure & { readonly llmCalls: number })
  > {
    let llmCalls = 0;
    let lastFailure: LlmTurnFailure = {
      ok: false,
      reason: 'no_config',
      message: 'No model was called.',
      status: null,
      usedFallbackModel: false,
    };

    for (const [index, model] of this.models().entries()) {
      const usedFallbackModel = index > 0;
      let fatal = false;
      // One attempt + exactly one retry per model (prompt.md §4).
      for (let attempt = 0; attempt < 2; attempt += 1) {
        llmCalls += 1;
        const result = await this.attempt(transcript, tools, wrapUp, model, request.now);
        if (result.kind === 'turn') {
          return {
            ok: true,
            llmCalls,
            turn: { ...result.turn, usedFallbackModel },
          };
        }
        lastFailure = {
          ok: false,
          reason: result.reason,
          message: result.message,
          status: result.status,
          usedFallbackModel,
        };
        if (result.kind === 'fatal') {
          // An authentication or payload error will fail the same way on every model: stop.
          fatal = true;
          break;
        }
        // Retry only when there is a retry left for this model.
        if (attempt === 0 && result.retryAfterMs > 0) await this.sleep(result.retryAfterMs);
      }
      if (fatal) break;
    }
    return { ...lastFailure, llmCalls };
  }

  /** One HTTP round trip, fully validated. */
  private async attempt(
    transcript: readonly WireMessage[],
    tools: readonly AgentTool[],
    wrapUp: boolean,
    model: string,
    now: () => number,
  ): Promise<Attempt> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.config.timeoutMs);

    const body = {
      model,
      messages: transcript,
      temperature: this.config.temperature,
      // No streaming: the run is stepped by an alarm, we want whole turns.
      stream: false,
      ...(tools.length === 0
        ? {}
        : {
            tools: wireTools(tools.map((tool) => tool.definition)),
            // After the cap we force prose, so the model cannot loop on tools again.
            tool_choice: wrapUp ? 'none' : 'auto',
          }),
    };

    let status = 0;
    let text = '';
    let retryAfterMs = 0;
    try {
      const response = await this.fetchImpl(`${this.config.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      status = response.status;
      retryAfterMs = parseRetryAfter(
        response.headers.get('retry-after'),
        now(),
        this.config.retryAfterMaxMs,
      );
      text = await response.text();
      if (!response.ok) {
        return {
          kind: status === 401 || status === 403 ? 'fatal' : 'retryable',
          reason: 'http_error',
          message: `OpenRouter responded ${String(status)}: ${truncate(text, 300)}`,
          status,
          retryAfterMs,
        };
      }
    } catch (error) {
      if (timedOut) {
        return {
          kind: 'retryable',
          reason: 'timeout',
          message: `The model did not answer within ${String(this.config.timeoutMs)} ms.`,
          status: null,
          retryAfterMs: 0,
        };
      }
      return {
        kind: 'retryable',
        reason: 'network_error',
        message: `Network error calling OpenRouter: ${error instanceof Error ? error.message : String(error)}`,
        status: null,
        retryAfterMs: 0,
      };
    } finally {
      clearTimeout(timer);
    }

    const parsedJson = parseJson(text);
    if (parsedJson === null) {
      return {
        kind: 'retryable',
        reason: 'malformed_response',
        message: `OpenRouter returned a body that is not JSON: ${truncate(text, 200)}`,
        status,
        retryAfterMs: 0,
      };
    }
    const parsed = completionResponseSchema.safeParse(parsedJson);
    if (!parsed.success) {
      const errorMessage = (parsedJson as { error?: { message?: string } }).error?.message;
      return {
        kind: errorMessage === undefined ? 'retryable' : 'fatal',
        reason: 'malformed_response',
        message:
          errorMessage ??
          `Unexpected completion shape: ${truncate(JSON.stringify(parsed.error.issues), 300)}`,
        status,
        retryAfterMs: 0,
      };
    }

    const choice = parsed.data.choices[0];
    if (choice === undefined) {
      return {
        kind: 'retryable',
        reason: 'malformed_response',
        message: 'The completion had no choice.',
        status,
        retryAfterMs: 0,
      };
    }
    const message = choice.message;
    return {
      kind: 'turn',
      turn: {
        ok: true,
        model,
        content: message.content ?? '',
        toolCalls: message.tool_calls ?? [],
        usage: {
          promptTokens: parsed.data.usage?.prompt_tokens ?? 0,
          completionTokens: parsed.data.usage?.completion_tokens ?? 0,
        },
        usedFallbackModel: false,
      },
    };
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.config.apiKey}`,
      'Content-Type': 'application/json',
      // Attribution headers OpenRouter uses for app ranking; never secrets, so safe to send.
      // // VERIFY(openrouter): both header names are documented for app attribution; they are
      // optional and the gateway ignores them when absent.
      ...(this.config.referer === null ? {} : { 'HTTP-Referer': this.config.referer }),
      'X-Title': this.config.appTitle,
    };
  }
}

/* ------------------------------------------------------------------------- */
/* Tool execution                                                            */
/* ------------------------------------------------------------------------- */

/**
 * Executes one tool call defensively. Every failure mode prompt.md §4 lists ends up here and
 * becomes a `role: "tool"` message the model can read — unknown tool, non-JSON arguments,
 * schema mismatch, handler exception.
 */
export async function executeToolCall(
  call: LlmToolCall,
  byName: ReadonlyMap<string, AgentTool>,
  request: ToolLoopRequest,
): Promise<ToolCallRecord> {
  const startedAt = request.now();
  const base = {
    run_id: request.runId,
    agent: request.agent,
    tool: call.function.name,
  };

  const finish = (output: unknown, status: 'ok' | 'error' | 'timeout'): ToolCallRecord => ({
    ...base,
    input: safeJson(call.function.arguments),
    output,
    status,
    duration_ms: Math.max(0, request.now() - startedAt),
    ts: isoFromMs(startedAt),
  });

  const tool = byName.get(call.function.name);
  if (tool === undefined) {
    return finish(
      {
        error: 'unknown_tool',
        message: `There is no tool named "${call.function.name}". Available tools: ${[...byName.keys()].join(', ')}.`,
      },
      'error',
    );
  }

  const rawArguments = parseJson(call.function.arguments);
  if (rawArguments === null) {
    return finish(
      {
        error: 'invalid_json',
        message: `The arguments of "${call.function.name}" are not valid JSON. Send a JSON object matching the tool schema.`,
      },
      'error',
    );
  }

  const validated = tool.schema.safeParse(rawArguments);
  if (!validated.success) {
    const missing = validated.error.issues
      .filter((issue) => issue.code === 'invalid_type' || issue.code === 'too_small')
      .map((issue) => issue.path.map(String).join('.') || '(root)')
      .filter((path, index, list) => list.indexOf(path) === index);
    const short =
      missing.length > 0
        ? `Champ(s) manquant(s) ou invalide(s) : ${missing.join(', ')}.`
        : `The arguments of "${call.function.name}" do not match its schema.`;
    return finish(
      {
        error: 'invalid_arguments',
        message: short,
        issues: validated.error.issues.map((issue) => ({
          path: issue.path.map(String).join('.'),
          message: issue.message,
        })),
      },
      'error',
    );
  }

  try {
    const output = await tool.handler(validated.data);
    return finish(output, tool.resultStatus?.(output) ?? 'ok');
  } catch (error) {
    return finish(
      {
        error: 'handler_error',
        message: `The tool "${call.function.name}" failed: ${error instanceof Error ? error.message : String(error)}`,
      },
      'error',
    );
  }
}

/** JSON.parse that returns `null` instead of throwing. */
export function parseJson(value: string): unknown | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
}

/** Parsed arguments when they look like JSON, otherwise the raw string (never throw while logging). */
function safeJson(value: string): unknown {
  const parsed = parseJson(value);
  return parsed ?? value;
}

/** Keeps a tool result readable to the model without letting one row eat the whole context. */
export const MAX_TOOL_OUTPUT_CHARS = 4_000;

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}
