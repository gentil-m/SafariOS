/**
 * Subscribes to the backend-reachability store (`lib/connection.ts`).
 * Split from the store so the store stays React-free and unit-testable.
 */
import { useEffect, useState } from 'react';
import { isReachable, subscribeConnection } from '../lib/connection';

/** `true` when the backend answered the last request; `false` when it was unreachable. */
export function useConnection(): boolean {
  const [reachable, setReachable] = useState(() => isReachable());
  useEffect(() => subscribeConnection(setReachable), []);
  return reachable;
}
