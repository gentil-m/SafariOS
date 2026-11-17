/**
 * `ReplicaReader` over the existing `ReplicaClient` (prompt.md §4, R5).
 *
 * The agent layer reads **the copy** of the Workpeg Tables, never Workpeg itself. `ReplicaClient`
 * already speaks to `ReplicaDO`; this adapter is only the translation between the agents' port and
 * that client, plus the rules the port states:
 *
 *  - **a filter is pushed down.** `ReplicaDO`'s `/list` applies equality filters in SQLite over the
 *    stored rows and supports `limit`, so a filtered read never ships the rows it is about to
 *    discard over the DO boundary (the reason the brief asks for this explicitly);
 *  - **an unfiltered read is capped.** The agent tools legitimately load the catalogue whole
 *    (`loadCatalogue` reads every accommodation, every booking, every step — availability needs
 *    them), so refusing unfiltered reads would break the product; but nothing should be able to
 *    stream an arbitrarily large table into a Worker. The cap is generous for a small operator and
 *    is reported, never silent, when it truncates;
 *  - rows cross the boundary as `unknown`: the agent layer parses them with the shared zod schema
 *    of their table, so a stale row is a typed failure there instead of `undefined` here.
 */
import type { ListRowsOptions, Logger, ReplicaReader, RowFilter } from '@safarios/agents';
import type { TableAlias } from '@safarios/shared';
import type { ReplicaClient } from '../../services/replica-client';

export interface ReplicaReaderOptions {
  /** Cap on an unfiltered read. `/list` has no server-side cap, so the adapter owns it. */
  readonly maxUnfilteredRows?: number;
  readonly logger?: Logger;
}

export const DEFAULT_MAX_UNFILTERED_ROWS = 2_000;

export class ReplicaReaderAdapter implements ReplicaReader {
  private readonly replica: ReplicaClient;
  private readonly maxUnfilteredRows: number;
  private readonly logger: Logger | undefined;
  /** Tables already reported as truncated, so a polling tool does not spam the log. */
  private readonly reported = new Set<string>();

  constructor(replica: ReplicaClient, options: ReplicaReaderOptions = {}) {
    this.replica = replica;
    this.maxUnfilteredRows = options.maxUnfilteredRows ?? DEFAULT_MAX_UNFILTERED_ROWS;
    this.logger = options.logger;
  }

  async getRow(table: TableAlias, ref: string): Promise<unknown | null> {
    return this.replica.getRow(table, ref);
  }

  /**
   * Rows of one table in `ref` order.
   *
   * A filter (and a limit) go to `ReplicaDO`/SQLite; without one the adapter caps the read and
   * logs the cap the first time a table hits it, because a truncated catalogue would otherwise look
   * like a missing row to an agent tool.
   */
  async listRows(table: TableAlias, options: ListRowsOptions = {}): Promise<readonly unknown[]> {
    const filter = options.filter === undefined ? undefined : normaliseFilter(options.filter);
    const requested = options.limit;
    const limit = requested ?? this.maxUnfilteredRows;

    if (filter === undefined && requested !== undefined && requested > this.maxUnfilteredRows) {
      // A caller cannot raise the cap by asking for more: the adapter's ceiling is the ceiling.
      return this.readCapped(table, undefined, this.maxUnfilteredRows);
    }

    const rows = await this.replica.rows(table, {
      ...(filter === undefined ? {} : { filter }),
      limit,
    });

    const truncated = requested === undefined && rows.length >= this.maxUnfilteredRows;
    if (truncated) this.reportTruncation(table, rows.length);
    return rows;
  }

  async readSettings(): Promise<readonly { readonly key: string; readonly value: string }[]> {
    const rows = await this.replica.rows('settings');
    const settings: { key: string; value: string }[] = [];
    for (const row of rows) {
      if (typeof row['key'] !== 'string' || typeof row['value'] !== 'string') continue;
      settings.push({ key: row['key'], value: row['value'] });
    }
    return settings;
  }

  private async readCapped(
    table: TableAlias,
    filter: RowFilter | undefined,
    limit: number,
  ): Promise<readonly unknown[]> {
    const rows = await this.replica.rows(table, {
      ...(filter === undefined ? {} : { filter }),
      limit,
    });
    this.reportTruncation(table, rows.length);
    return rows;
  }

  private reportTruncation(table: TableAlias, count: number): void {
    if (this.reported.has(table)) return;
    this.reported.add(table);
    this.logger?.log('warn', 'unfiltered replica read hit the adapter cap', {
      table,
      rows: count,
      cap: this.maxUnfilteredRows,
      consequence: 'a tool may be seeing a truncated table; ask for a filtered read instead',
    });
  }
}

/**
 * The port allows `string | number | boolean | null`; `ReplicaDO` compares on the stored JSON value,
 * so the filter is already in the right shape. Copied rather than aliased so a caller cannot mutate
 * the options object it handed in (the port declares it `Readonly`).
 */
function normaliseFilter(filter: RowFilter): Record<string, string | number | boolean | null> {
  return { ...filter };
}
