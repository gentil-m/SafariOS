/**
 * Builds `src/generated/templates.ts` from `seed-data/data/templates.json`.
 *
 * Why a generated TS module: the four itinerary templates are **data the Worker must not read from
 * a filesystem at runtime** (prompt.md §4, R12). A generated module keeps the bundle self-contained,
 * makes `tsc` check the shape, and fails the build loudly when the templates file drifts — instead
 * of a Planner run silently seeing zero templates and refusing every request.
 *
 * Consistency with `gen-seed-index.mjs`: same pattern (a hand-checked allowlist of what is data,
 * a version hash for change detection, output never edited by hand). The templates are a *side
 * car*, not a contract table, so they are read explicitly rather than by scanning the folder.
 *
 * Run by `typecheck` and `test` of `@safarios/backend`, and on demand:
 *   pnpm --filter @safarios/backend gen:templates
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const here = dirname(new URL(import.meta.url).pathname);
const sourceFile = resolve(here, '../../seed-data/data/templates.json');
const outFile = resolve(here, '../src/generated/templates.ts');

function main() {
  if (!existsSync(sourceFile)) {
    process.stderr.write(`[gen:templates] error: ${sourceFile} does not exist.\n`);
    process.exit(1);
  }
  const raw = readFileSync(sourceFile, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    process.stderr.write(
      `[gen:templates] error: templates.json is not valid JSON (${String(error)}).\n`,
    );
    process.exit(1);
  }
  if (!Array.isArray(parsed)) {
    process.stderr.write('[gen:templates] error: templates.json is not an array.\n');
    process.exit(1);
  }
  // Every row is dumped verbatim; `parseTemplates` (agents/src/domain/templates.ts) validates it at
  // the boundary, so a bad template is a typed failure rather than a corrupt bundle.
  for (const row of parsed) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      process.stderr.write('[gen:templates] error: a template row is not an object.\n');
      process.exit(1);
    }
  }
  const rows = parsed;

  const version = createHash('sha256')
    .update(JSON.stringify(rows))
    .digest('hex')
    .slice(0, 16);

  const body = [
    '/**',
    ' * GENERATED FILE — do not edit. Built from `seed-data/data/templates.json` by',
    ' * `scripts/gen-templates.mjs` (run by `typecheck`, `test` and `pnpm gen:templates`).',
    ' *',
    ' * The four prepared itinerary templates (R12). A Worker cannot read the seed folder at',
    ' * runtime, so they are compiled in; the agents validate each row with `parseTemplates`',
    ' * before a run can use it.',
    ' */',
    '',
    `export const TEMPLATES_VERSION = ${JSON.stringify(version)};`,
    '',
    '/** Raw template rows, exactly as `seed-data/data/templates.json` declares them. */',
    'export const TEMPLATE_ROWS: readonly Record<string, unknown>[] =',
    `${JSON.stringify(rows, null, 2)};`,
    '',
    `/** Number of templates compiled in (${String(rows.length)}); asserted by the backend tests. */`,
    `export const TEMPLATE_COUNT = ${rows.length};`,
    '',
  ].join('\n');

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, body, 'utf8');
  process.stdout.write(`[gen:templates] ${String(rows.length)} template(s), version ${version}\n`);
}

main();
