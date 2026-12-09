/**
 * Small pure modules: money/date formatting, the trip-session store, the chat transcript store,
 * and the reachability store.
 *
 * These are the places where a silent mistake is expensive — a mis-formatted cent or a token that
 * does not survive a reload — so they get direct tests rather than only being exercised by a page.
 */

import { asCents } from '@safarios/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadChatLog, newChatMessageId, saveChatLog } from '../lib/chat-log';
import {
  isReachable,
  markReachable,
  markUnreachable,
  resetConnectionState,
  subscribeConnection,
} from '../lib/connection';
import {
  dateRange,
  longDay,
  money,
  shortDay,
  timeOfDay,
  timeRange,
  touristFacingLabel,
} from '../lib/format';
import { clearTripSession, loadTripSession, saveTripSession } from '../lib/session';
import { SEED_CATALOGUE_TRIP_REF, TRIP_REF, TRIP_TOKEN } from '../test/fixtures';

afterEach(() => {
  resetConnectionState();
  vi.restoreAllMocks();
});

describe('touristFacingLabel', () => {
  it('hides raw location refs and demo markers', () => {
    expect(touristFacingLabel('Akagera Plains Lodge (demo)')).toBe('Akagera Plains Lodge');
    expect(touristFacingLabel('loc_01M3TC5HZ80000000000000001')).toBe('Place to confirm');
    expect(
      touristFacingLabel('loc_01M3TC5HZ80000000000000001 → loc_01M3TC5RT00000000000000008'),
    ).toBe('Place to confirm → Place to confirm');
  });
});

describe('money', () => {
  it('renders integer cents as dollars with two decimals', () => {
    expect(money(asCents(400_000))).toBe('$4,000.00');
    expect(money(asCents(4_000))).toBe('$40.00');
    expect(money(asCents(0))).toBe('$0.00');
    expect(money(asCents(1))).toBe('$0.01');
    expect(money(asCents(588_938))).toBe('$5,889.38');
  });
});

describe('dates', () => {
  it('formats days in Kigali time', () => {
    expect(shortDay('2026-12-05')).toBe('Sat 5 Dec');
    expect(longDay('2026-12-05')).toBe('Saturday 5 December');
  });

  it('reads a UTC datetime on the Kigali clock (UTC+2)', () => {
    // 05:00 UTC is 07:00 in Kigali: the gorilla trek starts at 07:00 local, which is what the
    // tourist must see.
    expect(timeOfDay('2026-12-06T05:00:00.000Z')).toBe('07:00');
    expect(timeRange('2026-12-06T05:00:00.000Z', '2026-12-06T10:00:00.000Z')).toBe('07:00–12:00');
    expect(timeRange('2026-12-06T05:00:00.000Z', null)).toBe('07:00');
    expect(timeRange(null, null)).toBe('');
  });

  it('describes a date range, and says so when dates are unknown', () => {
    expect(dateRange('2026-12-05', '2026-12-10')).toBe('Sat 5 Dec → Thu 10 Dec');
    expect(dateRange('2026-12-05', '2026-12-05')).toBe('Sat 5 Dec');
    expect(dateRange(null, null)).toBe('Dates to confirm');
  });
});

describe('trip session', () => {
  it('drops seed catalogue trip refs from storage', () => {
    saveTripSession({ tripRef: SEED_CATALOGUE_TRIP_REF, tripToken: TRIP_TOKEN });
    expect(loadTripSession()).toBeNull();
    expect(localStorage.getItem('safarios.trip')).toBeNull();
  });

  it('round-trips a client-owned session through localStorage', () => {
    saveTripSession({ tripRef: TRIP_REF, tripToken: TRIP_TOKEN, clientOwned: true });
    expect(loadTripSession()).toEqual({
      tripRef: TRIP_REF,
      tripToken: TRIP_TOKEN,
      clientOwned: true,
    });
    clearTripSession();
    expect(loadTripSession()).toBeNull();
  });

  it('clears legacy sessions that lack clientOwned on read', () => {
    localStorage.setItem(
      'safarios.trip',
      JSON.stringify({ tripRef: TRIP_REF, tripToken: TRIP_TOKEN }),
    );
    expect(loadTripSession()).toBeNull();
    expect(localStorage.getItem('safarios.trip')).toBeNull();
  });

  it('ignores a malformed or short token instead of poisoning every request', () => {
    localStorage.setItem(
      'safarios.trip',
      JSON.stringify({ tripRef: TRIP_REF, tripToken: 'short' }),
    );
    expect(loadTripSession()).toBeNull();

    localStorage.setItem('safarios.trip', 'not json');
    expect(loadTripSession()).toBeNull();
  });

  it('survives storage being unavailable', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    expect(() => saveTripSession({ tripRef: TRIP_REF, tripToken: TRIP_TOKEN })).not.toThrow();
    setItem.mockRestore();
  });
});

describe('chat log', () => {
  it('keeps the transcript per trip and rejects a mismatched entry', () => {
    saveChatLog(TRIP_REF, [
      { id: 'm1', role: 'tourist', text: 'hello', at: '2026-11-17T08:00:00.000Z' },
    ]);
    expect(loadChatLog(TRIP_REF)).toHaveLength(1);
    expect(loadChatLog('trp_01M3TC5HZ80000000000000099')).toEqual([]);

    localStorage.setItem(
      `safarios.chat.${TRIP_REF}`,
      JSON.stringify({ tripRef: 'trp_01M3TC5HZ80000000000000099', messages: [] }),
    );
    expect(loadChatLog(TRIP_REF)).toEqual([]);
  });

  it('caps the transcript instead of growing without bound', () => {
    const many = Array.from({ length: 150 }, (_, index) => ({
      id: `m${String(index)}`,
      role: 'tourist' as const,
      text: `message ${String(index)}`,
      at: '2026-11-17T08:00:00.000Z',
    }));
    saveChatLog(TRIP_REF, many);
    const loaded = loadChatLog(TRIP_REF);
    expect(loaded).toHaveLength(100);
    expect(loaded.at(-1)?.text).toBe('message 149');
  });

  it('generates unique ids', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newChatMessageId()));
    expect(ids.size).toBe(50);
  });
});

describe('connection store', () => {
  it('notifies subscribers only on change', () => {
    const seen: boolean[] = [];
    const unsubscribe = subscribeConnection((value) => seen.push(value));

    expect(isReachable()).toBe(true);
    markReachable();
    expect(seen).toEqual([]);

    markUnreachable();
    markUnreachable();
    expect(seen).toEqual([false]);

    markReachable();
    expect(seen).toEqual([false, true]);

    unsubscribe();
    markUnreachable();
    expect(seen).toEqual([false, true]);
  });
});
