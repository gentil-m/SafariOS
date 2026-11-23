/**
 * Amazon Bedrock Converse client: auth headers, Converse wire shape, tool-loop mapping, and the
 * retry → fallback-model → give-up ladder (mirrors `openrouter.test.ts`).
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_AWS_REGION,
  DEFAULT_BEDROCK_MODEL_ID,
  isMistralBedrockModelId,
  LLM_TIMEOUT_MS,
  MAX_TOOL_ITERATIONS,
  readBedrockConfig,
} from '../src/config';
import {
  BedrockClient,
  converseEndpoint,
  converseToolConfig,
  parseConverseTurn,
  wireToConverse,
} from '../src/llm/bedrock';
import { type AgentTool, toJsonSchema } from '../src/llm/openrouter';

const BASE_ENV: Record<string, string> = {
  AWS_REGION: DEFAULT_AWS_REGION,
  BEDROCK_MODEL_ID: DEFAULT_BEDROCK_MODEL_ID,
  AWS_BEARER_TOKEN_BEDROCK: 'bedrock-test-key',
};

const noSleep = async (): Promise<void> => {};

function config(overrides: Record<string, string> = {}): ReturnType<typeof readBedrockConfig> {
  return readBedrockConfig({ ...BASE_ENV, ...overrides });
}

describe('isMistralBedrockModelId', () => {
  it('accepts on-demand ids', () => {
    expect(isMistralBedrockModelId('mistral.mistral-large-2402-v1:0')).toBe(true);
  });
  it('accepts regional inference profiles that include mistral', () => {
    expect(isMistralBedrockModelId('eu.mistral-large-2407-v1:0')).toBe(true);
  });
  it('rejects non-mistral models', () => {
    expect(isMistralBedrockModelId('anthropic.claude-3-sonnet-20240229-v1:0')).toBe(false);
  });
});

describe('readBedrockConfig', () => {
  it('fails without credentials', () => {
    const read = readBedrockConfig({ BEDROCK_MODEL_ID: DEFAULT_BEDROCK_MODEL_ID });
    expect(read.ok).toBe(false);
  });
  it('rejects a non-mistral model id', () => {
    const read = readBedrockConfig({
      ...BASE_ENV,
      BEDROCK_MODEL_ID: 'amazon.nova-lite-v1:0',
    });
    expect(read.ok).toBe(false);
  });
  it('maps env to BedrockConfig with bearer auth', () => {
    const read = config();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.config.region).toBe(DEFAULT_AWS_REGION);
    expect(read.config.model).toBe(DEFAULT_BEDROCK_MODEL_ID);
    expect(read.config.bearerToken).toBe('bedrock-test-key');
    expect(read.config.timeoutMs).toBe(LLM_TIMEOUT_MS);
    expect(read.config.maxIterations).toBe(MAX_TOOL_ITERATIONS);
  });
});

describe('wireToConverse', () => {
  it('maps system, assistant tool calls, and tool results', () => {
    const { system, messages } = wireToConverse([
      { role: 'system', content: 'You are helpful.' },
      { role: 'user', content: 'Hello' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'tu_1',
            type: 'function',
            function: { name: 'ping', arguments: '{"n":1}' },
          },
        ],
      },
      { role: 'tool', content: '{"ok":true}', tool_call_id: 'tu_1' },
    ]);
    expect(system).toEqual([{ text: 'You are helpful.' }]);
    expect(messages[0]).toEqual({ role: 'user', content: [{ text: 'Hello' }] });
    expect(messages[1]?.content[0]).toMatchObject({
      toolUse: { toolUseId: 'tu_1', name: 'ping' },
    });
    expect(messages[2]?.content[0]).toMatchObject({
      toolResult: { toolUseId: 'tu_1' },
    });
  });
});

function echoTool(): AgentTool {
  return {
    definition: {
      name: 'echo',
      description: 'Echoes its argument.',
      parameters: toJsonSchema(z.object({ text: z.string() })),
    },
    schema: z.object({ text: z.string() }),
    handler: async (input) => {
      const parsed = input as { text: string };
      return { ok: true, output: { echoed: parsed.text } };
    },
  };
}

describe('BedrockClient — requests', () => {
  it('sends Bearer auth and Converse URL', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    let seenUrl = '';
    let auth = '';
    const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
      seenUrl = url;
      auth = init.headers['Authorization'] ?? '';
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            output: { message: { content: [{ text: 'done' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
          }),
      };
    };
    const client = new BedrockClient({ config: read.config, fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop({
      agent: 'planner',
      runId: 'run-1',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [echoTool()],
      now: () => 0,
    });
    expect(outcome.status).toBe('ok');
    expect(seenUrl).toBe(converseEndpoint(DEFAULT_AWS_REGION, DEFAULT_BEDROCK_MODEL_ID));
    expect(auth).toBe('Bearer bedrock-test-key');
  });

  it('maps a tool-use response into the wire tool loop', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    let call = 0;
    const fetchImpl = async () => {
      call += 1;
      if (call === 1) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({
              output: {
                message: {
                  content: [
                    {
                      toolUse: {
                        toolUseId: 'tu_echo',
                        name: 'echo',
                        input: { text: 'ping' },
                      },
                    },
                  ],
                },
              },
              stopReason: 'tool_use',
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            output: { message: { content: [{ text: '{"echoed":"ping"}' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
          }),
      };
    };
    const client = new BedrockClient({ config: read.config, fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop({
      agent: 'planner',
      runId: 'run-2',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'use echo' }],
      tools: [echoTool()],
      now: () => 0,
    });
    expect(outcome.toolCalls).toHaveLength(1);
    expect(outcome.toolCalls[0]?.tool).toBe('echo');
    expect(outcome.status).toBe('ok');
  });

  it('throttling becomes a failed run (caller uses deterministic fallback)', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    const fetchImpl = async () => ({
      ok: false,
      status: 429,
      headers: { get: () => null },
      text: async () => '{"message":"ThrottlingException"}',
    });
    const client = new BedrockClient({ config: read.config, fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop({
      agent: 'planner',
      runId: 'run-3',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      now: () => 0,
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.failure?.reason).toBe('http_error');
  });
});

describe('parseConverseTurn', () => {
  it('reads text and toolUse blocks', () => {
    const turn = parseConverseTurn('mistral.mistral-large-2402-v1:0', {
      output: {
        message: {
          content: [
            { text: 'hello ' },
            {
              toolUse: { toolUseId: 'id1', name: 'foo', input: { bar: 1 } },
            },
          ],
        },
      },
      usage: { inputTokens: 3, outputTokens: 2 },
    });
    expect(turn?.content).toBe('hello ');
    expect(turn?.toolCalls[0]?.function.name).toBe('foo');
  });
});

describe('converseToolConfig', () => {
  it('builds toolSpec entries', () => {
    const tool: AgentTool = {
      definition: {
        name: 'add',
        description: 'add numbers',
        parameters: toJsonSchema(z.object({ a: z.number(), b: z.number() })),
      },
      schema: z.object({ a: z.number(), b: z.number() }),
      handler: async (input) => {
        const parsed = input as { a: number; b: number };
        return { ok: true, output: parsed.a + parsed.b };
      },
    };
    const cfg = converseToolConfig([tool], false);
    expect(cfg?.tools[0]?.toolSpec.name).toBe('add');
    expect(cfg && 'toolChoice' in cfg).toBe(false);
  });
});
