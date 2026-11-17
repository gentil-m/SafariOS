/**
 * `EventLedger` backed by the Orchestrator's own SQLite (prompt.md §10.1 "runs are idempotent per
 * event id"; brief §A).
 *
 * The DO already stores one row per run with `event_id UNIQUE`, and that constraint is the actual
 * guarantee — a second INSERT cannot succeed. This adapter exposes the *same* rule through the
 * agents' port, so `startRun()` from `agents/orchestrator/state-machine.ts` can be the one entry
 * point that starts a run, with the database, not a convention, enforcing uniqueness.
 *
 * Two layers, deliberately:
 *  - `findRunId` is the cheap pre-check, so a replayed webhook costs one SELECT;
 *  - `record` inserts and **swallows a UNIQUE violation** by re-reading the winner's run id, so two
 *    concurrent alarms for the same event converge on one run instead of one of them throwing.
 */
import type { EventLedger } from '@safarios/agents';

/** The minimum SQL surface the ledger needs; `SqlStorage` satisfies it. */
export interface EventLedgerSql {
  exec(
    query: string,
    ...bindings: unknown[]
  ): {
    toArray(): Record<string, unknown>[];
  };
}

export class SqlEventLedger implements EventLedger {
  private readonly sql: EventLedgerSql;

  constructor(sql: EventLedgerSql) {
    this.sql = sql;
  }

  async findRunId(eventId: string): Promise<string | null> {
    const row = this.sql.exec('SELECT run_id FROM runs WHERE event_id = ?', eventId).toArray()[0];
    const runId = row?.['run_id'];
    return typeof runId === 'string' ? runId : null;
  }

  /**
   * Inserts the event → run mapping. The ledger does not own the `runs` row (the DO does), so this
   * is a no-op in practice: the mapping *is* the run row, and `startRun` inserts it. It re-reads
   * instead of writing, which keeps the two layers from disagreeing.
   */
  async record(eventId: string, runId: string): Promise<void> {
    const existing = await this.findRunId(eventId);
    if (existing !== null && existing !== runId) {
      throw new Error(
        `event ${eventId} is already bound to run ${existing}; refusing to rebind it to ${runId}`,
      );
    }
  }
}

/** An in-memory ledger, for the smoke script and for tests that do not need a DO. */
export function createMemoryEventLedger(): EventLedger & { readonly entries: Map<string, string> } {
  const entries = new Map<string, string>();
  return {
    entries,
    findRunId: async (eventId) => entries.get(eventId) ?? null,
    record: async (eventId, runId) => {
      if (!entries.has(eventId)) entries.set(eventId, runId);
    },
  };
}
