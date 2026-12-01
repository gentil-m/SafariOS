import { describe, expect, it } from 'vitest';

/** Mirrors `contiguousHotelStay` in booker/tools.ts (exported here for a cheap unit test). */
function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00.000Z`) + days * 86_400_000)
    .toISOString()
    .slice(0, 10);
}

function contiguousHotelStay(
  nights: readonly { readonly date: string; readonly accommodation_ref: string }[],
  accommodationRef: string,
  requestedFrom: string,
): { readonly dateFrom: string; readonly dateToExclusive: string } {
  const dates = nights
    .filter((night) => night.accommodation_ref === accommodationRef)
    .map((night) => night.date)
    .sort();
  let anchor = dates.includes(requestedFrom) ? requestedFrom : (dates[0] ?? requestedFrom);
  let end = anchor;
  const startIndex = dates.indexOf(anchor);
  for (let index = Math.max(0, startIndex); index < dates.length; index += 1) {
    const date = dates[index];
    if (date === undefined) break;
    if (index > startIndex && date !== addDays(dates[index - 1]!, 1)) break;
    end = date;
  }
  return { dateFrom: anchor, dateToExclusive: addDays(end, 1) };
}

describe('contiguous hotel stay dates', () => {
  it('covers two consecutive nights at Volcano View as one stay (checkout exclusive)', () => {
    const nights = [
      { date: '2026-12-06', accommodation_ref: 'acc_volcano' },
      { date: '2026-12-07', accommodation_ref: 'acc_volcano' },
    ];
    const stay = contiguousHotelStay(nights, 'acc_volcano', '2026-12-06');
    expect(stay.dateFrom).toBe('2026-12-06');
    expect(stay.dateToExclusive).toBe('2026-12-08');
    expect(addDays(stay.dateFrom, stay.dateToExclusive > stay.dateFrom ? 2 : 1)).toBe('2026-12-08');
  });
});