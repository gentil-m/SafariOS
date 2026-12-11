/**
 * Amazon Bedrock Converse client: auth headers, Converse wire shape, tool-loop mapping, and the
 * retry → fallback-model → give-up ladder (mirrors `openrouter.test.ts`).
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_AWS_REGION,
  DEFAULT_BEDROCK_MODEL_ID,
  isAllowedBedrockModelId,
  isGrokBedrockModelId,
  isMistralBedrockModelId,
  LLM_TIMEOUT_MS,
  MAX_TOOL_ITERATIONS,
  readBedrockConfig,
} from '../src/config';
import {
  BedrockClient,
  converseEndpoint,
  converseRequestToolConfig,
  converseToolConfig,
  parseConverseTurn,
  parseEmbeddedToolCalls,
  terminalToolSucceeded,
  terminalToolsForAgent,
  transcriptUsesConverseTools,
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

describe('isGrokBedrockModelId', () => {
  it('accepts global and us inference profiles', () => {
    expect(isGrokBedrockModelId('global.xai.grok-4.7')).toBe(true);
    expect(isGrokBedrockModelId('us.xai.grok-4.7')).toBe(true);
  });
  it('rejects mistral ids', () => {
    expect(isGrokBedrockModelId('mistral.mistral-large-2402-v1:0')).toBe(false);
  });
});

describe('isAllowedBedrockModelId', () => {
  it('accepts grok and mistral', () => {
    expect(isAllowedBedrockModelId('global.xai.grok-4.7')).toBe(true);
    expect(isAllowedBedrockModelId('mistral.mistral-large-2402-v1:0')).toBe(true);
  });
});

describe('readBedrockConfig', () => {
  it('fails without credentials', () => {
    const read = readBedrockConfig({ BEDROCK_MODEL_ID: DEFAULT_BEDROCK_MODEL_ID });
    expect(read.ok).toBe(false);
  });
  it('rejects an unsupported model id', () => {
    const read = readBedrockConfig({
      ...BASE_ENV,
      BEDROCK_MODEL_ID: 'amazon.nova-lite-v1:0',
    });
    expect(read.ok).toBe(false);
  });
  it('defaults grok reasoning effort and output budget', () => {
    const read = config();
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.config.reasoningEffort).toBe('high');
    expect(read.config.maxOutputTokens).toBe(8192);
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

  it('drops assistant prose when tool calls are present (no text+toolUse)', () => {
    const { messages } = wireToConverse([
      { role: 'user', content: 'fix the delay' },
      {
        role: 'assistant',
        content: 'I will shift the transfer first.',
        tool_calls: [
          {
            id: 'tu_2',
            type: 'function',
            function: { name: 'shift_transfer', arguments: '{}' },
          },
        ],
      },
    ]);
    expect(messages).toHaveLength(2);
    expect(messages[1]?.content).toEqual([
      {
        toolUse: { toolUseId: 'tu_2', name: 'shift_transfer', input: {} },
      },
    ]);
    for (const message of messages) {
      if (message.role !== 'assistant') continue;
      const hasText = message.content.some((block) => 'text' in block);
      const hasTool = message.content.some((block) => 'toolUse' in block);
      expect(hasText && hasTool).toBe(false);
    }
  });

  it('groups parallel tool results into one user message', () => {
    const { messages } = wireToConverse([
      { role: 'user', content: 'book everything' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'tu_a',
            type: 'function',
            function: { name: 'check_availability', arguments: '{"kind":"room"}' },
          },
          {
            id: 'tu_b',
            type: 'function',
            function: { name: 'check_availability', arguments: '{"kind":"vehicle"}' },
          },
          {
            id: 'tu_c',
            type: 'function',
            function: { name: 'check_availability', arguments: '{"kind":"driver"}' },
          },
        ],
      },
      { role: 'tool', content: '{"ok":true,"slots":[]}', tool_call_id: 'tu_a' },
      { role: 'tool', content: '{"ok":true,"slots":[]}', tool_call_id: 'tu_b' },
      { role: 'tool', content: '{"ok":true,"slots":[]}', tool_call_id: 'tu_c' },
    ]);
    expect(messages).toHaveLength(3);
    expect(messages[1]?.content).toHaveLength(3);
    const results = messages[2]?.content ?? [];
    expect(results).toHaveLength(3);
    expect(
      results.map((block) => ('toolResult' in block ? block.toolResult.toolUseId : null)),
    ).toEqual(['tu_a', 'tu_b', 'tu_c']);
  });

  it('keeps strict user/assistant alternation', () => {
    const { messages } = wireToConverse([
      { role: 'user', content: 'one' },
      { role: 'user', content: 'two' },
      {
        role: 'assistant',
        content: 'reply',
        tool_calls: [
          {
            id: 'tu_x',
            type: 'function',
            function: { name: 'ping', arguments: '{}' },
          },
        ],
      },
      { role: 'tool', content: '{"pong":true}', tool_call_id: 'tu_x' },
      { role: 'assistant', content: 'done' },
    ]);
    for (let index = 1; index < messages.length; index += 1) {
      expect(messages[index]?.role).not.toBe(messages[index - 1]?.role);
    }
    expect(messages[0]?.content).toEqual([{ text: 'one' }, { text: 'two' }]);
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
    let requestBody = '';
    const fetchImpl = async (
      url: string,
      init: { headers: Record<string, string>; body?: string },
    ) => {
      seenUrl = url;
      auth = init.headers['Authorization'] ?? '';
      requestBody = init.body ?? '';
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
    const sent = JSON.parse(requestBody) as {
      inferenceConfig?: { maxTokens?: number; temperature?: number };
      additionalModelRequestFields?: { reasoning_effort?: string };
    };
    expect(sent.inferenceConfig).toEqual({ maxTokens: read.config.maxOutputTokens });
    expect(sent.additionalModelRequestFields).toEqual({ reasoning_effort: 'xhigh' });
  });

  it('keeps temperature for Mistral Converse requests', async () => {
    const read = config({ BEDROCK_MODEL_ID: 'mistral.mistral-large-2402-v1:0' });
    if (!read.ok) throw new Error('config');
    let requestBody = '';
    const client = new BedrockClient({
      config: read.config,
      fetchImpl: async (_url: string, init: { body?: string }) => {
        requestBody = init.body ?? '';
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({ output: { message: { content: [{ text: 'done' }] } } }),
        };
      },
      sleep: noSleep,
    });

    await client.runToolLoop({
      agent: 'companion_chat',
      runId: 'run-mistral-temperature',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      now: () => 0,
    });

    expect(JSON.parse(requestBody)).toMatchObject({
      inferenceConfig: { maxTokens: read.config.maxOutputTokens, temperature: 0.2 },
    });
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

  it('uses the fallback model when Bedrock returns an empty assistant turn', async () => {
    const read = config({ BEDROCK_MODEL_ID_FALLBACK: 'global.xai.grok-4.3' });
    if (!read.ok) throw new Error('config');
    const urls: string[] = [];
    const client = new BedrockClient({
      config: {
        ...read.config,
        maxAttempts: 1,
        fallbackOnEmptyResponseOnly: true,
      },
      fetchImpl: async (url: string) => {
        urls.push(url);
        const content = urls.length === 1 ? '' : 'draft';
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({
              output: { message: { content: [{ text: content }] } },
              stopReason: 'end_turn',
            }),
        };
      },
      sleep: noSleep,
    });

    const outcome = await client.runToolLoop({
      agent: 'blog_draft',
      runId: 'run-empty-response-fallback',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Write a draft.' }],
      tools: [],
      now: () => 0,
    });

    expect(outcome.status).toBe('ok');
    expect(outcome.text).toBe('draft');
    expect(outcome.usedFallbackModel).toBe(true);
    expect(urls).toEqual([
      converseEndpoint(DEFAULT_AWS_REGION, DEFAULT_BEDROCK_MODEL_ID),
      converseEndpoint(DEFAULT_AWS_REGION, 'global.xai.grok-4.3'),
    ]);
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

  it('keeps bounded network diagnostics without retaining exception text', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    const privateText = 'transport-detail-must-not-leak';
    const cause = Object.assign(new Error(privateText), { code: 'ECONNRESET' });
    const fetchError = Object.assign(new TypeError(privateText), { cause });
    const client = new BedrockClient({
      config: read.config,
      fetchImpl: async () => {
        throw fetchError;
      },
      sleep: noSleep,
    });

    const outcome = await client.runToolLoop({
      agent: 'companion_chat',
      runId: 'run-network-diagnostics',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      now: () => 0,
    });

    expect(outcome.failure).toMatchObject({
      reason: 'network_error',
      status: null,
      diagnostic: {
        stage: 'fetch',
        errorName: 'TypeError',
        causeName: 'Error',
        causeCode: 'ECONNRESET',
      },
    });
    expect(JSON.stringify(outcome.failure)).not.toContain(privateText);
  });

  it('preserves AWS status and allowlisted response metadata when reading the body fails', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    const client = new BedrockClient({
      config: read.config,
      fetchImpl: async () => ({
        ok: false,
        status: 400,
        headers: {
          get: (name: string) =>
            name.toLowerCase() === 'x-amzn-requestid'
              ? '12345678-abcd'
              : name.toLowerCase() === 'x-amzn-errortype'
                ? 'ValidationException:httpStatusCode'
                : null,
        },
        text: async () => {
          throw new TypeError('private response body details');
        },
      }),
      sleep: noSleep,
    });

    const outcome = await client.runToolLoop({
      agent: 'companion_chat',
      runId: 'run-body-read-failure',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      now: () => 0,
    });

    expect(outcome.failure).toMatchObject({
      reason: 'http_error',
      status: 400,
      diagnostic: {
        stage: 'response_body',
        errorName: 'TypeError',
        awsRequestId: '12345678-abcd',
        awsErrorCode: 'ValidationException',
      },
    });
    expect(JSON.stringify(outcome.failure)).not.toContain('private response body details');
  });

  it('extracts only allowlisted AWS error codes from response bodies', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    const privateText = 'private-provider-message';
    const response = new Response(
      JSON.stringify({
        __type: 'com.amazon.coral#ValidationException',
        message: privateText,
      }),
      {
        status: 400,
        headers: { 'x-amzn-requestid': 'aws-request-87654321' },
      },
    );
    const client = new BedrockClient({
      config: read.config,
      fetchImpl: async () => response,
      sleep: noSleep,
    });

    const outcome = await client.runToolLoop({
      agent: 'companion_chat',
      runId: 'run-provider-diagnostic',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      now: () => 0,
    });

    expect(outcome.failure).toMatchObject({
      reason: 'http_error',
      status: 400,
      diagnostic: {
        stage: 'response_body',
        awsRequestId: 'aws-request-87654321',
        awsErrorCode: 'ValidationException',
      },
    });
    expect(JSON.stringify(outcome.failure?.diagnostic)).not.toContain(privateText);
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
    expect(cfg?.toolChoice).toEqual({ any: {} });
  });

  it('uses toolChoice auto on wrap-up', () => {
    const tool: AgentTool = echoTool();
    expect(converseToolConfig([tool], true)?.toolChoice).toEqual({ auto: {} });
  });
});

describe('converseRequestToolConfig', () => {
  it('omits toolConfig on wrap-up when the transcript has no tool blocks', () => {
    const tool = echoTool();
    const { messages } = wireToConverse([{ role: 'user', content: 'hi' }]);
    expect(transcriptUsesConverseTools(messages)).toBe(false);
    expect(converseRequestToolConfig([tool], messages, true)).toBeUndefined();
  });

  it('keeps toolConfig on wrap-up when toolUse/toolResult are in the transcript', () => {
    const tool = echoTool();
    const { messages } = wireToConverse([
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tu_1', type: 'function', function: { name: 'echo', arguments: '{}' } }],
      },
      { role: 'tool', content: '{"ok":true}', tool_call_id: 'tu_1' },
    ]);
    expect(transcriptUsesConverseTools(messages)).toBe(true);
    const cfg = converseRequestToolConfig([tool], messages, true);
    expect(cfg).toBeDefined();
    expect(cfg?.toolChoice).toEqual({ auto: {} });
  });
});

describe('terminalToolSucceeded', () => {
  it('requires validate_itinerary valid=true', () => {
    expect(
      terminalToolSucceeded({
        run_id: 'r',
        agent: 'planner',
        tool: 'validate_itinerary',
        input: {},
        output: {
          ok: true,
          output: { valid: false, violations: [{ code: 'permit_unavailable' }] },
        },
        status: 'ok',
        duration_ms: 1,
        ts: '2026-01-01T00:00:00.000Z',
      }),
    ).toBe(false);
    expect(
      terminalToolSucceeded({
        run_id: 'r',
        agent: 'planner',
        tool: 'validate_itinerary',
        input: {},
        output: { ok: true, output: { valid: true, violations: [] } },
        status: 'ok',
        duration_ms: 1,
        ts: '2026-01-01T00:00:00.000Z',
      }),
    ).toBe(true);
  });
});

describe('parseEmbeddedToolCalls', () => {
  it('parses a faux OpenAI-style tool array in prose', () => {
    const text = 'Sure, here you go:\n[{"name":"echo","arguments":{"text":"hi"}}]';
    const calls = parseEmbeddedToolCalls(text, new Set(['echo']));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.function.name).toBe('echo');
    expect(JSON.parse(calls[0]?.function.arguments ?? '{}')).toEqual({ text: 'hi' });
  });

  it('ignores tools that are not declared', () => {
    const text = '[{"name":"unknown","arguments":{}}]';
    expect(parseEmbeddedToolCalls(text, new Set(['echo']))).toEqual([]);
  });
});

describe('terminalToolsForAgent', () => {
  it('names planner and finance terminal tools', () => {
    expect(terminalToolsForAgent('planner')).toContain('validate_itinerary');
    expect(terminalToolsForAgent('finance')).toContain('create_quote_draft');
  });

  it('does not treat search_route_services as terminal (mid-run lookup)', () => {
    expect(terminalToolsForAgent('planner')).not.toContain('search_route_services');
    expect(terminalToolsForAgent('travel_assistant')).not.toContain('search_route_services');
  });

  it('lists travel_assistant read tools that end the forced-tool phase', () => {
    expect(terminalToolsForAgent('travel_assistant')).toEqual([
      'get_trip',
      'get_today_schedule',
      'get_contacts',
      'get_tourist_notes',
    ]);
  });
});

describe('BedrockClient — toolChoice any and terminal exit', () => {
  it('sends toolChoice.any while tools are active', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    let body = '';
    const fetchImpl = async (_url: string, init: { body: string }) => {
      body = init.body;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            output: { message: { content: [{ text: 'done' }] } },
            stopReason: 'end_turn',
            usage: { inputTokens: 1, outputTokens: 1 },
          }),
      };
    };
    const client = new BedrockClient({ config: read.config, fetchImpl, sleep: noSleep });
    await client.runToolLoop({
      agent: 'travel_assistant',
      runId: 'run-tc',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [echoTool()],
      now: () => 0,
    });
    const parsed = JSON.parse(body) as { toolConfig?: { toolChoice?: unknown } };
    expect(parsed.toolConfig?.toolChoice).toEqual({ any: {} });
  });

  it('ends the tool phase after a terminal planner tool succeeds', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    let call = 0;
    const bodies: string[] = [];
    const validateTool = (): AgentTool => ({
      definition: {
        name: 'validate_itinerary',
        description: 'validates',
        parameters: toJsonSchema(z.object({ ok: z.boolean() })),
      },
      schema: z.object({ ok: z.boolean() }),
      handler: async () => ({
        ok: true,
        output: { valid: true, violations: [], itinerary: { days: [], pax: 2 } },
      }),
    });
    const fetchImpl = async (_url: string, init: { body: string }) => {
      bodies.push(init.body);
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
                        toolUseId: 'tu_val',
                        name: 'validate_itinerary',
                        input: { ok: true },
                      },
                    },
                  ],
                },
              },
              stopReason: 'tool_use',
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            output: { message: { content: [{ text: 'Itinerary is ready.' }] } },
            stopReason: 'end_turn',
          }),
      };
    };
    const client = new BedrockClient({ config: read.config, fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop({
      agent: 'planner',
      runId: 'run-term',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'plan' }],
      tools: [validateTool()],
      now: () => 0,
    });
    expect(outcome.status).toBe('ok');
    expect(outcome.text).toBe('Itinerary is ready.');
    expect(outcome.iterations).toBe(1);
    expect(bodies).toHaveLength(2);
    const wrapBody = JSON.parse(bodies[1] ?? '{}') as {
      toolConfig?: { toolChoice?: unknown };
    };
    expect(wrapBody.toolConfig).toBeDefined();
    expect(wrapBody.toolConfig?.toolChoice).toEqual({ auto: {} });
  });

  it('does not end the tool phase when validate_itinerary is invalid', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    let call = 0;
    const validateTool = (): AgentTool => ({
      definition: {
        name: 'validate_itinerary',
        description: 'validates',
        parameters: toJsonSchema(z.object({ template_ref: z.string() })),
      },
      schema: z.object({ template_ref: z.string() }),
      handler: async () => ({
        ok: true,
        output: {
          valid: false,
          violations: [{ code: 'permit_unavailable', message: 'no permits' }],
        },
      }),
    });
    const fetchImpl = async () => {
      call += 1;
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
                      toolUseId: `tu_${String(call)}`,
                      name: 'validate_itinerary',
                      input: { template_ref: 'tpl_x' },
                    },
                  },
                ],
              },
            },
            stopReason: 'tool_use',
          }),
      };
    };
    const client = new BedrockClient({
      config: { ...read.config, maxIterations: 3 },
      fetchImpl,
      sleep: noSleep,
    });
    const outcome = await client.runToolLoop({
      agent: 'planner',
      runId: 'run-invalid-val',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'plan' }],
      tools: [validateTool()],
      now: () => 0,
    });
    expect(outcome.toolCalls.length).toBeGreaterThan(1);
    expect(call).toBeGreaterThan(2);
  });

  it('runs embedded JSON tool calls from prose', async () => {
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
                  content: [{ text: '[{"name":"echo","arguments":{"text":"pong"}}]' }],
                },
              },
              stopReason: 'end_turn',
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            output: { message: { content: [{ text: 'done' }] } },
            stopReason: 'end_turn',
          }),
      };
    };
    const client = new BedrockClient({ config: read.config, fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop({
      agent: 'planner',
      runId: 'run-emb',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'echo' }],
      tools: [echoTool()],
      now: () => 0,
    });
    expect(outcome.toolCalls[0]?.tool).toBe('echo');
    expect(outcome.toolCalls[0]?.status).toBe('ok');
  });

  it('tries fallbackModel when the primary model fails with model_fatal 404 without retrying 404', async () => {
    const read = config({ BEDROCK_MODEL_ID_FALLBACK: 'global.xai.grok-4.6' });
    if (!read.ok) throw new Error('config');
    const urls: string[] = [];
    const fetchImpl = async (url: string) => {
      urls.push(url);
      if (urls.length === 1) {
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({
              __type: 'com.amazon.coral#ResourceNotFoundException',
              message: 'Model not found',
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            output: { message: { content: [{ text: 'rescued' }] } },
            stopReason: 'end_turn',
          }),
      };
    };
    const client = new BedrockClient({
      config: { ...read.config, maxAttempts: 3 },
      fetchImpl,
      sleep: noSleep,
    });
    const outcome = await client.runToolLoop({
      agent: 'blog_draft',
      runId: 'run-model-fatal-fallback',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      now: () => 0,
    });
    expect(outcome.status).toBe('ok');
    expect(outcome.text).toBe('rescued');
    expect(outcome.usedFallbackModel).toBe(true);
    expect(urls).toEqual([
      converseEndpoint(DEFAULT_AWS_REGION, DEFAULT_BEDROCK_MODEL_ID),
      converseEndpoint(DEFAULT_AWS_REGION, 'global.xai.grok-4.6'),
    ]);
  });

  it('aborts immediately without retry when the caller signal aborts', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    const controller = new AbortController();
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      controller.abort();
      throw new DOMException('Aborted', 'AbortError');
    };
    const client = new BedrockClient({
      config: { ...read.config, maxAttempts: 3 },
      fetchImpl,
      sleep: noSleep,
    });
    const outcome = await client.runToolLoop({
      agent: 'planner',
      runId: 'run-caller-abort',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      signal: controller.signal,
      now: () => 0,
    });
    expect(outcome.status).toBe('failed');
    expect(calls).toBe(1);
  });

  it('skips the wrap-up call when skipWrapUp is enabled and toolPhaseComplete is true', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            output: {
              message: {
                content: [{ toolUse: { toolUseId: 'tu_1', name: 'echo', input: { text: 'ok' } } }],
              },
            },
            stopReason: 'tool_use',
          }),
      };
    };
    const client = new BedrockClient({ config: read.config, fetchImpl, sleep: noSleep });
    const outcome = await client.runToolLoop({
      agent: 'trip_discovery',
      runId: 'run-skip-wrapup',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [echoTool()],
      skipWrapUp: true,
      isToolPhaseComplete: (records) => records.length === 1,
      now: () => 0,
    });
    expect(outcome.status).toBe('ok');
    expect(calls).toBe(1);
    expect(outcome.llmCalls).toBe(1);
  });

  it('surfaces max_tokens with reasoningContent diagnostic when output budget is exhausted', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () =>
        JSON.stringify({
          output: {
            message: {
              content: [{ reasoningContent: { reasoningText: { text: 'thinking...' } } }],
            },
          },
          stopReason: 'max_tokens',
        }),
    });
    const client = new BedrockClient({
      config: { ...read.config, fallbackModel: null, maxAttempts: 1 },
      fetchImpl,
      sleep: noSleep,
    });
    const outcome = await client.runToolLoop({
      agent: 'blog_draft',
      runId: 'run-reasoning-max-tokens',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      now: () => 0,
    });
    expect(outcome.status).toBe('failed');
    expect(outcome.failure?.reason).toBe('empty_response');
    expect(outcome.failure?.message).toContain('maxTokens');
    expect(outcome.failure?.diagnostic).toMatchObject({
      stopReason: 'max_tokens',
      hasReasoning: true,
    });
  });

  it('stops immediately on guardrail_intervened without retrying', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            output: { message: { content: [{ text: 'Blocked.' }] } },
            stopReason: 'guardrail_intervened',
          }),
      };
    };
    const client = new BedrockClient({
      config: { ...read.config, maxAttempts: 3 },
      fetchImpl,
      sleep: noSleep,
    });
    const outcome = await client.runToolLoop({
      agent: 'planner',
      runId: 'run-guardrail',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      now: () => 0,
    });
    expect(outcome.status).toBe('failed');
    expect(calls).toBe(1);
    expect(outcome.failure?.diagnostic?.stopReason).toBe('guardrail_intervened');
  });

  it('enforces maxLlmCallsPerRun across retries', async () => {
    const read = config();
    if (!read.ok) throw new Error('config');
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return {
        ok: false,
        status: 503,
        headers: { get: () => null },
        text: async () => JSON.stringify({ message: 'unavailable' }),
      };
    };
    const client = new BedrockClient({
      config: { ...read.config, fallbackModel: null, maxAttempts: 5, maxLlmCallsPerRun: 2 },
      fetchImpl,
      sleep: noSleep,
    });
    const outcome = await client.runToolLoop({
      agent: 'planner',
      runId: 'run-call-budget',
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      now: () => 0,
    });
    expect(outcome.status).toBe('failed');
    expect(calls).toBe(2);
    expect(outcome.llmCalls).toBe(2);
  });
});
