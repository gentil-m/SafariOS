import { describe, expect, it } from 'vitest';
import { pickupStartFromArrival } from '../src/domain/airport-pickup';

describe('pickupStartFromArrival', () => {
  it('uses the landing time as the pickup start for flight-delay incidents', () => {
    expect(pickupStartFromArrival('2026-12-05T10:30:00.000Z')).toBe('2026-12-05T10:30:00.000Z');
  });
});