/**
 * Purity guards.
 *
 * The brief and prompt.md §4/§18 require this package to be **pure TypeScript with no Worker API and
 * no Node-only API**: it runs inside a Cloudflare Worker, receives its configuration as a parameter
 * object, and must be reproducible in a test. These checks are cheap and they catch the exact
 * regressions that would break that (a stray `node:fs`, a `process.env` read, a `Date.now()` that
 * makes a run non-deterministic).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '../src');

/** Every `.ts` file under `src/`, recursively. */
function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (entry.endsWith('.ts')) out.push(full);
  }
  return out;
}

/**
 * The generated prompt modules are the *text* of a prompt.md, quoted in a string literal — they are
 * data, not code, and a prompt saying "the request window." must not fail a code check.
 */
const CODE_FILES = sourceFiles(srcDir).filter((file) => !file.endsWith('prompt.generated.ts'));
const FILES = sourceFiles(srcDir);

/**
 * Removes `//` and block comments so a check cannot be fooled by prose ("the request window…").
 * A simple line-based strip is enough here: the sources contain no string literal with `//` inside.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
}

describe('the package is Worker-safe and deterministic', () => {
  it('finds the sources (a broken path would make every check below vacuous)', () => {
    expect(FILES.length).toBeGreaterThan(20);
  });

  it('imports no Node built-in', () => {
    for (const file of CODE_FILES) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/from ['"]node:/);
      expect(source, file).not.toMatch(/require\(['"]node:/);
    }
  });

  it('reads no environment variable', () => {
    for (const file of CODE_FILES) {
      const source = readFileSync(file, 'utf8');
      // The word may appear in a comment explaining *why* we do not read it; an actual read may not.
      expect(stripComments(source), file).not.toMatch(/process\.env/);
    }
  });

  it('uses no ambient clock or randomness in production code', () => {
    for (const file of CODE_FILES) {
      const source = readFileSync(file, 'utf8');
      const code = stripComments(source);
      // Time comes from the injected `Clock`; ids come from `@safarios/shared`.
      expect(code, file).not.toMatch(/Date\.now\(\)/);
      expect(code, file).not.toMatch(/Math\.random\(\)/);
      expect(code, file).not.toMatch(/new Date\(\s*\)/);
    }
  });

  it('uses the Worker/browser globals it may use, and no others', () => {
    for (const file of CODE_FILES) {
      const code = stripComments(readFileSync(file, 'utf8'));
      // `fetch` is allowed (the LLM client) and `setTimeout`/`clearTimeout` exist in workerd too.
      // These browser-only globals would be `undefined` in a Worker, so their use is a bug. `window`
      // is deliberately not listed: it is a very common local variable name ("a request window").
      for (const global of ['document', 'localStorage', 'navigator', 'alert', 'XMLHttpRequest']) {
        expect(code, `${file} uses ${global}`).not.toMatch(
          new RegExp(`(?:^|[^.\\w])${global}\\s*\\.`),
        );
        expect(code, `${file} uses globalThis.${global}`).not.toMatch(
          new RegExp(`globalThis\\.${global}\\b`),
        );
      }
    }
  });

  it('declares no `any` in src', () => {
    for (const file of CODE_FILES) {
      const code = stripComments(readFileSync(file, 'utf8'));
      expect(code, file).not.toMatch(/:\s*any\b/);
      expect(code, file).not.toMatch(/\bas any\b/);
    }
  });

  it('never imports another workspace package besides shared', () => {
    for (const file of CODE_FILES) {
      const source = readFileSync(file, 'utf8');
      const imports = [...source.matchAll(/from ['"](@[a-z-]+\/[a-z-]+)/g)].map(
        (match) => match[1],
      );
      for (const specifier of imports) {
        expect(specifier, file).toBe('@safarios/shared');
      }
    }
  });
});
