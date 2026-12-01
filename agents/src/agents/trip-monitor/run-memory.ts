/** Per-run scratch for Trip monitor tools (last find_free_* result for reassign_*). */

const lastFreeByRun = new Map<
  string,
  { readonly driver?: string; readonly vehicle?: string; readonly guide?: string }
>();

export function rememberFreeResource(
  runId: string,
  kind: 'driver' | 'vehicle' | 'guide',
  resourceRef: string,
): void {
  const previous = lastFreeByRun.get(runId) ?? {};
  lastFreeByRun.set(runId, { ...previous, [kind]: resourceRef });
}

export function lastFreeResource(
  runId: string,
  kind: 'vehicle' | 'driver' | 'guide',
): string | null {
  const row = lastFreeByRun.get(runId);
  if (row === undefined) return null;
  if (kind === 'vehicle') return row.vehicle ?? null;
  if (kind === 'driver') return row.driver ?? null;
  return row.guide ?? null;
}

export function clearRunMemory(runId: string): void {
  lastFreeByRun.delete(runId);
}
