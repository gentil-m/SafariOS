/**
 * Service container and the repository façade over ReplicaDO.
 *
 * Routes call services; services call the replica through `ReplicaClient`. Nothing above this
 * layer knows that the replica is a Durable Object, and no route handler builds SQL.
 */
import {
  newRefForTable,
  type SyncState,
  TABLE_ALIASES,
  type TableAlias,
  tableAliasSchema,
} from '@safarios/shared';
import {
  type ListOptions,
  type MergeResult,
  REPLICA_ROUTES,
  type ReplicaRow,
  type SnapshotResult,
  type TableSyncStatusRow,
} from '../do/replica-schema';
import { callDo } from '../lib/http';

/** Typed access to the single replica instance. */
export class ReplicaClient {
  private readonly stub: DurableObjectStub;
  private seeded = false;

  constructor(namespace: DurableObjectNamespace) {
    this.stub = namespace.get(namespace.idFromName('rows'));
  }

  /** Ensures the local seed ran (no-op in `workpeg` mode). Called once per request flow. */
  async ensureSeed(): Promise<void> {
    if (this.seeded) return;
    this.seeded = true;
    await callDo<{ ok: true }>(this.stub, REPLICA_ROUTES.ensureSeed);
  }

  async snapshot(table: TableAlias, rows: readonly unknown[]): Promise<SnapshotResult> {
    return callDo<SnapshotResult>(this.stub, REPLICA_ROUTES.snapshot, { table, rows });
  }

  async merge(table: TableAlias, rows: readonly unknown[]): Promise<MergeResult> {
    return callDo<MergeResult>(this.stub, REPLICA_ROUTES.merge, { table, rows });
  }

  async ack(tables: Record<string, readonly string[]>): Promise<{ ok: true; acked: number }> {
    return callDo<{ ok: true; acked: number }>(this.stub, REPLICA_ROUTES.ack, { tables });
  }

  async delta(table: TableAlias, op: 'upsert' | 'delete', row: unknown): Promise<{ ok: true }> {
    return callDo<{ ok: true }>(this.stub, REPLICA_ROUTES.delta, { table, op, row });
  }

  /** Optimistic write of a row this backend just created (stored `pending`). */
  async append(
    table: TableAlias,
    row: Record<string, unknown>,
    options: { syncState?: SyncState } = {},
  ): Promise<Record<string, unknown>> {
    const result = await callDo<{ ok: true; row: Record<string, unknown> }>(
      this.stub,
      REPLICA_ROUTES.append,
      { table, row, syncState: options.syncState ?? 'pending' },
    );
    return result.row;
  }

  /** Reserves one pending payment per invoice in the replica's atomic request handler. */
  async reservePayment(row: Record<string, unknown>): Promise<{
    created: boolean;
    row: Record<string, unknown>;
  }> {
    return callDo<{ created: boolean; row: Record<string, unknown> }>(
      this.stub,
      REPLICA_ROUTES.reservePayment,
      { row },
    );
  }

  async remove(table: TableAlias, ref: string): Promise<void> {
    await callDo<{ ok: true }>(this.stub, REPLICA_ROUTES.remove, { table, ref });
  }

  async getRow(table: TableAlias, ref: string): Promise<Record<string, unknown> | null> {
    const result = await callDo<{ row: Record<string, unknown> | null }>(
      this.stub,
      REPLICA_ROUTES.get,
      { table, ref },
    );
    return result.row;
  }

  async listRows(table: TableAlias, options: ListOptions = {}): Promise<ReplicaRow[]> {
    const result = await callDo<{ rows: ReplicaRow[] }>(this.stub, REPLICA_ROUTES.list, {
      table,
      ...options,
    });
    return result.rows;
  }

  /** Rows of one table, as plain objects (the read-tool shape). */
  async rows(table: TableAlias, options: ListOptions = {}): Promise<Record<string, unknown>[]> {
    return (await this.listRows(table, options)).map((entry) => entry.row);
  }

  /** One row by a column other than `ref` (e.g. `settings` by `key`). */
  async findOne(
    table: TableAlias,
    filter: Record<string, string | number | boolean | null>,
  ): Promise<Record<string, unknown> | null> {
    const rows = await this.rows(table, { filter, limit: 1 });
    return rows[0] ?? null;
  }

  async counts(): Promise<Record<string, number>> {
    const result = await callDo<{ counts: Record<string, number> }>(
      this.stub,
      REPLICA_ROUTES.counts,
    );
    const counts: Record<string, number> = { ...result.counts };
    for (const alias of TABLE_ALIASES) counts[alias] = counts[alias] ?? 0;
    return counts;
  }

  async syncStatus(): Promise<{ tables: TableSyncStatusRow[]; now: string }> {
    return callDo<{ tables: TableSyncStatusRow[]; now: string }>(
      this.stub,
      REPLICA_ROUTES.syncStatus,
    );
  }

  async storeTripToken(tripRef: string, token: string): Promise<void> {
    await callDo<{ ok: true }>(this.stub, REPLICA_ROUTES.storeTripToken, { tripRef, token });
  }

  async verifyTripToken(tripRef: string, token: string): Promise<boolean> {
    const result = await callDo<{ valid: boolean }>(this.stub, REPLICA_ROUTES.verifyTripToken, {
      tripRef,
      token,
    });
    return result.valid;
  }

  /** Full reset of the replica, then reload of the local seed (used by the demo reset). */
  async reset(): Promise<void> {
    await callDo<{ ok: true }>(this.stub, REPLICA_ROUTES.reset);
    this.seeded = false;
    await this.ensureSeed();
  }

  /** A fresh ref for a table row, matching the shared prefix registry. */
  newRef(table: TableAlias): string {
    return newRefForTable(tableAliasSchema.parse(table));
  }
}
