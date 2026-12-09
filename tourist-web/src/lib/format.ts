/**
 * Presentation helpers. Nothing here does arithmetic on money: every amount is rendered by
 * `formatUsd` from `@safarios/shared` (money rule, prompt.md §7) — a raw `4000` means $40.00.
 *
 * Dates are ISO 8601 UTC on the wire and are shown in Africa/Kigali (CAT, UTC+2), which is where
 * the tourist actually is during the trip (§18).
 */
import { type Cents, formatUsd, kigaliTimeOfDay } from '@safarios/shared';

/** `$4,000.00` — the only way to render money in this app. */
export function money(cents: Cents): string {
  return formatUsd(cents);
}

const dayFormatter = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  timeZone: 'Africa/Kigali',
});

const longDayFormatter = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  timeZone: 'Africa/Kigali',
});

/** `Sat 5 Dec` from `2026-12-05`. */
export function shortDay(isoDate: string): string {
  return dayFormatter.format(new Date(`${isoDate}T12:00:00Z`));
}

/** `Saturday 5 December` from `2026-12-05`. */
export function longDay(isoDate: string): string {
  return longDayFormatter.format(new Date(`${isoDate}T12:00:00Z`));
}

/** `13:20` Kigali time from an ISO datetime. */
export function timeOfDay(isoDateTime: string): string {
  return kigaliTimeOfDay(isoDateTime);
}

/** `13:20–15:30` when both ends are known, `13:20` otherwise. */
export function timeRange(startAt: string | null, endAt: string | null): string {
  if (startAt === null) return '';
  const start = timeOfDay(startAt);
  return endAt === null ? start : `${start}–${timeOfDay(endAt)}`;
}

/** `5–10 Dec 2026`, or a single day. */
export function dateRange(startDate: string | null, endDate: string | null): string {
  if (startDate === null && endDate === null) return 'Dates to confirm';
  if (startDate === null) return `Until ${shortDay(endDate ?? '')}`;
  if (endDate === null || endDate === startDate) return shortDay(startDate);
  return `${shortDay(startDate)} → ${shortDay(endDate)}`;
}

const RAW_LOCATION_REF = /^loc_[0-9A-Za-z]{8,}$/;

/**
 * Step or booking label safe for tourists: never surface raw `loc_*` ids or seed "(demo)" markers.
 */
export function touristFacingLabel(label: string): string {
  const stripped = label.replace(/\s*\(demo\)\s*$/i, '').trim();
  if (stripped === '') return label;
  if (RAW_LOCATION_REF.test(stripped)) return 'Place to confirm';
  const arrow = stripped.includes(' → ') ? stripped.split(' → ') : null;
  if (arrow !== null && arrow.length === 2) {
    const from = arrow[0]?.trim() ?? '';
    const to = arrow[1]?.trim() ?? '';
    const fromLabel = RAW_LOCATION_REF.test(from) ? 'Place to confirm' : from;
    const toLabel = RAW_LOCATION_REF.test(to) ? 'Place to confirm' : to;
    if (RAW_LOCATION_REF.test(from) || RAW_LOCATION_REF.test(to)) {
      return `${fromLabel} → ${toLabel}`;
    }
  }
  return stripped;
}

/** Human label for the trip status pill. */
export const TRIP_STATUS_LABELS: Record<string, string> = {
  draft: 'Planning',
  quoted: 'Quote ready',
  accepted: 'Quote accepted',
  confirmed: 'Confirmed',
  in_progress: 'Trip in progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};
