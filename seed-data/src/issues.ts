/**
 * The shape of one reported seed problem, and the helpers that build them.
 *
 * Kept in its own module so the table validator, the demo-fixture validator and the templates
 * validator can all construct issues without importing each other.
 */

/** One thing wrong with the seed data. */
export interface SeedIssue {
  /** Severity: `error` fails the run, `warning` is reported but exits 0. */
  readonly severity: 'error' | 'warning';
  /** File the problem is in, relative to `seed-data/data/`. */
  readonly file: string;
  /** 0-based index inside the JSON array, `null` for file-level problems. */
  readonly rowIndex: number | null;
  /** `ref` of the offending row when it has one. */
  readonly ref: string | null;
  /** Where inside the row, e.g. `prix_usd` or `(root)`. */
  readonly path: string;
  readonly message: string;
}

/** An error on one row of a table file. */
export function error(
  file: string,
  rowIndex: number | null,
  ref: string | null,
  path: string,
  message: string,
): SeedIssue {
  return { severity: 'error', file, rowIndex, ref, path, message };
}

/** A warning that is reported but does not fail the run. */
export function warning(
  file: string,
  rowIndex: number | null,
  ref: string | null,
  path: string,
  message: string,
): SeedIssue {
  return { severity: 'warning', file, rowIndex, ref, path, message };
}

/** An error in a file that is not a table of rows (the demo scenario, a fixture section). */
export function scenarioError(
  file: string,
  path: string,
  message: string,
  ref: string | null = null,
): SeedIssue {
  return error(file, null, ref, path, message);
}

/** Formats one issue as a single line: `file[row] ref path: message`. */
export function formatIssue(issue: SeedIssue): string {
  const location = issue.rowIndex === null ? issue.file : `${issue.file}[${issue.rowIndex}]`;
  const ref = issue.ref === null ? '' : ` ${issue.ref}`;
  const label = issue.severity === 'error' ? 'ERROR' : 'WARN ';
  return `${label} ${location}${ref} ${issue.path}: ${issue.message}`;
}
