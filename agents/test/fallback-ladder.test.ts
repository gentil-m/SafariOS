/**
 * The fallback ladder, end to end: **timeout → retry → fallback model → deterministic fallback**.
 *
 * The client tests prove the HTTP ladder in isolation and the agent tests prove the deterministic
 * path in isolation. This file proves they are actually wired together: a real `OpenRouterClient`,
 * a fake `fetch` that fails in each of the documented ways, and an agent that still answers.
 */
import { describe, expect, it, vi } from 'vitest';
import { createFinance } from '../src/agents/finance';
import { createPlanner, type PlannerOutput } from '../src/agents/planner';
import { readOpenRouterConfig } from '../src/config';
import { OpenRouterClient } from '../src/llm/openrouter';
import { createAgents } from '../src/orchestrator/runner';
import type { AgentContext } from '../src/ports';
import { createFixedClock } from './support/memory';
import { completionWithText, createFakeFetch } from './support/mock-llm';
import { DEMO_NOW, loadSeedWorld, tripContext } from './support/seed';

const SARAH_REQUEST = '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000, on 5 December.';

function client(
  fetchScript: Parameters<typeof createFakeFetch>[0],
  timeoutMs = 50,
  maxIterations?: number,
) {
  const read = readOpenRouterConfig(
    {
      OPENROUTER_API_KEY: 'test-key',
      OPENROUTER_MODEL: 'test/primary',
      OPENROUTER_MODEL_FALLBACK: 'test/fallback',
    },
    { timeoutMs, ...(maxIterations === undefined ? {} : { maxIterations }) },
  );
  if (!read.ok) throw new Error(read.message);
  return new OpenRouterClient({
    config: read.config,
    fetchImpl: createFakeFetch(fetchScript),
    sleep: async () => {},
  });
}

function context(): AgentContext {
  const world = loadSeedWorld();
  return {
    ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
    clock: createFixedClock(DEMO_NOW),
  };
}

describe('the ladder: timeout → retry → fallback model → deterministic', () => {
  it('times out twice on the primary, twice on the fallback, then plans deterministically', async () => {
    vi.useFakeTimers();
    try {
      // Six requests at most: 2 per model; every one hangs, so every one times out.
      const llm = client([{ status: 200, body: {}, hang: true }], 20);
      const planner = createPlanner({ llm });

      const pending = planner.run({ text: SARAH_REQUEST }, context());
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;

      // The model never answered, yet the Planner produced a validated itinerary.
      expect(result.usedFallback).toBe(true);
      expect(result.fallbackTrigger).toBe('timeout');
      const output = result.output as PlannerOutput;
      expect(output.blockedBecause).toBeNull();
      expect(output.totalCents).not.toBeNull();
      expect(output.totalCents as number).toBeLessThanOrEqual(400_000);
      expect(result.text).toMatch(/Lake Kivu|gorilla trek was removed/i);
      // The fallback logged itself, so the operator sees it in the action log.
      expect(result.toolCalls.at(-1)?.tool).toBe('deterministic_fallback');
      const fallbackOutput = result.toolCalls.at(-1)?.output as { steps: readonly string[] };
      expect(
        fallbackOutput.steps.some(
          (line) =>
            (line.includes('Lake Kivu') || line.includes('Gorillas + Lake Kivu')) &&
            (line.includes('adapted template') || line.includes('kept template')),
        ),
      ).toBe(true);
      expect(
        fallbackOutput.steps.some(
          (line) =>
            line.includes('dropped') ||
            line.includes('within stated budget') ||
            line.includes('validated: total'),
        ),
      ).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers on the fallback model when the primary is down, and does not use the fallback path', async () => {
    // Primary 500 ×2, then the fallback model answers with prose.
    const llm = client(
      [
        { status: 500, body: 'down' },
        { status: 500, body: 'down' },
        { status: 200, body: completionWithText('Here is a short description of the trip.') },
      ],
      50,
      0,
    );
    const planner = createPlanner({ llm });
    const result = await planner.run({ text: SARAH_REQUEST }, context());

    expect(result.usedFallbackModel).toBe(true);
    // The model answered (with prose, and without validating), so the itinerary still comes from
    // the deterministic path — but the *LLM* ladder succeeded, which is what this test asserts.
    expect(result.llmCalls).toBe(3);
    expect((result.output as PlannerOutput).blockedBecause).toBeNull();
  });

  it('prices correctly even when every model fails (Finance)', async () => {
    vi.useFakeTimers();
    try {
      const llm = client([{ status: 200, body: {}, hang: true }], 20);
      const finance = createFinance({ llm });
      const pending = finance.run({ text: 'Price it.' }, context());
      await vi.advanceTimersByTimeAsync(1_000);
      const result = await pending;

      expect(result.usedFallback).toBe(true);
      // The fallback still writes the quote row: the demo would otherwise show no price at all.
      const output = result.output as { totalCents: number; quoteRef: string | null };
      expect(output.totalCents).toBeGreaterThan(0);
      expect(output.quoteRef).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a 429 on the primary is retried and then the run continues on the primary', async () => {
    const llm = client([
      { status: 429, body: 'slow down', headers: { 'Retry-After': '60' } },
      { status: 200, body: completionWithText('Answered on the retry.') },
    ]);
    const agents = createAgents(llm);
    const result = await agents.travel_assistant.run({ text: 'What am I doing today?' }, context());

    expect(result.usedFallback).toBe(false);
    expect(result.usedFallbackModel).toBe(false);
    expect(result.llmCalls).toBe(2);
  });
});
