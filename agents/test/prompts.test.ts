/**
 * Prompt integrity.
 *
 * `prompt.md` is the source of truth (prompt.md §18) and `prompt.generated.ts` is what ships
 * (see `src/agents/README.md` for why a generated module is the only form that works in a Worker,
 * in Vitest and under `tsx`). If the two drift, an outdated prompt ships silently — so this test
 * fails on any difference, byte for byte.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as bookerPrompt from '../src/agents/booker/prompt.generated';
import * as financePrompt from '../src/agents/finance/prompt.generated';
import { parsePromptVersion, promptBody } from '../src/agents/harness';
import * as operatorPrompt from '../src/agents/operator-assistant/prompt.generated';
import * as plannerPrompt from '../src/agents/planner/prompt.generated';
import * as travelPrompt from '../src/agents/travel-assistant/prompt.generated';
import * as monitorPrompt from '../src/agents/trip-monitor/prompt.generated';

const here = dirname(fileURLToPath(import.meta.url));
const agentsDir = resolve(here, '../src/agents');

const AGENT_FOLDERS = [
  'planner',
  'finance',
  'booker',
  'trip-monitor',
  'operator-assistant',
  'travel-assistant',
] as const;

const GENERATED: Readonly<Record<string, { promptSource: string; promptVersion: string }>> = {
  planner: plannerPrompt,
  finance: financePrompt,
  booker: bookerPrompt,
  'trip-monitor': monitorPrompt,
  'operator-assistant': operatorPrompt,
  'travel-assistant': travelPrompt,
};

describe('prompt.md files', () => {
  it('exist for exactly the six agents', () => {
    const folders = readdirSync(agentsDir).filter((name) =>
      statSync(join(agentsDir, name)).isDirectory(),
    );
    expect(folders.sort()).toEqual([...AGENT_FOLDERS].sort());
  });

  it('are byte-for-byte what the generated module contains', () => {
    for (const folder of AGENT_FOLDERS) {
      const source = readFileSync(join(agentsDir, folder, 'prompt.md'), 'utf8');
      expect(GENERATED[folder]?.promptSource, `${folder}: re-run \`pnpm gen:prompts\``).toBe(
        source,
      );
    }
  });

  it('declare a version, and the generated module agrees', () => {
    for (const folder of AGENT_FOLDERS) {
      const source = readFileSync(join(agentsDir, folder, 'prompt.md'), 'utf8');
      const version = parsePromptVersion(source, folder.replace(/-/g, '_') as never);
      expect(version).toMatch(/@\d+$/);
      expect(GENERATED[folder]?.promptVersion).toBe(version);
    }
  });

  it('carry the non-negotiable rules of prompt.md §10 (R7, R8, language, brevity)', () => {
    for (const folder of AGENT_FOLDERS) {
      const source = readFileSync(join(agentsDir, folder, 'prompt.md'), 'utf8').toLowerCase();
      // R7 — never invent a price, a booking or an availability.
      expect(source, folder).toMatch(/never invent (a )?(price|availability|a booking)/);
      // §10 — keep it short.
      expect(source, folder).toMatch(
        /keep it short|short sentences|three sentences|one to four short/,
      );
      // §10 — answer in the tourist's language (the tourist-facing agents only).
      if (folder === 'planner' || folder === 'finance' || folder === 'travel-assistant') {
        expect(source, folder).toMatch(/language/);
      }
    }
  });

  it('tell the tourist-facing agents how to handle a route that is not offered (R8)', () => {
    const planner = readFileSync(join(agentsDir, 'planner', 'prompt.md'), 'utf8').toLowerCase();
    expect(planner).toContain('not offered');
    expect(planner).toContain('contact the operator');
    const finance = readFileSync(join(agentsDir, 'finance', 'prompt.md'), 'utf8').toLowerCase();
    expect(finance).toContain('contact the operator');
  });

  it('never hard-code a model name in a prompt', () => {
    for (const folder of AGENT_FOLDERS) {
      const source = readFileSync(join(agentsDir, folder, 'prompt.md'), 'utf8');
      expect(source, folder).not.toMatch(
        /openai\/|anthropic\/|google\/|meta-llama\/|gpt-4|claude-3/i,
      );
    }
  });

  it('strip the version header before the prompt reaches the model', () => {
    for (const folder of AGENT_FOLDERS) {
      const source = readFileSync(join(agentsDir, folder, 'prompt.md'), 'utf8');
      const body = promptBody(source);
      expect(body.startsWith('<!--')).toBe(false);
      expect(body.length).toBeGreaterThan(300);
    }
  });
});
