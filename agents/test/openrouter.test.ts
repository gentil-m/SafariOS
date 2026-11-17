/**
 * The OpenRouter client: the retry → fallback-model → give-up ladder, the 8-iteration cap, and the
 * four "robust against" cases of prompt.md §4 (invalid JSON, unknown tool, throwing handler, empty
 * response) plus 429/5xx with `Retry-After`.
 *
 * Everything here runs against `createFakeFetch` — the real HTTP contract, no network.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { LLM_TIMEOUT_MS, MAX_TOOL_ITERATIONS, readOpenRouterConfig } from '../src/config';
import {
  type AgentTool,
  OpenRouterClient,
  parseRetryAfter,
  toJsonSchema,
} from '../src/llm/openrouter';
import {
  completionWithText,
  completionWithToolCall,
  createFakeFetch,
  type FakeResponse,
} from './support/mock-llm';

const BASE_ENV = {
  OPENROUTER_API_KEY: 'test-key',
  OPENROUTER_MODEL: 'test/primary',
  OPENROUTER_MODEL_FALLBACK: 'test/fallback',
} as const;

function config(overrides: Partial<Record<string, string>> = {}) {
  const read = readOpenRouterConfig(
    { ...BASE_ENV, ...overrides },
    { timeoutMs: 50, maxIterations: MAX_TOOL_ITERATIONS },
  );
  if (!read.ok) throw new Error(read.message);
  return read.config;
}

/** A tool that records what it was called with and returns a fixed value. */
function echoTool(log: unknown[] = []): AgentTool {
  return {
    definition: {
      name: 'echo',
      description: 'Echoes its argument.',
      parameters: toJsonSchema(z.object({ value: z.string() })),
    },
    schema: z.object({ value: z.string() }),
    handler: async (input) => {
      log.push(input);
      return { ok: true, output: { echoed: (input as { value: string }).value } };
    },
  };
}

const noSleep = async () => {
  /* tests must not wait */
};

const loopRequest = (tools: readonly AgentTool[], records: unknown[] = []) => ({
  agent: 'planner',
  runId: 'run_01M3TC5HZ80000000000000001',
  systemPrompt: 'You are the planner.',
  messages: [{ role: 'user' as const, content: 'Six days in Rwanda.' }],
  tools,
  now: () => Date.parse('2026-11-17T07:00:00.000Z'),
  onToolCall: (record: unknown) => {
    records.push(record);
  },
});

describe('readOpenRouterConfig', () => {
  it('fails loudly, naming the missing variables, instead of guessing a model', () => {
    const read = readOpenRouterConfig({});
    expect(read.ok).toBe(false);
    if (read.ok) return;
    expect(read.missing).toEqual(['OPENROUTER_API_KEY', 'OPENROUTER_MODEL']);
    expect(read.message).toContain('OPENROUTER_MODEL');
    // Never leak a value, and never contain a placeholder key.
    expect(read.message).not.toContain('sk-or');
  });

  it('reads the model ids from the environment, never from code', () => {
    const read = readOpenRouterConfig(BASE_ENV);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.config.model).toBe('test/primary');
    expect(read.config.fallbackModel).toBe('test/fallback');
    expect(read.config.timeoutMs).toBe(LLM_TIMEOUT_MS);
  });

  it('treats an empty fallback as "no fallback"', () => {
    const read = readOpenRouterConfig({ ...BASE_ENV, OPENROUTER_MODEL_FALLBACK: '' });
    expect(read.ok && read.config.fallbackModel).toBe(null);
  });
});

describe('OpenRouterClient — a healthy run', () => {
  it('executes the tool call, appends the tool result and returns the final text', async () => {
    const fetchImpl = createFakeFetch([
      { status: 200, body: completionWithToolCall({ name: 'echo', arguments: '{"value":"hi"}' }) },
      { status: 200, body: completionWithText('All done.') },
    ]);
    const log: unknown[] = [];
    const records: { tool: string; status: string }[] = [];
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });

    const outcome = await client.runToolLoop(loopRequest([echoTool(log)], records));

    expect(outcome.status).toBe('ok');
    expect(outcome.text).toBe('All done.');
    expect(outcome.iterations).toBe(1);
    expect(outcome.llmCalls).toBe(2);
    expect(log).toEqual([{ value: 'hi' }]);
    expect(records).toHaveLength(1);
    expect(records[0]?.tool).toBe('echo');
    expect(records[0]?.status).toBe('ok');
    // The second request carries the assistant turn and the tool result back to the model.
    const secondRequest = fetchImpl.calls[1]?.body as { messages: { role: string }[] };
    expect(secondRequest.messages.map((message) => message.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
    ]);
  });

  it('sends the tools and uses tool_choice auto', async () => {
    const fetchImpl = createFakeFetch([
      { status: 200, body: completionWithText('No tools needed.') },
    ]);
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });
    await client.runToolLoop(loopRequest([echoTool()]));

    const body = fetchImpl.calls[0]?.body as {
      model: string;
      tools: { function: { name: string } }[];
      tool_choice: string;
      stream: boolean;
    };
    expect(body.model).toBe('test/primary');
    expect(body.tools.map((tool) => tool.function.name)).toEqual(['echo']);
    expect(body.tool_choice).toBe('auto');
    expect(body.stream).toBe(false);
  });
});

describe('OpenRouterClient — malformed tool calls (prompt.md §4)', () => {
  it('reports invalid JSON arguments to the model instead of throwing', async () => {
    const fetchImpl = createFakeFetch([
      { status: 200, body: completionWithToolCall({ name: 'echo', arguments: '{"value": ' }) },
      { status: 200, body: completionWithText('Recovered.') },
    ]);
    const records: { status: string; output: unknown }[] = [];
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });

    const outcome = await client.runToolLoop(loopRequest([echoTool()], records));

    expect(outcome.status).toBe('ok');
    expect(records[0]?.status).toBe('error');
    expect(JSON.stringify(records[0]?.output)).toContain('invalid_json');
    // The tool message the model reads back is JSON, so it can correct itself.
    const secondRequest = fetchImpl.calls[1]?.body as {
      messages: { role: string; content: string }[];
    };
    const toolMessage = secondRequest.messages.find((message) => message.role === 'tool');
    expect(toolMessage?.content).toContain('invalid_json');
  });

  it('reports an unknown tool with the list of available tools', async () => {
    const fetchImpl = createFakeFetch([
      { status: 200, body: completionWithToolCall({ name: 'does_not_exist', arguments: '{}' }) },
      { status: 200, body: completionWithText('Fine.') },
    ]);
    const records: { status: string; output: unknown }[] = [];
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });

    await client.runToolLoop(loopRequest([echoTool()], records));

    expect(records[0]?.status).toBe('error');
    const output = records[0]?.output as { message: string };
    expect(output.message).toContain('does_not_exist');
    expect(output.message).toContain('echo');
  });

  it('reports a schema mismatch with the field issues', async () => {
    const fetchImpl = createFakeFetch([
      { status: 200, body: completionWithToolCall({ name: 'echo', arguments: '{"wrong":1}' }) },
      { status: 200, body: completionWithText('Fine.') },
    ]);
    const records: { status: string; output: unknown }[] = [];
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });

    await client.runToolLoop(loopRequest([echoTool()], records));

    expect(records[0]?.status).toBe('error');
    expect(JSON.stringify(records[0]?.output)).toContain('invalid_arguments');
  });

  it('survives a handler that throws', async () => {
    const throwing: AgentTool = {
      definition: { name: 'boom', description: 'Throws.', parameters: { type: 'object' } },
      schema: z.object({}),
      handler: async () => {
        throw new Error('handler exploded');
      },
    };
    const fetchImpl = createFakeFetch([
      { status: 200, body: completionWithToolCall({ name: 'boom', arguments: '{}' }) },
      { status: 200, body: completionWithText('Survived.') },
    ]);
    const records: { status: string; output: unknown }[] = [];
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });

    const outcome = await client.runToolLoop(loopRequest([throwing], records));

    expect(outcome.status).toBe('ok');
    expect(records[0]?.status).toBe('error');
    expect(JSON.stringify(records[0]?.output)).toContain('handler exploded');
  });

  it('fails cleanly on a response with no tool calls and empty content', async () => {
    const fetchImpl = createFakeFetch([
      {
        status: 200,
        body: {
          choices: [
            { index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' },
          ],
        },
      },
    ]);
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop(loopRequest([echoTool()]));

    expect(outcome.status).toBe('failed');
    expect(outcome.failure?.reason).toBe('empty_response');
  });
});

describe('OpenRouterClient — the retry and fallback-model ladder', () => {
  it('retries once on a 500, then succeeds on the same model', async () => {
    const fetchImpl = createFakeFetch([
      { status: 500, body: { error: { message: 'upstream hiccup' } } },
      { status: 200, body: completionWithText('Second attempt worked.') },
    ]);
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop(loopRequest([echoTool()]));

    expect(outcome.status).toBe('ok');
    expect(outcome.text).toBe('Second attempt worked.');
    expect(outcome.llmCalls).toBe(2);
    expect(outcome.usedFallbackModel).toBe(false);
    expect(fetchImpl.calls.map((call) => (call.body as { model: string }).model)).toEqual([
      'test/primary',
      'test/primary',
    ]);
  });

  it('switches to the fallback model after both primary attempts fail', async () => {
    const fetchImpl = createFakeFetch([
      { status: 503, body: 'unavailable' },
      { status: 503, body: 'unavailable' },
      { status: 200, body: completionWithText('The fallback model answered.') },
    ]);
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop(loopRequest([echoTool()]));

    expect(outcome.status).toBe('ok');
    expect(outcome.text).toBe('The fallback model answered.');
    expect(outcome.usedFallbackModel).toBe(true);
    expect(fetchImpl.calls.map((call) => (call.body as { model: string }).model)).toEqual([
      'test/primary',
      'test/primary',
      'test/fallback',
    ]);
  });

  it('gives up after both models, with the reason', async () => {
    const fetchImpl = createFakeFetch([{ status: 500, body: 'nope' }]);
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop(loopRequest([echoTool()]));

    expect(outcome.status).toBe('failed');
    expect(outcome.failure?.reason).toBe('http_error');
    // 2 attempts × 2 models: no more, no fewer.
    expect(outcome.llmCalls).toBe(4);
    expect(fetchImpl.calls).toHaveLength(4);
  });

  it('does not retry an authentication failure across models', async () => {
    const fetchImpl = createFakeFetch([{ status: 401, body: { error: { message: 'bad key' } } }]);
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop(loopRequest([echoTool()]));

    expect(outcome.status).toBe('failed');
    expect(outcome.llmCalls).toBe(1);
  });

  it('honours Retry-After, capped so the demo never stalls', async () => {
    const sleeps: number[] = [];
    const fetchImpl = createFakeFetch([
      { status: 429, body: 'slow down', headers: { 'Retry-After': '120' } },
      { status: 200, body: completionWithText('After the wait.') },
    ]);
    const read = readOpenRouterConfig(BASE_ENV, { timeoutMs: 50 });
    if (!read.ok) throw new Error(read.message);
    const client = new OpenRouterClient({
      config: read.config,
      fetchImpl,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    const outcome = await client.runToolLoop(loopRequest([echoTool()]));
    expect(outcome.status).toBe('ok');
    expect(sleeps).toEqual([read.config.retryAfterMaxMs]);
    expect(sleeps[0]).toBeLessThanOrEqual(2_000);
  });

  it('times out a hanging call, retries, then falls back to the fallback model', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = createFakeFetch([
        { status: 200, body: {}, hang: true },
        { status: 200, body: {}, hang: true },
        { status: 200, body: completionWithText('The fallback answered in time.') },
      ]);
      const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });
      const pending = client.runToolLoop(loopRequest([echoTool()]));
      await vi.advanceTimersByTimeAsync(500);
      const outcome = await pending;

      expect(outcome.status).toBe('ok');
      expect(outcome.text).toBe('The fallback answered in time.');
      expect(outcome.usedFallbackModel).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a timeout when every model hangs', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = createFakeFetch([{ status: 200, body: {}, hang: true }]);
      const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });
      const pending = client.runToolLoop(loopRequest([echoTool()]));
      await vi.advanceTimersByTimeAsync(500);
      const outcome = await pending;

      expect(outcome.status).toBe('failed');
      expect(outcome.failure?.reason).toBe('timeout');
      expect(outcome.llmCalls).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a non-JSON body as malformed and retries', async () => {
    const fetchImpl = createFakeFetch([
      { status: 200, body: '<html>gateway error</html>' },
      { status: 200, body: completionWithText('Parsed on the retry.') },
    ]);
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop(loopRequest([echoTool()]));

    expect(outcome.status).toBe('ok');
    expect(outcome.text).toBe('Parsed on the retry.');
  });
});

describe('OpenRouterClient — the iteration cap (prompt.md §4: max 8)', () => {
  it('stops after 8 tool iterations and asks for a final answer', async () => {
    // Eight tool turns exhaust the cap; the ninth request asks for prose and gets it.
    const responses: FakeResponse[] = Array.from({ length: MAX_TOOL_ITERATIONS }, () => ({
      status: 200,
      body: completionWithToolCall({ name: 'echo', arguments: '{"value":"again"}' }),
    }));
    responses.push({ status: 200, body: completionWithText('Final answer after the cap.') });

    const fetchImpl = createFakeFetch(responses);
    const records: { tool: string }[] = [];
    const log: unknown[] = [];
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });

    const outcome = await client.runToolLoop(loopRequest([echoTool(log)], records));

    expect(outcome.status).toBe('ok');
    expect(outcome.text).toBe('Final answer after the cap.');
    expect(outcome.iterations).toBe(MAX_TOOL_ITERATIONS);
    expect(outcome.hitIterationCap).toBe(true);
    // Exactly 8 tool executions, whatever the model asked for afterwards.
    expect(records).toHaveLength(MAX_TOOL_ITERATIONS);
    expect(log).toHaveLength(MAX_TOOL_ITERATIONS);
    // The wrap-up request forbids further tool calls.
    const lastBody = fetchImpl.calls[fetchImpl.calls.length - 1]?.body as { tool_choice: string };
    expect(lastBody.tool_choice).toBe('none');
  });

  it('fails with iteration_cap when the model still refuses to answer in prose', async () => {
    const responses: FakeResponse[] = Array.from({ length: 12 }, () => ({
      status: 200,
      body: completionWithToolCall({ name: 'echo', arguments: '{"value":"again"}' }),
    }));
    const fetchImpl = createFakeFetch(responses);
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });

    const outcome = await client.runToolLoop(loopRequest([echoTool()]));

    expect(outcome.status).toBe('failed');
    expect(outcome.failure?.reason).toBe('iteration_cap');
    expect(outcome.iterations).toBe(MAX_TOOL_ITERATIONS);
  });

  it('caps at 8 even when one turn asks for several tools at once', async () => {
    const responses: FakeResponse[] = Array.from({ length: MAX_TOOL_ITERATIONS }, () => ({
      status: 200,
      body: {
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'a',
                  type: 'function',
                  function: { name: 'echo', arguments: '{"value":"1"}' },
                },
                {
                  id: 'b',
                  type: 'function',
                  function: { name: 'echo', arguments: '{"value":"2"}' },
                },
              ],
            },
          },
        ],
      },
    }));
    responses.push({ status: 200, body: completionWithText('Done.') });

    const fetchImpl = createFakeFetch(responses);
    const client = new OpenRouterClient({ config: config(), fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop(loopRequest([echoTool()]));

    expect(outcome.iterations).toBe(MAX_TOOL_ITERATIONS);
    expect(outcome.status).toBe('ok');
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds and caps them', () => {
    expect(parseRetryAfter('5', 0, 2_000)).toBe(2_000);
    expect(parseRetryAfter('1', 0, 2_000)).toBe(1_000);
  });
  it('reads an HTTP date relative to now', () => {
    const now = Date.parse('2026-11-17T07:00:00.000Z');
    expect(parseRetryAfter(new Date(now + 800).toISOString(), now, 2_000)).toBe(800);
  });
  it('ignores a missing or unparseable header', () => {
    expect(parseRetryAfter(null, 0, 2_000)).toBe(0);
    expect(parseRetryAfter('soon', 0, 2_000)).toBe(0);
  });
});
