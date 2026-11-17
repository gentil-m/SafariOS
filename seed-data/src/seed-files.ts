/**
 * Locating and loading the seed JSON files.
 *
 * `seed-data/data/` holds one file per Workpeg table (named after its alias) plus three
 * ancillary files that are not rows of a contract table:
 *  - `templates.json`    — itinerary templates (the contract has no table for them, see
 *                          `docs/seed-data-sources.md`);
 *  - `demo-scenario.json` — the demo fixtures the incident scenario tests read;
 *  - `_sources.json`     — every value a human must confirm before the demo.
 *
 * Row files may carry an `_verify: true` annotation on a row whose price or duration needs
 * confirming. The contract's row schemas are `z.strictObject`, so annotation keys (any key
 * starting with `_`) are stripped at load time and validated separately; they never reach
 * zod and never reach the generated Python.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TABLE_ALIASES, TABLES, type TableAlias } from '@safarios/shared';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Absolute path of `seed-data/`. */
export const PACKAGE_ROOT = dirname(HERE);

/** Absolute path of `seed-data/data/`. */
export const DATA_DIR = join(PACKAGE_ROOT, 'data');

/** Absolute path of `seed-data/`, one level up from the compiled output. */
export const REPO_ROOT = dirname(PACKAGE_ROOT);

/** Prefix used by every annotation key (`_verify`, and any future one). */
const ANNOTATION_PREFIX = '_';

/** A row file: one JSON array of rows for a contract table. */
export interface TableFile {
  readonly alias: TableAlias;
  readonly path: string;
}

/** Every table file under `dir`, in `TABLE_ALIASES` order so output is stable. */
export function tableFiles(dir: string = DATA_DIR): readonly TableFile[] {
  return TABLE_ALIASES.map((alias) => ({ alias, path: join(dir, `${alias}.json`) }));
}

/** Every table file in the shipped data directory. */
export const TABLE_FILES: readonly TableFile[] = tableFiles();

/** Ancillary files that are not rows of a contract table. */
export const TEMPLATES_FILE = join(DATA_DIR, 'templates.json');
export const DEMO_SCENARIO_FILE = join(DATA_DIR, 'demo-scenario.json');
export const SOURCES_FILE = join(DATA_DIR, '_sources.json');

/**
 * The three ancillary files under `dir`. Reading them through this helper is what lets the
 * validator run against a throwaway copy of the data (the fault-injection tests), instead of
 * having to mutate the real files while other tests read them.
 */
export function auxiliaryFiles(dir: string = DATA_DIR): {
  readonly templates: string;
  readonly demoScenario: string;
  readonly sources: string;
} {
  return {
    templates: join(dir, 'templates.json'),
    demoScenario: join(dir, 'demo-scenario.json'),
    sources: join(dir, '_sources.json'),
  };
}

/** Where a validation run reads from. Defaults to the shipped data directory. */
export interface SeedSource {
  readonly dir: string;
}

/** The shipped seed source. */
export const SHIPPED_SOURCE: SeedSource = { dir: DATA_DIR };

/** Reads and parses one JSON file, with a readable error when it is missing or malformed. */
export function readJson(path: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(
      `Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** True when the file parses as a JSON array of objects (i.e. row-shaped). */
export function readRowFile(path: string): readonly Record<string, unknown>[] {
  const value = readJson(path);
  if (!Array.isArray(value)) {
    throw new Error(`${path} must contain a JSON array of rows`);
  }
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${path}: row ${index} is not a JSON object`);
    }
    return entry as Record<string, unknown>;
  });
}

/** Annotation keys present on a row (`_verify`…), removed from the row handed to zod. */
export function splitAnnotations(row: Record<string, unknown>): {
  readonly row: Record<string, unknown>;
  readonly annotations: Readonly<Record<string, unknown>>;
} {
  const clean: Record<string, unknown> = {};
  const annotations: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (key.startsWith(ANNOTATION_PREFIX)) annotations[key] = value;
    else clean[key] = value;
  }
  return { row: clean, annotations };
}

/** True when the row is annotated `_verify: true`. */
export function needsVerification(annotations: Readonly<Record<string, unknown>>): boolean {
  return annotations['_verify'] === true;
}

/** Business column names of a table, in Workpeg column order (annotation-free). */
export function workpegColumnNames(alias: TableAlias): readonly string[] {
  return TABLES[alias].columns.filter((meta) => meta.replicaOnly !== true).map((meta) => meta.name);
}
