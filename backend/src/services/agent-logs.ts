/**
 * Agent log read model (prompt.md §10.2, §11).
 *
 * The live view is served from the **replica**, never from Workpeg: `agent_logs` there is a
 * write-only, lossy audit trail. The replica is the primary source, so this service only reads
 * and sorts.
 *
 * The `run_id → trip_ref` link lives in the replica's `run_trips` side table, because
 * `agent_logs` has no `trip_ref` column in the contract (§7).
 */
import type { AgentLogEntry, AgentLogsResponse } from '@safarios/shared';
import { REPLICA_ROUTES } from '../do/replica-schema';
import { callDo } from '../lib/http';
import { parseRows } from '../lib/rows';
import type { ReplicaClient } from './replica-client';

export class AgentLogService {
  private readonly replica: ReplicaClient;
  private readonly stub: DurableObjectStub;

  constructor(deps: { replica: ReplicaClient; namespace: DurableObjectNamespace }) {
    this.replica = deps.replica;
    this.stub = deps.namespace.get(deps.namespace.idFromName('rows'));
  }

  /** Newest-first page of log entries, optionally filtered by time, trip or run. */
  async list(query: {
    since?: string | undefined;
    tripRef?: string | undefined;
    runId?: string | undefined;
    limit: number;
  }): Promise<AgentLogsResponse> {
    const rows = await this.replica.rows('agent_logs');

    const entries: AgentLogEntry[] = [];
    for (const log of parseRows('agent_logs', rows)) {
      if (query.since !== undefined && log.ts <= query.since) continue;
      if (query.runId !== undefined && log.run_id !== query.runId) continue;
      entries.push({
        logRef: log.ref,
        runId: log.run_id,
        agent: log.agent,
        tool: log.tool,
        status: log.status,
        durationMs: log.duration_ms,
        ...(log.input_json === null ? {} : { input: safeParse(log.input_json) }),
        ...(log.output_json === null ? {} : { output: safeParse(log.output_json) }),
        tripRef: null,
        ts: log.ts,
      });
    }

    const runIds = [...new Set(entries.map((entry) => entry.runId))];
    const trips = await this.resolveTrips(runIds);

    const filtered = entries
      .map((entry) => ({ ...entry, tripRef: trips[entry.runId] ?? null }))
      .filter((entry) => query.tripRef === undefined || entry.tripRef === query.tripRef)
      .sort((a, b) => (a.ts === b.ts ? a.logRef.localeCompare(b.logRef) : b.ts.localeCompare(a.ts)))
      .slice(0, query.limit);

    return {
      logs: filtered,
      nextSince: filtered[0]?.ts ?? null,
    };
  }

  /** `run_id → trip_ref`, batched in the replica. */
  private async resolveTrips(runIds: readonly string[]): Promise<Record<string, string>> {
    if (runIds.length === 0) return {};
    try {
      const result = await callDo<{ trips: Record<string, string> }>(
        this.stub,
        REPLICA_ROUTES.resolveRunTrips,
        { runIds },
      );
      return result.trips;
    } catch {
      return {};
    }
  }
}

function safeParse(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return json;
  }
}
