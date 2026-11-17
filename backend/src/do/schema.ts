/**
 * SQLite schema application.
 *
 * `SqlStorage.exec` runs one statement at a time, so a schema string must be split. Splitting on
 * `;` alone is wrong: a `--` comment may contain a semicolon (our own documentation does), which
 * would leave a comment-only fragment and make SQLite throw "SQL code did not contain a
 * statement". This splitter strips line comments first, then splits on the remaining semicolons.
 */

/** Removes `--` line comments, then returns the non-empty statements of a schema script. */
export function splitSqlStatements(script: string): string[] {
  const withoutComments = script
    .split('\n')
    .map((line) => {
      const marker = line.indexOf('--');
      return marker === -1 ? line : line.slice(0, marker);
    })
    .join('\n');

  return withoutComments
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement !== '');
}

/** Applies a schema script to a Durable Object's SQLite database. Idempotent by design. */
export function applySchema(sql: SqlStorage, script: string): void {
  for (const statement of splitSqlStatements(script)) {
    sql.exec(statement);
  }
}
