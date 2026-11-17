/**
 * "What the agents are doing" panel (§B.2, §10.2).
 *
 * Deliberately small: a few lines, the agent name and the tool, live. It is the tourist-facing
 * window on the same agent log the operator sees, so it must stay readable from a metre away.
 * It never shows inputs/outputs — those can contain partner costs and operator names.
 */

import type { LiveLogLine } from '../hooks/use-trip-realtime';
import { timeOfDay } from '../lib/format';
import { useRealtime } from '../lib/realtime-context';

const STATUS_MARK: Record<LiveLogLine['status'], string> = {
  ok: '✓',
  error: '!',
  timeout: '…',
};

function statusClass(status: LiveLogLine['status']): string {
  if (status === 'error') return 'text-danger';
  if (status === 'timeout') return 'text-accent';
  return 'text-brand';
}

/** "agent_log" names arrive as `planner`, `finance`…; show them as words. */
function agentLabel(agent: string): string {
  return agent
    .split(/[-_]/)
    .filter((part) => part !== '')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function AgentActivityPanel({ compact = false }: { compact?: boolean }) {
  const { status, logLines } = useRealtime();
  const visible = compact ? logLines.slice(0, 3) : logLines.slice(0, 8);

  return (
    <aside
      aria-labelledby="agent-activity-title"
      className="rounded-card border border-line bg-surface"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
        <h2
          id="agent-activity-title"
          className="text-xs font-bold uppercase tracking-wide text-ink-soft"
        >
          Agents at work
        </h2>
        <span className="text-[11px] font-medium text-ink-soft">
          {status === 'connected'
            ? 'live'
            : status === 'polling'
              ? 'live · 2s refresh'
              : status === 'connecting'
                ? 'connecting…'
                : 'idle'}
        </span>
      </div>
      <ol className="divide-y divide-line" aria-live="polite" aria-relevant="additions">
        {visible.length === 0 ? (
          <li className="px-3 py-3 text-xs text-ink-soft">
            Nothing yet. The planner and finance agents appear here as they work.
          </li>
        ) : (
          visible.map((line) => (
            <li key={line.id} className="flex items-baseline gap-2 px-3 py-2 text-xs">
              <span aria-hidden="true" className={`font-bold ${statusClass(line.status)}`}>
                {STATUS_MARK[line.status]}
              </span>
              <span className="font-semibold text-ink">{agentLabel(line.agent)}</span>
              <span className="min-w-0 flex-1 truncate text-ink-soft" title={line.tool}>
                {line.tool.replace(/_/g, ' ')}
              </span>
              <span className="tabular-nums text-ink-soft">{timeOfDay(line.ts)}</span>
            </li>
          ))
        )}
      </ol>
    </aside>
  );
}
