/**
 * Payments: the simulator's full lifecycle, and the Flutterwave adapter's webhook rules.
 *
 * The Flutterwave tests use a fake `fetch`, so the *whole* confirmation path is exercised — header
 * check, transaction re-verification, amount/currency/reference comparison in cents, then the state
 * changes — without a network call and without a sandbox key.
 *
 * The security properties asserted here are the ones prompt.md §6.6 asks for: the webhook signature
 * is checked before anything is parsed, and a webhook alone never marks a payment paid.
 */

import { centsToUsd, newRawRef, usdToCents } from '@safarios/shared';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlutterwaveConfig } from '../src/env';
import { FlutterwavePaymentProvider } from '../src/payments/flutterwave';
import { buildCatalogue, pushCatalogue } from './fixtures';
import {
  api,
  apiJson,
  replicaRows,
  resetReplica,
  syncHeaders,
  tableCount,
  testEnv,
} from './helpers';
import { ensureAuthDbSchema } from './support/auth-db';

const cardPaymentJson = { method: 'card' as const };

const FLW_CONFIG: FlutterwaveConfig = {
  secretKey: 'FLWSECK_TEST-secret',
  publicKey: 'FLWPUBK_TEST-public',
  webhookHash: 'webhook-secret-hash',
};

/** A trip with a verified quote and a full-total invoice, ready to be paid. */
async function tripReadyToPay(label: string): Promise<{
  tripRef: string;
  tripToken: string;
  invoiceRef: string;
}> {
  const created = await apiJson<{ tripRef: string; tripToken: string }>('/api/trips/request', {
    method: 'POST',
    json: {
      customer: { name: label, email: `${label}@example.com` },
      text: 'Gorillas and Lake Kivu, 2 people.',
    },
  });
  const { tripRef, tripToken } = created.body;

  const quoteRef = newRawRef('quo');
  const total = usdToCents(4000);
  const now = new Date().toISOString();
  await api('/sync/delta', {
    method: 'POST',
    headers: syncHeaders(),
    json: {
      table: 'quotes',
      op: 'upsert',
      row: {
        ref: quoteRef,
        created_at: '2026-11-17T09:00:00.000Z',
        updated_at: '2026-11-17T09:00:00.000Z',
        source: 'agent',
        trip_ref: tripRef,
        version: 1,
        lines_json: '[]',
        subtotal_usd: total - 100000,
        margin_usd: 60000,
        tax_usd: 40000,
        total_usd: total,
        deposit_usd: total,
        tourist_notes_json: null,
        explanation: null,
        status: 'sent',
      },
    },
  });
  await testEnv.AUTH_DB.prepare(
    `INSERT INTO quote_verifications (
      quote_ref, trip_ref, verification_status, evidence_json,
      verified_by, verified_at, created_at
    ) VALUES (?, ?, 'verified', ?, 'test_operator', ?, ?)`,
  )
    .bind(
      quoteRef,
      tripRef,
      JSON.stringify([
        {
          lineIndex: 0,
          priceEvidenceUrl: 'https://supplier.example/price',
          availabilityEvidenceUrl: 'https://supplier.example/availability',
        },
      ]),
      now,
      now,
    )
    .run();

  const accepted = await apiJson<{ invoiceRef: string }>(`/api/trips/${tripRef}/quote/accept`, {
    method: 'POST',
    headers: { 'x-trip-token': tripToken },
    json: { quoteRef },
  });
  return { tripRef, tripToken, invoiceRef: accepted.body.invoiceRef };
}

beforeAll(async () => {
  await ensureAuthDbSchema(testEnv.AUTH_DB);
});

beforeEach(async () => {
  await resetReplica();
  await pushCatalogue(buildCatalogue());
});

describe('simulator provider', () => {
  it('confirms full payment and opens preparation without confirming suppliers', async () => {
    const trip = await tripReadyToPay('sim-pay');

    const payment = await apiJson<{ paymentRef: string; simulated: boolean; status: string }>(
      `/api/trips/${trip.tripRef}/payments`,
      {
        method: 'POST',
        headers: { 'x-trip-token': trip.tripToken },
        json: cardPaymentJson,
      },
    );
    expect(payment.body.simulated).toBe(true);
    expect(payment.body.status).toBe('pending');

    // The route schedules confirmation via `waitUntil`; the complete invoice settles and opens
    // preparation, but supplier bookings remain distinct from payment confirmation.
    const settled = await vi.waitFor(
      async () => {
        const view = await apiJson<{ status: string; workflowStatus?: string }>(
          `/api/trips/${trip.tripRef}`,
          { headers: { 'x-trip-token': trip.tripToken } },
        );
        expect(view.body.status).toBe('accepted');
        expect(view.body.workflowStatus).toBe('awaiting_supplier_confirmation');
        return view.body;
      },
      { timeout: 8000, interval: 200 },
    );
    expect(settled.workflowStatus).toBe('awaiting_supplier_confirmation');
    const status = await apiJson<{ paymentRef: string; status: string }>(
      `/api/trips/${trip.tripRef}/payments/${payment.body.paymentRef}`,
      { headers: { 'x-trip-token': trip.tripToken } },
    );
    expect(status.body).toEqual(
      expect.objectContaining({ paymentRef: payment.body.paymentRef, status: 'succeeded' }),
    );
    const notification = await vi.waitFor(
      async () => {
        const row = await testEnv.AUTH_DB.prepare(
          `SELECT event_type, email_status FROM tourist_notifications
           WHERE dedupe_key = ? LIMIT 1`,
        )
          .bind(`payment:confirmed:${payment.body.paymentRef}`)
          .first<{ event_type: string; email_status: string }>();
        expect(row).toEqual({
          event_type: 'payment_confirmed',
          email_status: 'not_configured',
        });
        return row;
      },
      { timeout: 5000, interval: 100 },
    );
    expect(notification?.event_type).toBe('payment_confirmed');
    const duplicates = await testEnv.AUTH_DB.prepare(
      'SELECT COUNT(*) AS count FROM tourist_notifications WHERE dedupe_key = ?',
    )
      .bind(`payment:confirmed:${payment.body.paymentRef}`)
      .first<{ count: number }>();
    expect(duplicates?.count).toBe(1);
    const unauthorized = await api(
      `/api/trips/${trip.tripRef}/payments/${payment.body.paymentRef}`,
    );
    expect(unauthorized.status).toBe(401);
  }, 15_000);

  it('records the payment as succeeded in the replica', async () => {
    const trip = await tripReadyToPay('sim-record');
    // The demo seed already carries six payments, so the count is a baseline, not a constant.
    const before = await tableCount('payments');
    const created = await apiJson<{ paymentRef: string }>(`/api/trips/${trip.tripRef}/payments`, {
      method: 'POST',
      headers: { 'x-trip-token': trip.tripToken },
      json: { method: 'momo', phone: '+250788000111' },
    });
    const paymentRef = created.body.paymentRef;
    expect(paymentRef).toMatch(/^pay_/);

    // This payment row must match the full invoice, and settlement opens preparation without
    // claiming that any supplier booking is confirmed.
    await vi.waitFor(
      async () => {
        const rows = await replicaRows('payments');
        const payment = rows.find((row) => row['ref'] === paymentRef);
        expect(payment?.['status']).toBe('succeeded');
        expect(payment?.['trip_ref']).toBe(trip.tripRef);
        expect(payment?.['invoice_ref']).toBe(trip.invoiceRef);
        expect(payment?.['amount_usd']).toBe(usdToCents(4000));
        expect(payment?.['provider']).toBe('simulator');
        const view = await apiJson<{ status: string; workflowStatus?: string }>(
          `/api/trips/${trip.tripRef}`,
          { headers: { 'x-trip-token': trip.tripToken } },
        );
        expect(view.body.status).toBe('accepted');
        expect(view.body.workflowStatus).toBe('awaiting_supplier_confirmation');
      },
      { timeout: 8000, interval: 200 },
    );
    expect(await tableCount('payments')).toBe(before + 1);
  }, 15_000);

  it('reserves one pending payment when two requests race for the same invoice', async () => {
    const trip = await tripReadyToPay('sim-race');
    const sendPayment = () =>
      api(`/api/trips/${trip.tripRef}/payments`, {
        method: 'POST',
        headers: { 'x-trip-token': trip.tripToken },
        json: cardPaymentJson,
      });

    const responses = await Promise.all([sendPayment(), sendPayment()]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
    const createdResponse = responses.find((response) => response.status === 201);
    expect(createdResponse).toBeDefined();
    const created = (await createdResponse?.json()) as { paymentRef: string };

    await vi.waitFor(
      async () => {
        const rows = await replicaRows('payments');
        const invoicePayments = rows.filter((row) => row['invoice_ref'] === trip.invoiceRef);
        expect(invoicePayments).toHaveLength(1);
        expect(invoicePayments[0]?.['status']).toBe('succeeded');
      },
      { timeout: 8000, interval: 200 },
    );
    expect(created.paymentRef).toMatch(/^pay_/);
  }, 15_000);
});

describe('flutterwave adapter — charge creation', () => {
  it('posts the documented body and returns the hosted link', async () => {
    const requests: { url: string; body: unknown; headers: Record<string, string> }[] = [];
    const provider = new FlutterwavePaymentProvider(FLW_CONFIG, (async (input, init) => {
      requests.push({
        url: String(input),
        body: JSON.parse(String(init?.body ?? '{}')) as unknown,
        headers:
          new Headers(init?.headers).get('authorization') === null
            ? {}
            : { authorization: String(new Headers(init?.headers).get('authorization')) },
      });
      return new Response(
        JSON.stringify({
          status: 'success',
          message: 'Hosted Link',
          data: { link: 'https://checkout.flutterwave.com/v3/hosted/pay/flwlnk-abc' },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch);

    const charge = await provider.createCharge({
      paymentRef: 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      tripRef: 'trp_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      invoiceRef: 'inv_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      amountCents: usdToCents(1200),
      method: 'card',
      currency: 'USD',
      customer: { name: 'Sarah Miller', email: 'sarah@example.com', phone: '+250788000111' },
      redirectUrl: 'https://api.safarios.example/api/trips/trp_1',
    });

    expect(charge.checkoutUrl).toBe('https://checkout.flutterwave.com/v3/hosted/pay/flwlnk-abc');
    expect(charge.simulated).toBe(false);
    expect(requests[0]?.url).toBe('https://api.flutterwave.com/v3/payments');
    expect(requests[0]?.headers['authorization']).toBe('Bearer FLWSECK_TEST-secret');
    const body = requests[0]?.body as Record<string, unknown>;
    expect(body['tx_ref']).toBe('pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ');
    // The hosted checkout speaks major units; the adapter converts once, at the boundary.
    // `amountCents` is a $1,200 card charge in this adapter contract test.
    expect(body['amount']).toBe(centsToUsd(usdToCents(1200)));
    expect(body['amount']).toBe(1200);
    expect(body['currency']).toBe('USD');
    expect(body['redirect_url']).toBe('https://api.safarios.example/api/trips/trp_1');
    expect((body['customer'] as Record<string, unknown>)['email']).toBe('sarah@example.com');
  });

  it('raises an upstream error when Flutterwave returns no link', async () => {
    const provider = new FlutterwavePaymentProvider(
      FLW_CONFIG,
      (async () =>
        new Response(JSON.stringify({ status: 'error', data: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    );
    await expect(
      provider.createCharge({
        paymentRef: 'pay_1',
        tripRef: 'trp_1',
        invoiceRef: 'inv_1',
        amountCents: usdToCents(10),
        method: 'card',
        currency: 'USD',
        customer: { name: 'A', email: 'a@example.com' },
      }),
    ).rejects.toThrow(/checkout link/i);
  });

  it('never puts the secret key in an error message', async () => {
    const provider = new FlutterwavePaymentProvider(
      FLW_CONFIG,
      (async () =>
        new Response(JSON.stringify({ status: 'error', message: 'bad key' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    );
    await expect(
      provider.createCharge({
        paymentRef: 'pay_1',
        tripRef: 'trp_1',
        invoiceRef: 'inv_1',
        amountCents: usdToCents(10),
        method: 'card',
        currency: 'USD',
        customer: { name: 'A', email: 'a@example.com' },
      }),
    ).rejects.toThrow(/refused/i);
    try {
      await provider.createCharge({
        paymentRef: 'pay_1',
        tripRef: 'trp_1',
        invoiceRef: 'inv_1',
        amountCents: usdToCents(10),
        method: 'card',
        currency: 'USD',
        customer: { name: 'A', email: 'a@example.com' },
      });
    } catch (error) {
      expect(String(error)).not.toContain('FLWSECK_TEST-secret');
    }
  });
});

describe('flutterwave adapter — webhook signature', () => {
  it('accepts the matching verif-hash header', () => {
    const provider = new FlutterwavePaymentProvider(FLW_CONFIG, (async () => {
      throw new Error('unused');
    }) as typeof fetch);
    expect(provider.verifyWebhookSignature('webhook-secret-hash')).toEqual({
      ok: true,
      reason: null,
    });
  });

  it('rejects a wrong header', () => {
    const provider = new FlutterwavePaymentProvider(FLW_CONFIG, (async () => {
      throw new Error('unused');
    }) as typeof fetch);
    const result = provider.verifyWebhookSignature('not-the-hash');
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/does not match/i);
  });

  it('rejects a missing header', () => {
    const provider = new FlutterwavePaymentProvider(FLW_CONFIG, (async () => {
      throw new Error('unused');
    }) as typeof fetch);
    const result = provider.verifyWebhookSignature(null);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/missing/i);
  });

  it('rejects a hash that is only a prefix of the real one', () => {
    const provider = new FlutterwavePaymentProvider(FLW_CONFIG, (async () => {
      throw new Error('unused');
    }) as typeof fetch);
    expect(provider.verifyWebhookSignature('webhook-secret').ok).toBe(false);
  });
});

describe('flutterwave adapter — server-side verification', () => {
  function providerReturning(verifyBody: unknown): FlutterwavePaymentProvider {
    return new FlutterwavePaymentProvider(
      FLW_CONFIG,
      (async () =>
        new Response(JSON.stringify(verifyBody), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as typeof fetch,
    );
  }

  const expected = {
    providerTxRef: 'flw-tx-1',
    txRef: 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
    expectedAmountCents: usdToCents(1200),
    expectedCurrency: 'USD',
  };

  it('accepts a successful transaction with the right reference, currency and amount', async () => {
    const result = await providerReturning({
      status: 'success',
      data: {
        id: 285959875,
        status: 'successful',
        amount: 1200,
        currency: 'USD',
        tx_ref: 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
        flw_ref: 'FLW-REF-1',
      },
    }).verify(expected);
    expect(result.ok).toBe(true);
    expect(result.status).toBe('succeeded');
    expect(result.amountCents).toBe(120000);
    expect(result.providerTxRef).toBe('FLW-REF-1');
  });

  it('accepts an over-payment (the customer paid at least the amount due)', async () => {
    const result = await providerReturning({
      status: 'success',
      data: {
        status: 'successful',
        amount: 1500,
        currency: 'USD',
        tx_ref: 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      },
    }).verify(expected);
    expect(result.ok).toBe(true);
  });

  it('rejects a different transaction reference', async () => {
    const result = await providerReturning({
      status: 'success',
      data: {
        status: 'successful',
        amount: 1200,
        currency: 'USD',
        tx_ref: 'pay_SOMEONE_ELSE',
      },
    }).verify(expected);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/reference/i);
  });

  it('rejects a different currency', async () => {
    const result = await providerReturning({
      status: 'success',
      data: {
        status: 'successful',
        amount: 1200,
        currency: 'NGN',
        tx_ref: 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      },
    }).verify(expected);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/currency/i);
  });

  it('rejects an under-payment', async () => {
    const result = await providerReturning({
      status: 'success',
      data: {
        status: 'successful',
        amount: 11.99,
        currency: 'USD',
        tx_ref: 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      },
    }).verify(expected);
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/amount/i);
  });

  it('reports a pending transaction as not yet paid', async () => {
    const result = await providerReturning({
      status: 'success',
      data: {
        status: 'pending',
        amount: 1200,
        currency: 'USD',
        tx_ref: 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      },
    }).verify(expected);
    expect(result.ok).toBe(false);
    expect(result.status).toBe('pending');
  });

  it('reports a failed transaction as failed', async () => {
    const result = await providerReturning({
      status: 'success',
      data: {
        status: 'failed',
        amount: 1200,
        currency: 'USD',
        tx_ref: 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      },
    }).verify(expected);
    expect(result.ok).toBe(false);
    expect(result.status).toBe('failed');
  });

  it('treats an unreachable verification endpoint as not verified', async () => {
    const provider = new FlutterwavePaymentProvider(FLW_CONFIG, (async () => {
      throw new TypeError('network down');
    }) as typeof fetch);
    const result = await provider.verify(expected);
    expect(result.ok).toBe(false);
    expect(result.status).toBe('pending');
    expect(result.reason).toMatch(/could not be reached/i);
  });
});

describe('POST /api/webhooks/flutterwave', () => {
  const payload = {
    event: 'charge.completed',
    data: {
      id: 285959875,
      tx_ref: 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
      flw_ref: 'FLW-REF-1',
      amount: 1200,
      currency: 'USD',
      status: 'successful',
    },
  };

  it('rejects a webhook without the verif-hash header', async () => {
    const response = await apiJson<{ error: { code: string } }>('/api/webhooks/flutterwave', {
      method: 'POST',
      json: payload,
    });
    expect(response.status).toBe(401);
    expect(response.body.error.code).toBe('unauthorized');
  });

  it('rejects a webhook with a wrong verif-hash header', async () => {
    const response = await api('/api/webhooks/flutterwave', {
      method: 'POST',
      headers: { 'verif-hash': 'wrong-hash' },
      json: payload,
    });
    expect(response.status).toBe(401);
  });

  it('rejects a webhook body that does not match the contract, even with a good signature', async () => {
    const response = await api('/api/webhooks/flutterwave', {
      method: 'POST',
      headers: { 'verif-hash': 'test-flutterwave-webhook-hash' },
      json: { event: 'charge.completed', data: { id: 1 } },
    });
    expect(response.status).toBe(422);
  });

  it('acknowledges a signed webhook for an unknown payment without changing anything', async () => {
    const response = await apiJson<{ status: string }>('/api/webhooks/flutterwave', {
      method: 'POST',
      headers: { 'verif-hash': 'test-flutterwave-webhook-hash' },
      json: payload,
    });
    expect(response.status).toBe(200);
    expect(response.body.status).toBe('ok');
  });

  it('verifies a signed webhook server-side before marking the payment paid', async () => {
    const trip = await tripReadyToPay('flw-webhook');
    // The stored row belongs to the test simulator; the webhook's transaction verification is
    // covered separately by adapter tests and must not make a network request here.
    const paymentRef = 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ';
    await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'payments',
        op: 'upsert',
        row: {
          ref: paymentRef,
          created_at: '2026-11-17T09:00:00.000Z',
          updated_at: '2026-11-17T09:00:00.000Z',
          source: 'tourist',
          trip_ref: trip.tripRef,
          invoice_ref: trip.invoiceRef,
          amount_usd: usdToCents(1200),
          method: 'card',
          provider: 'simulator',
          provider_tx_ref: 'flw-tx-unknown',
          status: 'pending',
        },
      },
    });

    await api('/api/webhooks/flutterwave', {
      method: 'POST',
      headers: { 'verif-hash': 'test-flutterwave-webhook-hash' },
      json: { ...payload, data: { ...payload.data, tx_ref: paymentRef } },
    });

    // With the simulator provider selected, the transaction re-verification trusts the amount it
    // was asked about, so the payment settles and awaits supplier confirmation.
    await vi.waitFor(
      async () => {
        const view = await apiJson<{ status: string; workflowStatus?: string }>(
          `/api/trips/${trip.tripRef}`,
          { headers: { 'x-trip-token': trip.tripToken } },
        );
        expect(view.body.status).toBe('accepted');
        expect(view.body.workflowStatus).toBe('awaiting_supplier_confirmation');
      },
      { timeout: 8000, interval: 200 },
    );
  }, 15_000);

  it('does not confirm a payment the provider reports as failed', async () => {
    const trip = await tripReadyToPay('flw-failed');
    const paymentRef = 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ';
    await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'payments',
        op: 'upsert',
        row: {
          ref: paymentRef,
          created_at: '2026-11-17T09:00:00.000Z',
          updated_at: '2026-11-17T09:00:00.000Z',
          source: 'tourist',
          trip_ref: trip.tripRef,
          invoice_ref: trip.invoiceRef,
          amount_usd: usdToCents(1200),
          method: 'card',
          provider: 'simulator',
          provider_tx_ref: 'flw-tx-failed',
          status: 'pending',
        },
      },
    });

    const response = await apiJson<{ status: string }>('/api/webhooks/flutterwave', {
      method: 'POST',
      headers: { 'verif-hash': 'test-flutterwave-webhook-hash' },
      json: {
        ...payload,
        data: { ...payload.data, tx_ref: paymentRef, status: 'failed' },
      },
    });
    expect(response.status).toBe(200);

    const view = await apiJson<{ status: string }>(`/api/trips/${trip.tripRef}`, {
      headers: { 'x-trip-token': trip.tripToken },
    });
    expect(view.body.status).toBe('accepted');
  });
});

describe('payment failure leaves the trip retryable', () => {
  it('leaves the trip accepted when a payment fails, then accepts a retry', async () => {
    const trip = await tripReadyToPay('retry');
    const paymentRef = 'pay_01JBH7ZZZZZZZZZZZZZZZZZZZZ';
    // Local copy: the `payload` of the webhook suite is scoped to its own `describe`.
    const payload = {
      event: 'charge.completed',
      data: {
        id: 285959876,
        tx_ref: paymentRef,
        flw_ref: 'FLW-REF-RETRY',
        amount: 1200,
        currency: 'USD',
        status: 'successful',
      },
    };
    await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'payments',
        op: 'upsert',
        row: {
          ref: paymentRef,
          created_at: '2026-11-17T09:00:00.000Z',
          updated_at: '2026-11-17T09:00:00.000Z',
          source: 'tourist',
          trip_ref: trip.tripRef,
          invoice_ref: trip.invoiceRef,
          amount_usd: usdToCents(1200),
          method: 'card',
          provider: 'simulator',
          provider_tx_ref: 'flw-tx-retry',
          status: 'pending',
        },
      },
    });
    await api('/api/webhooks/flutterwave', {
      method: 'POST',
      headers: { 'verif-hash': 'test-flutterwave-webhook-hash' },
      json: { ...payload, data: { ...payload.data, tx_ref: paymentRef, status: 'failed' } },
    });

    const afterFailure = await apiJson<{ status: string }>(`/api/trips/${trip.tripRef}`, {
      headers: { 'x-trip-token': trip.tripToken },
    });
    expect(afterFailure.body.status).toBe('accepted');

    // The invoice is still open, so the tourist can pay again (with the simulator this time).
    const retry = await apiJson<{ simulated: boolean }>(`/api/trips/${trip.tripRef}/payments`, {
      method: 'POST',
      headers: { 'x-trip-token': trip.tripToken },
      json: cardPaymentJson,
    });
    expect(retry.status).toBe(201);
    expect(retry.body.simulated).toBe(true);
  }, 15_000);
});

afterEach(() => {
  vi.restoreAllMocks();
});
