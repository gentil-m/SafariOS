/**
 * Time helpers.
 *
 * Every timestamp the backend writes is an ISO 8601 UTC datetime string (`isoDateTimeSchema`
 * in `@safarios/shared`). "Today" for the tourist programme is the Africa/Kigali calendar day
 * (CAT, UTC+2, no DST — see `shared/src/itinerary.ts`).
 */

/** Current instant as an ISO 8601 UTC string, the only format we store. */
export function nowIso(): string {
  return new Date().toISOString();
}

/** Offset of Africa/Kigali from UTC, in milliseconds (CAT has no DST). */
const KIGALI_OFFSET_MS = 2 * 60 * 60 * 1000;

/** `YYYY-MM-DD` of an instant in Africa/Kigali. */
export function kigaliDateOf(instant: Date = new Date()): string {
  return new Date(instant.getTime() + KIGALI_OFFSET_MS).toISOString().slice(0, 10);
}

/** Epoch milliseconds of an ISO datetime. */
export function epochMs(iso: string): number {
  return Date.parse(iso);
}

/** True when the value parses as a date. */
export function isValidIso(iso: string): boolean {
  return Number.isFinite(Date.parse(iso));
}

/** Adds whole milliseconds to an ISO datetime. */
export function addMilliseconds(iso: string, milliseconds: number): string {
  return new Date(Date.parse(iso) + milliseconds).toISOString();
}

/** Adds whole days to an ISO date (`YYYY-MM-DD`). */
export function addDaysToDate(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

/** Whole days between two `YYYY-MM-DD` dates (positive when `to` is later). */
export function daysBetween(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  return Math.round((end - start) / 86_400_000);
}
