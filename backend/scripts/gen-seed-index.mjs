/**
 * Builds `src/generated/seed-tables.ts` from `seed-data/data/*.json`.
 *
 * Why a generated TS module instead of importing the JSON directly: Workers bundle JSON
 * imports fine, but the seed files are owned by the lead and may legitimately be empty while the
 * demo data is being written. Generating a typed module keeps `pnpm typecheck` honest and lets the
 * replica detect a seed change through `SEED_VERSION`.
 *
 * Run by `pnpm --filter @safarios/backend typecheck` and `... test`, and on demand with
 * `pnpm --filter @safarios/backend gen:seed`. Never edit the output by hand.
 */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const here = dirname(new URL(import.meta.url).pathname);
const seedDir = resolve(here, '../../seed-data/data');
const outFile = resolve(here, '../src/generated/seed-tables.ts');

/** Table files may be named after their alias, or use the alias as a prefix. */
function aliasForFileName(fileName) {
  return fileName.replace(/\.json$/, '').replace(/^data-/, '');
}

/**
 * The 22 contract tables, exactly as `@safarios/shared` defines them.
 *
 * An allowlist rather than "every JSON file in the directory": the seed folder also holds
 * side-cars that are NOT tables (`_sources.json`, `templates.json`, `demo-scenario.json`),
 * and silently loading them as tables would ship junk rows to the replica. Adding a table
 * to the contract therefore means touching this list — which is the point.
 */
const TABLE_ALIASES = [
  'locations',
  'trajets',
  'parks',
  'permit_types',
  'permit_inventory',
  'activities',
  'accommodations',
  'vehicles',
  'drivers',
  'guides',
  'customers',
  'trips',
  'trip_steps',
  'quotes',
  'bookings',
  'invoices',
  'payments',
  'channel_messages',
  'incidents',
  'agent_orders',
  'agent_logs',
  'settings',
];

/** Seed files that deliberately are not tables. Anything else unknown is an error. */
const SIDE_CARS = ['_sources.json', 'templates.json', 'demo-scenario.json'];

/**
 * Seed rows carry documentation annotations that are NOT columns: `_verify: true` marks a value
 * that still has to be confirmed against an official source (`docs/seed-data-sources.md`).
 *
 * They must be stripped before the row reaches the replica: the shared zod schemas are strict,
 * so an unknown key makes `safeParse` fail and the row is dropped silently. `seed-data`'s own
 * validator and the Peg generator (`gen-peg.ts`) both strip them; this generator has to do the
 * same or `DATA_MODE=local-seed` loads an incomplete dataset.
 */
function stripAnnotations(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return row;
  /** @type {Record<string, unknown>} */
  const clean = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith('_')) continue;
    clean[key] = value;
  }
  return clean;
}


function main() {
  /** @type {{ alias: string, rows: unknown[] }[]} */
  const tables = [];
  const unknown = [];
  if (existsSync(seedDir)) {
    for (const fileName of readdirSync(seedDir).sort()) {
      if (!fileName.endsWith('.json')) continue;
      if (SIDE_CARS.includes(fileName)) continue;
      const alias = aliasForFileName(fileName);
      if (!TABLE_ALIASES.includes(alias)) {
        unknown.push(fileName);
        continue;
      }
      const content = readFileSync(join(seedDir, fileName), 'utf8');
      const parsed = JSON.parse(content);
      const rows = Array.isArray(parsed) ? parsed : (parsed?.rows ?? []);
      if (!Array.isArray(rows) || rows.length === 0) continue;
      tables.push({ alias, rows: rows.map(stripAnnotations) });
    }
  }

  if (unknown.length > 0) {
    process.stderr.write(
      `[gen:seed] error: these seed files are not contract tables: ${unknown.join(', ')}. ` +
        'Add the alias to TABLE_ALIASES or list the file in SIDE_CARS.\n',
    );
    process.exit(1);
  }

  const hash = createHash('sha256');
  for (const table of tables) hash.update(table.alias).update(JSON.stringify(table.rows));
  const version = hash.digest('hex').slice(0, 16);
  const totalRows = tables.reduce((sum, table) => sum + table.rows.length, 0);

  const body = [
    '/**',
    ' * GENERATED FILE — do not edit. Built from `seed-data/data/*.json` by',
    ' * `scripts/gen-seed-index.mjs` (run by `pnpm gen:seed`, `typecheck` and `test`).',
    ' *',
    ' * Rows are raw JSON: the replica validates each one against the table schema from',
    ' * `@safarios/shared` before storing it, so a bad seed row is rejected rather than trusted.',
    ' */',
    '',
    `export const SEED_VERSION = ${JSON.stringify(version)};`,
    '',
    '/** Table alias → raw seed rows, in file order. */',
    'export const SEED_TABLES: Record<string, readonly unknown[]> = {',
    ...tables.map((table) => `  ${JSON.stringify(table.alias)}: ${JSON.stringify(table.rows)},`),
    '};',
    '',
    `/** Number of rows the generator found (${totalRows}); used by the health endpoint in dev. */`,
    `export const SEED_ROW_COUNT = ${totalRows};`,
    '',
  ].join('\n');

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, body, 'utf8');
  process.stdout.write(
    `[gen:seed] ${tables.length} table(s), ${String(totalRows)} row(s), version ${version}\n`,
  );
}

main();
