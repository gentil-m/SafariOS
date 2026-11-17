/**
 * Backend reachability, as a tiny external store.
 *
 * The brief (§D) asks for a clear banner when the backend is unreachable **while the previous data
 * stays on screen**. TanStack Query already keeps the last successful data when a refetch fails;
 * this store only answers "is the backend answering right now?" so the shell can say so once,
 * above every page, instead of each page inventing its own wording.
 *
 * The API client is the only writer (`markReachable` / `markUnreachable`); nothing here fetches.
 */
type Listener = (reachable: boolean) => void;

let reachable = true;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener(reachable);
}

/** Called after any successful response. */
export function markReachable(): void {
  if (reachable) return;
  reachable = true;
  emit();
}

/** Called when no response arrived at all (the only case the banner is about). */
export function markUnreachable(): void {
  if (!reachable) return;
  reachable = false;
  emit();
}

export function isReachable(): boolean {
  return reachable;
}

/** Subscribes to changes; returns the unsubscribe function. */
export function subscribeConnection(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test helper: forget any offline state left by a previous test. */
export function resetConnectionState(): void {
  reachable = true;
  listeners.clear();
}
