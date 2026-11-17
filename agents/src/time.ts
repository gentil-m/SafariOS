/**
 * Pure time helpers. No `Date.now()`, no timezone database: every function takes the value it
 * needs, so a test can pin "now" and the Worker clock stays the only real source of time.
 *
 * Africa/Kigali is CAT: UTC+2, no daylight saving (prompt.md §18).
 */

const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
/** Africa/Kigali offset from UTC, in milliseconds. Fixed: Rwanda has no DST. */
export const KIGALI_OFFSET_MS = 2 * 3_600_000;

/** Parses an ISO datetime, throwing instead of returning NaN silently. */
export function epochMs(iso: string): number {
  const value = Date.parse(iso);
  if (Number.isNaN(value)) throw new RangeError(`Invalid ISO datetime: ${iso}`);
  return value;
}

/** Epoch milliseconds → ISO 8601 UTC string with milliseconds (`2026-12-05T11:20:00.000Z`). */
export function isoFromMs(ms: number): string {
  return new Date(ms).toISOString();
}

/** Adds whole minutes to an ISO datetime. */
export function addMinutes(iso: string, minutes: number): string {
  return isoFromMs(epochMs(iso) + minutes * MS_PER_MINUTE);
}

/** Whole minutes between two ISO datetimes (`b - a`). */
export function minutesBetween(fromIso: string, toIso: string): number {
  return Math.round((epochMs(toIso) - epochMs(fromIso)) / MS_PER_MINUTE);
}

/**
 * `YYYY-MM-DD` + `HH:MM` **Kigali local** → ISO 8601 UTC.
 * `('2026-12-05', '08:00')` → `2026-12-05T06:00:00.000Z`.
 */
export function kigaliLocalToIso(date: string, timeOfDay: string): string {
  const [hoursRaw, minutesRaw] = timeOfDay.split(':');
  const hours = Number(hoursRaw);
  const minutes = Number(minutesRaw);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new RangeError(`Invalid ISO date: ${date}`);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) {
    throw new RangeError(`Invalid HH:MM time: ${timeOfDay}`);
  }
  const midnightUtc = Date.parse(`${date}T00:00:00.000Z`);
  return isoFromMs(midnightUtc + hours * 3_600_000 + minutes * MS_PER_MINUTE - KIGALI_OFFSET_MS);
}

/** `YYYY-MM-DD` of an ISO datetime in Kigali local time. */
export function kigaliDate(iso: string): string {
  return new Date(epochMs(iso) + KIGALI_OFFSET_MS).toISOString().slice(0, 10);
}

/** `HH:MM` of an ISO datetime in Kigali local time. */
export function kigaliTime(iso: string): string {
  return new Date(epochMs(iso) + KIGALI_OFFSET_MS).toISOString().slice(11, 16);
}

/** Shift of a whole number of days on an ISO date. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
}

/** Inclusive day count between two ISO dates. */
export function inclusiveDays(startDate: string, endDate: string): number {
  return (
    Math.round(
      (Date.parse(`${endDate}T00:00:00.000Z`) - Date.parse(`${startDate}T00:00:00.000Z`)) /
        MS_PER_DAY,
    ) + 1
  );
}

/** Epoch day number of an ISO date (used to compare calendar days). */
export function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00.000Z`) / MS_PER_DAY);
}

/** `true` when the two ISO datetimes overlap (touching endpoints do not overlap). */
export function overlaps(
  fromIso: string,
  toIso: string,
  otherFromIso: string,
  otherToIso: string,
): boolean {
  return epochMs(fromIso) < epochMs(otherToIso) && epochMs(otherFromIso) < epochMs(toIso);
}

/** `true` when `timeOfDay` is strictly before `threshold` (both `HH:MM`). */
export function isBeforeTime(timeOfDay: string, threshold: string): boolean {
  return timeOfDay < threshold;
}

/**
 * A `Clock` value built from a fixed instant, for tests and for the fallbacks' "today".
 * The production clock is the backend's implementation of the `Clock` port.
 */
export function fixedClock(isoNow: string): {
  nowMs: () => number;
  nowIso: () => string;
  todayKigali: () => string;
} {
  const ms = epochMs(isoNow);
  return {
    nowMs: () => ms,
    nowIso: () => isoFromMs(ms),
    todayKigali: () => kigaliDate(isoFromMs(ms)),
  };
}
