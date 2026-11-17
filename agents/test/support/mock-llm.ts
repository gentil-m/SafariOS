/**
 * The scripted fake LLM — the heart of the test strategy (prompt.md §14 "mocked LLM ... recorded
 * tool-call fixtures").
 *
 * Two doubles live here:
 *
 * 1. **`createScriptedLlm`** sits at the `LlmRunner` seam: it replays a script of turns (tool calls
 *    then a final answer) through the *real* tool layer, so a test exercises the agent's prompt
 *    plumbing, its tools, its fallback, and the orchestrator — everything except the network. This is
 *    what the agent-loop tests use.
 *
 * 2. **`createFakeFetch`** sits at the `fetch` seam, one layer lower: it answers the OpenRouter HTTP
 *    contract (200 with `tool_calls`, 429 with `Retry-After`, a timeout, a garbage body), so the
 *    retry → fallback-model → give-up ladder in `src/llm/openrouter.ts` is tested for real. This is
 *    what the client tests use.
 *
 * Fixtures are JSON files under `test/fixtures/`, replayed through `replay()` so a recorded response
 * is byte-for-byte what the client would have received.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LlmRunner } from '../../src/agents/harness';
import type {
  AgentTool,
  FetchLike,
  LlmTurn,
  LlmTurnFailure,
  ToolCallRecord,
  WireMessage,
} from '../../src/llm/openrouter';

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = resolve(here, '../fixtures');

/** Reads one fixture file as parsed JSON. */
export function loadFixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, `${name}.json`), 'utf8')) as T;
}

/* ------------------------------------------------------------------------- */
/* Scripted turns                                                            */
/* ------------------------------------------------------------------------- */

/** One scripted tool call: the name the model "chose" and the arguments it "wrote". */
export interface ScriptedToolCall {
  readonly name: string;
  /**
   * Arguments as the *model* would produce them: an object, or a raw string when the test wants to
   * reproduce malformed JSON. A string is passed through untouched on purpose.
   */
  readonly arguments: unknown;
}

/** One scripted assistant turn. */
export type ScriptedTurn =
  | {
      readonly kind: 'tools';
      readonly calls: readonly ScriptedToolCall[];
      readonly content?: string;
    }
  | { readonly kind: 'text'; readonly content: string }
  /** A turn that is neither text nor a tool call (the "empty response" failure mode). */
  | { readonly kind: 'empty' }
  /** Simulates the LLM layer failing outright (timeout, HTTP error…). */
  | {
      readonly kind: 'failure';
      readonly reason: LlmTurnFailure['reason'];
      readonly message: string;
    };

/** A recorded conversation, as `test/fixtures/<name>.json` stores it. */
export interface RecordedScript {
  readonly agent: string;
  readonly turns: readonly ScriptedTurn[];
}

/** Runs one `AgentTool` the way the real loop does, so a scripted call exercises the handler. */
async function executeScripted(
  call: ScriptedToolCall,
  tools: readonly AgentTool[],
  runId: string,
  agent: string,
  now: () => number,
): Promise<{ record: ToolCallRecord; output: unknown }> {
  const startedAt = now();
  const tool = tools.find((entry) => entry.definition.name === call.name);
  const input = call.arguments;

  if (tool === undefined) {
    const record: ToolCallRecord = {
      run_id: runId,
      agent,
      tool: call.name,
      input,
      output: { error: 'unknown_tool', message: `No tool named ${call.name}.` },
      status: 'error',
      duration_ms: Math.max(0, now() - startedAt),
      ts: new Date(startedAt).toISOString(),
    };
    return { record, output: record.output };
  }

  // Mirrors the real client: a string argument is parsed as JSON, an object is used as-is.
  let parsed: unknown = input;
  if (typeof input === 'string') {
    try {
      parsed = JSON.parse(input) as unknown;
    } catch {
      const record: ToolCallRecord = {
        run_id: runId,
        agent,
        tool: call.name,
        input,
        output: { error: 'invalid_json', message: 'Arguments are not valid JSON.' },
        status: 'error',
        duration_ms: Math.max(0, now() - startedAt),
        ts: new Date(startedAt).toISOString(),
      };
      return { record, output: record.output };
    }
  }

  const validated = tool.schema.safeParse(parsed);
  if (!validated.success) {
    const output = { error: 'invalid_arguments', issues: validated.error.issues };
    return {
      record: {
        run_id: runId,
        agent,
        tool: call.name,
        input: parsed,
        output,
        status: 'error',
        duration_ms: Math.max(0, now() - startedAt),
        ts: new Date(startedAt).toISOString(),
      },
      output,
    };
  }

  try {
    const output = await tool.handler(validated.data);
    return {
      record: {
        run_id: runId,
        agent,
        tool: call.name,
        input: parsed,
        output,
        status: tool.resultStatus?.(output) ?? 'ok',
        duration_ms: Math.max(0, now() - startedAt),
        ts: new Date(startedAt).toISOString(),
      },
      output,
    };
  } catch (error) {
    const output = {
      error: 'handler_error',
      message: error instanceof Error ? error.message : String(error),
    };
    return {
      record: {
        run_id: runId,
        agent,
        tool: call.name,
        input: parsed,
        output,
        status: 'error',
        duration_ms: Math.max(0, now() - startedAt),
        ts: new Date(startedAt).toISOString(),
      },
      output,
    };
  }
}

export interface ScriptedLlm extends LlmRunner {
  /** Every request the agents made, for assertions on prompts and tool lists. */
  readonly requests: {
    readonly agent: string;
    readonly runId: string;
    readonly systemPrompt: string;
    readonly messages: readonly WireMessage[];
    readonly toolNames: readonly string[];
  }[];
  /** Every tool-call record the script produced. */
  readonly toolCalls: readonly ToolCallRecord[];
}

/**
 * An `LlmRunner` that always fails with a given reason — the "the model is down" case, used to
 * assert the deterministic fallback (prompt.md §10.1).
 */
export function createFailingLlm(reason: LlmTurnFailure['reason']): LlmRunner {
  return createScriptedLlm({
    script: [{ kind: 'failure', reason, message: `Scripted ${reason}.` }],
  });
}

/**
 * Builds an `LlmRunner` that replays `turns` in order.
 *
 * - a `tools` turn runs its calls through the real handlers and then continues;
 * - a `text` turn ends the run with that answer;
 * - an `empty` turn ends it as the client's "empty_response" failure;
 * - a `failure` turn ends it as a typed LLM failure (the agent then falls back).
 *
 * When the script runs out before a text turn, the fake answers with a short default text, so a
 * fixture does not have to spell out the final answer of a test that only cares about the tools.
 */
export function createScriptedLlm(input: {
  readonly script: readonly ScriptedTurn[];
  readonly now?: () => number;
  readonly defaultText?: string;
}): ScriptedLlm {
  const requests: ScriptedLlm['requests'] = [];
  const toolCalls: ToolCallRecord[] = [];
  const now = input.now ?? (() => Date.parse('2026-11-17T07:00:00.000Z'));

  return {
    requests,
    toolCalls,
    async runToolLoop(request) {
      requests.push({
        agent: request.agent,
        runId: request.runId,
        systemPrompt: request.systemPrompt,
        messages: [...request.messages],
        toolNames: request.tools.map((tool) => tool.definition.name),
      });

      let iterations = 0;
      const usedFallbackModel = false;

      for (const turn of input.script) {
        if (turn.kind === 'failure') {
          return {
            status: 'failed' as const,
            text: '',
            messages: request.messages,
            iterations,
            llmCalls: 1,
            toolCalls,
            usedFallbackModel,
            hitIterationCap: false,
            failure: {
              ok: false as const,
              reason: turn.reason,
              message: turn.message,
              status: null,
              usedFallbackModel,
            },
          };
        }
        if (turn.kind === 'empty') {
          return {
            status: 'failed' as const,
            text: '',
            messages: request.messages,
            iterations,
            llmCalls: 1,
            toolCalls,
            usedFallbackModel,
            hitIterationCap: false,
            failure: {
              ok: false as const,
              reason: 'empty_response' as const,
              message: 'The model returned neither text nor a tool call.',
              status: null,
              usedFallbackModel,
            },
          };
        }
        if (turn.kind === 'text') {
          const response: LlmTurn = {
            ok: true,
            model: 'scripted',
            content: turn.content,
            toolCalls: [],
            usage: { promptTokens: 0, completionTokens: 0 },
            usedFallbackModel,
          };
          await request.onLlmTurn?.(response);
          return {
            status: 'ok' as const,
            text: turn.content,
            messages: request.messages,
            iterations,
            llmCalls: iterations + 1,
            toolCalls,
            usedFallbackModel,
            hitIterationCap: false,
            failure: null,
          };
        }

        // A `tools` turn: echo the assistant message, execute every call, continue.
        iterations += 1;
        for (const call of turn.calls) {
          const executed = await executeScripted(
            call,
            request.tools,
            request.runId,
            request.agent,
            now,
          );
          toolCalls.push(executed.record);
          await request.onToolCall?.(executed.record);
        }
      }

      // Script exhausted: answer with a neutral final text.
      const text = input.defaultText ?? 'Done.';
      return {
        status: 'ok' as const,
        text,
        messages: request.messages,
        iterations,
        llmCalls: iterations + 1,
        toolCalls,
        usedFallbackModel,
        hitIterationCap: iterations >= 8,
        failure: null,
      };
    },
  };
}

/* ------------------------------------------------------------------------- */
/* Fake fetch (for the OpenRouter client tests)                              */
/* ------------------------------------------------------------------------- */

export interface FakeResponse {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /** When set, the request hangs until the abort signal fires (the timeout test). */
  readonly hang?: boolean;
}

export interface FakeFetch extends FetchLike {
  /** Every request body the client sent, parsed. */
  readonly calls: {
    readonly url: string;
    readonly body: Record<string, unknown>;
    readonly headers: Readonly<Record<string, string>>;
  }[];
}

/**
 * A `FetchLike` that replays `responses` in order. When the list runs out, the last response repeats
 * (so a test that only cares about the first call does not have to enumerate them).
 */
export function createFakeFetch(responses: readonly FakeResponse[]): FakeFetch {
  const calls: FakeFetch['calls'] = [];
  let index = 0;

  const fetchImpl: FetchLike = async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ url, body, headers: init.headers });
    const response = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (response === undefined) throw new Error('createFakeFetch: no response scripted');

    if (response.hang === true) {
      // Never resolves: the client's AbortController must be what ends the wait.
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const error = new Error('The operation was aborted.');
          error.name = 'AbortError';
          reject(error);
        });
      });
    }

    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      headers: {
        get: (name: string) => {
          const headers = response.headers ?? {};
          const key = Object.keys(headers).find(
            (entry) => entry.toLowerCase() === name.toLowerCase(),
          );
          return key === undefined ? null : (headers[key] ?? null);
        },
      },
      text: async () =>
        typeof response.body === 'string' ? response.body : JSON.stringify(response.body),
    };
  };

  return Object.assign(fetchImpl, { calls });
}

/** A well-formed OpenRouter completion with one tool call. */
export function completionWithToolCall(input: {
  readonly id?: string;
  readonly name: string;
  readonly arguments: string;
  readonly content?: string | null;
}): unknown {
  return {
    id: 'gen-test',
    model: 'test/model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: input.content ?? null,
          tool_calls: [
            {
              id: input.id ?? 'call_1',
              type: 'function',
              function: { name: input.name, arguments: input.arguments },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

/** A well-formed OpenRouter completion with plain text. */
export function completionWithText(content: string): unknown {
  return {
    id: 'gen-test',
    model: 'test/model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}
