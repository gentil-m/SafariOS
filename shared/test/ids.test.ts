import { describe, expect, it } from 'vitest';
import {
  anyRefSchema,
  bookingRefSchema,
  customerRefSchema,
  incidentRefSchema,
  invoiceRefSchema,
  isRef,
  messageRefSchema,
  newBookingRef,
  newCustomerRef,
  newIncidentRef,
  newInvoiceRef,
  newMessageRef,
  newOrderRef,
  newPaymentRef,
  newQuoteRef,
  newRawRef,
  newRef,
  newRunRef,
  newStepRef,
  newTripRef,
  orderRefSchema,
  paymentRefSchema,
  quoteRefSchema,
  REF_PREFIXES,
  refPrefix,
  runRefSchema,
  stepRefSchema,
  tripRefSchema,
} from '../src/ids';
import { TABLE_ALIASES, TABLE_REF_GENERATORS } from '../src/schema/tables';

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

describe('ids — prefixes', () => {
  it('reserves the eleven prefixes of section 4/7', () => {
    expect(REF_PREFIXES).toEqual({
      trip: 'trp',
      customer: 'cus',
      quote: 'quo',
      invoice: 'inv',
      payment: 'pay',
      order: 'ord',
      run: 'run',
      booking: 'bkg',
      incident: 'inc',
      message: 'msg',
      step: 'stp',
    });
  });

  it('generates a valid ref for every reserved prefix', () => {
    for (const prefix of Object.values(REF_PREFIXES)) {
      const value = newRef(prefix);
      expect(value.startsWith(`${prefix}_`), prefix).toBe(true);
      expect(ULID.test(value.slice(4)), value).toBe(true);
      expect(value).toHaveLength(30);
    }
  });

  it('generates unique refs', () => {
    const refs = new Set(Array.from({ length: 500 }, () => newTripRef()));
    expect(refs.size).toBe(500);
  });

  it('generates monotonically increasing refs (ULID ordering)', () => {
    const refs = Array.from({ length: 50 }, () => newRef(REF_PREFIXES.trip));
    const sorted = [...refs].sort();
    expect(sorted).toEqual(refs);
  });
});

describe('ids — per-entity helpers', () => {
  const cases = [
    ['trip', newTripRef(), tripRefSchema],
    ['customer', newCustomerRef(), customerRefSchema],
    ['quote', newQuoteRef(), quoteRefSchema],
    ['invoice', newInvoiceRef(), invoiceRefSchema],
    ['payment', newPaymentRef(), paymentRefSchema],
    ['order', newOrderRef(), orderRefSchema],
    ['run', newRunRef(), runRefSchema],
    ['booking', newBookingRef(), bookingRefSchema],
    ['incident', newIncidentRef(), incidentRefSchema],
    ['message', newMessageRef(), messageRefSchema],
    ['step', newStepRef(), stepRefSchema],
  ] as const;

  it.each(cases)('generates and validates a %s ref', (_entity, ref, schema) => {
    expect(schema.safeParse(ref).success).toBe(true);
  });

  it('rejects a ref of another entity', () => {
    expect(tripRefSchema.safeParse(newCustomerRef()).success).toBe(false);
    expect(invoiceRefSchema.safeParse(newQuoteRef()).success).toBe(false);
  });

  it('rejects malformed refs', () => {
    expect(tripRefSchema.safeParse('trp_').success).toBe(false);
    expect(tripRefSchema.safeParse('trp_short').success).toBe(false);
    expect(tripRefSchema.safeParse(`trp_${'I'.repeat(26)}`).success).toBe(false); // I is not Crockford
    expect(tripRefSchema.safeParse(`trp${'A'.repeat(26)}`).success).toBe(false);
  });

  it('extracts the prefix', () => {
    expect(refPrefix(newTripRef())).toBe('trp');
    expect(refPrefix('garbage')).toBe('');
  });

  it('validates any known ref', () => {
    const ref = newBookingRef();
    expect(anyRefSchema.safeParse(ref).success).toBe(true);
    expect(isRef(ref)).toBe(true);
    expect(isRef('nope')).toBe(false);
  });
});

describe('ids — table-level refs', () => {
  it('generates a 3-letter-prefixed ref for every table', () => {
    for (const alias of TABLE_ALIASES) {
      const value = TABLE_REF_GENERATORS[alias]();
      expect(value, alias).toHaveLength(30);
      expect(value[3], alias).toBe('_');
      expect(ULID.test(value.slice(4)), value).toBe(true);
    }
  });

  it('keeps the reserved prefixes for the entities prompt.md names', () => {
    expect(TABLE_REF_GENERATORS.trips().slice(0, 4)).toBe('trp_');
    expect(TABLE_REF_GENERATORS.customers().slice(0, 4)).toBe('cus_');
    expect(TABLE_REF_GENERATORS.quotes().slice(0, 4)).toBe('quo_');
    expect(TABLE_REF_GENERATORS.invoices().slice(0, 4)).toBe('inv_');
    expect(TABLE_REF_GENERATORS.payments().slice(0, 4)).toBe('pay_');
    expect(TABLE_REF_GENERATORS.agent_orders().slice(0, 4)).toBe('ord_');
    expect(TABLE_REF_GENERATORS.bookings().slice(0, 4)).toBe('bkg_');
    expect(TABLE_REF_GENERATORS.incidents().slice(0, 4)).toBe('inc_');
    expect(TABLE_REF_GENERATORS.channel_messages().slice(0, 4)).toBe('msg_');
    expect(TABLE_REF_GENERATORS.trip_steps().slice(0, 4)).toBe('stp_');
  });

  it('validates a raw ref and rejects a bad prefix', () => {
    expect(newRawRef('loc')).toHaveLength(30);
    expect(() => newRawRef('LO')).toThrow(RangeError);
    expect(() => newRawRef('tools')).toThrow(RangeError);
  });
});
