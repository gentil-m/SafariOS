import { describe, expect, it } from 'vitest';
import { wireToConverse } from '../src/llm/bedrock';
import type { ToolCallRecord } from '../src/llm/openrouter';
import { parseToolResultForConverse, serialiseToolOutputForLlm } from '../src/llm/tool-transcript';

describe('tool transcript for Bedrock', () => {
  it('serialises truncated tool payloads as valid JSON objects', () => {
    const record: ToolCallRecord = {
      run_id: 'run_test',
      agent: 'planner',
      tool: 'validate_itinerary',
      input: {},
      output: {
        ok: true,
        output: {
          valid: false,
          violations: Array.from({ length: 200 }, (_, index) => ({
            code: 'budget_exceeded',
            n: index,
          })),
          itinerary: {
            days: Array.from({ length: 20 }, (_, index) => ({
              day: index + 1,
              steps: Array.from({ length: 8 }, () => ({ kind: 'activity', activityRef: 'act_x' })),
            })),
          },
        },
      },
      status: 'ok',
      duration_ms: 1,
      ts: '2026-01-01T00:00:00.000Z',
    };
    const body = serialiseToolOutputForLlm(record, 2_000);
    expect(() => JSON.parse(body)).not.toThrow();
    const parsed = JSON.parse(body) as Record<string, unknown>;
    expect(typeof parsed).toBe('object');
    expect(parsed).not.toBeNull();
    expect(Array.isArray(parsed)).toBe(false);
  });

  it('wireToConverse uses json only for parseable objects and text otherwise', () => {
    const malformed = '{not json';
    const parsed = parseToolResultForConverse(malformed);
    expect(parsed.kind).toBe('text');

    const { messages } = wireToConverse([
      { role: 'user', content: 'plan' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', function: { name: 'validate_itinerary', arguments: '{}' } }],
      },
      { role: 'tool', content: malformed, tool_call_id: 'call_1' },
    ]);
    const toolMessage = messages.find((message) =>
      message.content.some((block) => 'toolResult' in block),
    );
    const toolBlock = toolMessage?.content[0];
    expect(toolBlock).toBeDefined();
    if (toolBlock === undefined || !('toolResult' in toolBlock)) return;
    const inner = toolBlock.toolResult.content[0];
    expect(inner).toBeDefined();
    if (inner === undefined) return;
    expect('text' in inner).toBe(true);
    expect('json' in inner).toBe(false);
  });

  it('wireToConverse embeds valid tool JSON objects', () => {
    const content = serialiseToolOutputForLlm({
      run_id: 'run_test',
      agent: 'planner',
      tool: 'validate_itinerary',
      input: {},
      output: { ok: true, output: { valid: false, totalCents: 500_000 } },
      status: 'ok',
      duration_ms: 1,
      ts: '2026-01-01T00:00:00.000Z',
    });
    const { messages } = wireToConverse([
      { role: 'user', content: 'plan' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', function: { name: 'validate_itinerary', arguments: '{}' } }],
      },
      { role: 'tool', content, tool_call_id: 'call_1' },
    ]);
    const toolMessage = messages.find((message) =>
      message.content.some((block) => 'toolResult' in block),
    );
    const inner = toolMessage?.content[0];
    if (inner === undefined || !('toolResult' in inner)) return;
    const block = inner.toolResult.content[0];
    expect(block).toBeDefined();
    if (block === undefined) return;
    expect('json' in block).toBe(true);
    if (!('json' in block)) return;
    expect(typeof block.json).toBe('object');
    expect(block.json).not.toBeNull();
  });
});
