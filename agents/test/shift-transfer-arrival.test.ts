import { describe, expect, it } from 'vitest';
import { tripMonitorTools } from '../src/agents/trip-monitor/tools';
import type { ToolResult } from '../src/errors';
import type { AgentContext } from '../src/ports';
import type { ToolSpec } from '../src/tools/define';
import { createMemWriter } from './support/memory';
import { loadSeedWorld, tripContext } from './support/seed';

async function call(
  tools: readonly ToolSpec[],
  name: string,
  args: unknown,
  context: AgentContext,
): Promise<ToolResult<unknown>> {
  const tool = tools.find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`No tool ${name}`);
  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) {
    return { ok: false, code: 'invalid_arguments', message: parsed.error.message };
  }
  return tool.handler(parsed.data as never, context);
}

function expectOk<T>(result: ToolResult<T>): T {
  if (result.ok === false) {
    throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  }
  return result.output;
}

describe('shift_transfer airport pickup', () => {
  it('ignores a wrong client new_start_at when newArrivalAt is on the run', async () => {
    const world = loadSeedWorld();
    const writer = createMemWriter();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      writer,
      facts: { newArrivalAt: '2026-12-05T10:30:00.000Z' },
    };
    const output = expectOk(
      await call(
        tripMonitorTools,
        'shift_transfer',
        {
          step_ref: 'stp_01M3TC5HZ80000000000000001',
          new_start_at: '2026-12-05T14:30:00.000Z',
        },
        context,
      ),
    ) as { newStartAt: string; clientTimeIgnored: string | null };
    expect(output.newStartAt).toBe('2026-12-05T10:30:00.000Z');
    expect(output.clientTimeIgnored).toBe('2026-12-05T14:30:00.000Z');
  });
});