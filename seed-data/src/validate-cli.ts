/**
 * CLI entry point for `pnpm --filter seed-data validate` (and the package's `validate`
 * script). Prints a per-table row count, then every issue with file, row index, ref and zod
 * path. Exits 1 when there is at least one error.
 */
import { formatIssue } from './issues';
import { validateSeed } from './validate';

function main(): void {
  const report = validateSeed();

  for (const [alias, count] of report.rowCounts) {
    console.log(`${alias.padEnd(18)} ${String(count).padStart(3)} rows`);
  }
  console.log(`${'TOTAL'.padEnd(18)} ${String(report.totalRows).padStart(3)} rows`);

  const errors = report.issues.filter((issue) => issue.severity === 'error');
  const warnings = report.issues.filter((issue) => issue.severity === 'warning');

  if (warnings.length > 0) {
    console.log('');
    for (const issue of warnings) console.log(formatIssue(issue));
  }

  if (errors.length > 0) {
    console.error('');
    for (const issue of errors) console.error(formatIssue(issue));
    console.error('');
    console.error(
      `seed validation FAILED: ${errors.length} error(s), ${warnings.length} warning(s)`,
    );
    process.exitCode = 1;
    return;
  }

  console.log('');
  console.log(`seed validation OK: ${report.totalRows} rows, ${warnings.length} warning(s)`);
}

main();
