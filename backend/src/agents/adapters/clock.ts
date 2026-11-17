/**
 * `Clock` on the Worker clock, in Africa/Kigali (prompt.md §18).
 *
 * The demo runs in CAT (UTC+2, no DST). "Today" must be the Kigali calendar day: if this were the
 * UTC day, a run at 23:30 UTC on 16 November would tell the tourist that "today" is the 16th while
 * their phone already shows the 17th — and the "today's programme" page would show the wrong day.
 *
 * The offset is a constant rather than an `Intl.DateTimeFormat` call on purpose: Rwanda has no
 * DST, `Intl` with a time zone is a per-call cost inside a Worker, and the whole codebase
 * (`agents/src/time.ts`, `shared/src/itinerary.ts`) uses the same fixed offset.
 */

import type { Clock } from '@safarios/agents';
import { kigaliDateOf } from '../../lib/time';

export class KigaliClock implements Clock {
  nowMs(): number {
    return Date.now();
  }

  nowIso(): string {
    return new Date(this.nowMs()).toISOString();
  }

  todayKigali(): string {
    return kigaliDateOf(new Date(this.nowMs()));
  }
}

/** A clock pinned to one instant, for tests and for the smoke script. */
export function fixedKigaliClock(isoNow: string): Clock {
  const ms = Date.parse(isoNow);
  if (!Number.isFinite(ms)) throw new RangeError(`fixedKigaliClock: invalid instant "${isoNow}".`);
  return {
    nowMs: () => ms,
    nowIso: () => new Date(ms).toISOString(),
    todayKigali: () => kigaliDateOf(new Date(ms)),
  };
}
