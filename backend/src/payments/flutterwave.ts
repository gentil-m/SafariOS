/**
 * Flutterwave sandbox adapter (prompt.md §6.6).
 *
 * Only two endpoints are used, both confirmed against the current Flutterwave documentation:
 *  - create a hosted checkout link: `POST https://api.flutterwave.com/v3/payments` with a bearer
 *    secret key, body `{tx_ref, amount, currency, redirect_url, customer}` → `data.link`;
 *  - verify a transaction: `GET https://api.flutterwave.com/v3/transactions/{id}/verify` → `data`
 *    with `status`, `amount`, `currency`, `tx_ref`, `flw_ref`.
 *  - webhooks carry the secret hash in the `verif-hash` header and must be acknowledged with 200.
 *
 * Money: Flutterwave speaks decimal amounts in the currency's major unit, so cents are converted
 * here, at the adapter boundary only. The response is converted back to cents for comparison, and
 * the comparison is done in cents so a float can never decide whether a payment is valid.
 *
 * The webhook alone never marks a payment paid: `POST /api/webhooks/flutterwave` verifies the
 * header, then calls `verify()` and compares `tx_ref`, `currency` and `amount` in cents.
 */
// VERIFY(flutterwave): the create-payment and verify endpoints, request field names
// (`phone_number` vs `phonenumber`), and the `verif-hash` header were confirmed against
// developer.flutterwave.com on 17 Nov 2026; the sandbox response shapes below (a numeric `id`
// and `amount` as a number) are documented but not exercised without real sandbox keys.
// See backend/VERIFY.md (F1–F4).
import { type Cents, usdToCents } from '@safarios/shared';
import type { FlutterwaveConfig } from '../env';
import { constantTimeEqualsVariable } from '../lib/crypto';
import { ApiError } from '../lib/errors';
import type { ChargeRequest, ChargeResult, PaymentProvider, VerificationResult } from './provider';

export const FLW_API_BASE = 'https://api.flutterwave.com/v3';

interface PaymentsResponse {
  readonly status?: unknown;
  readonly message?: unknown;
  readonly data?: { readonly link?: unknown };
}

interface VerifyResponse {
  readonly status?: unknown;
  readonly data?: {
    readonly id?: unknown;
    readonly status?: unknown;
    readonly amount?: unknown;
    readonly currency?: unknown;
    readonly tx_ref?: unknown;
    readonly flw_ref?: unknown;
  };
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  return null;
}

/** Flutterwave returns a major-unit amount (e.g. `120.5` USD); we compare in cents. */
function amountToCents(value: unknown): Cents | null {
  if (typeof value === 'number' && Number.isFinite(value)) return usdToCents(value);
  if (typeof value === 'string') {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed)) return usdToCents(parsed);
  }
  return null;
}

export class FlutterwavePaymentProvider implements PaymentProvider {
  readonly name = 'flutterwave' as const;
  readonly simulated = false;

  private readonly config: FlutterwaveConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: FlutterwaveConfig, fetchImpl?: typeof fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl ?? ((input, init) => fetch(input, init));
  }

  async createCharge(request: ChargeRequest): Promise<ChargeResult> {
    const body = {
      tx_ref: request.paymentRef,
      // Hosted checkout takes the amount in the currency's major unit; cents only live here.
      amount: request.amountCents / 100,
      currency: request.currency,
      ...(request.redirectUrl === undefined ? {} : { redirect_url: request.redirectUrl }),
      customer: {
        email: request.customer.email,
        name: request.customer.name,
        ...(request.customer.phone === undefined ? {} : { phone_number: request.customer.phone }),
      },
      customizations: {
        title: 'SafariOS',
        description:
          request.description ??
          (request.tripRef === undefined
            ? 'International Payin'
            : `Trip deposit (${request.tripRef})`),
      },
      ...(request.paymentOptions === undefined
        ? {}
        : { payment_options: request.paymentOptions }),
      meta: {
        safarios_payment_ref: request.paymentRef,
        ...(request.tripRef === undefined ? {} : { trip_ref: request.tripRef }),
        ...(request.invoiceRef === undefined ? {} : { invoice_ref: request.invoiceRef }),
      },
    };

    let response: Response;
    try {
      response = await this.fetchImpl(`${FLW_API_BASE}/payments`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.config.secretKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new ApiError('upstream_error', 'Flutterwave checkout could not be reached.');
    }

    if (!response.ok) {
      // The provider's error body is not logged or forwarded: it can echo request data.
      throw new ApiError(
        'upstream_error',
        `Flutterwave refused the charge (${String(response.status)}).`,
      );
    }

    const payload = (await response.json()) as PaymentsResponse;
    const link = payload.data?.link;
    if (typeof link !== 'string' || link === '') {
      throw new ApiError('upstream_error', 'Flutterwave did not return a checkout link.');
    }
    return {
      provider: 'flutterwave',
      // The transaction id only exists after the tourist pays; `tx_ref` is our join key until
      // the webhook brings `data.id`.
      providerTxRef: request.paymentRef,
      checkoutUrl: link,
      simulated: false,
    };
  }

  async verify(transaction: {
    readonly providerTxRef: string;
    readonly txRef: string;
    readonly expectedAmountCents: Cents;
    readonly expectedCurrency: string;
  }): Promise<VerificationResult> {
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${FLW_API_BASE}/transactions/${encodeURIComponent(transaction.providerTxRef)}/verify`,
        {
          method: 'GET',
          headers: { authorization: `Bearer ${this.config.secretKey}` },
        },
      );
    } catch {
      return {
        ok: false,
        status: 'pending',
        reason: 'Flutterwave verification could not be reached.',
        amountCents: null,
        currency: null,
        txRef: null,
        providerTxRef: null,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        status: 'pending',
        reason: `Flutterwave verification answered ${String(response.status)}.`,
        amountCents: null,
        currency: null,
        txRef: null,
        providerTxRef: null,
      };
    }

    const payload = (await response.json()) as VerifyResponse;
    const data = payload.data;
    if (data === undefined) {
      return {
        ok: false,
        status: 'pending',
        reason: 'Flutterwave verification returned no data.',
        amountCents: null,
        currency: null,
        txRef: null,
        providerTxRef: null,
      };
    }

    const status = asString(data.status);
    const txRef = asString(data.tx_ref);
    const providerTxRef = asString(data.flw_ref) ?? asString(data.id);
    const amountCents = amountToCents(data.amount);
    const currency = asString(data.currency);

    if (status !== 'successful') {
      return {
        ok: false,
        status: status === 'failed' ? 'failed' : 'pending',
        reason: `Transaction status is "${status ?? 'unknown'}".`,
        amountCents,
        currency,
        txRef,
        providerTxRef,
      };
    }

    if (txRef === null || !constantTimeEqualsVariable(txRef, transaction.txRef)) {
      return {
        ok: false,
        status: 'failed',
        reason: 'Transaction reference does not match the payment.',
        amountCents,
        currency,
        txRef,
        providerTxRef,
      };
    }

    if (
      currency === null ||
      currency.toUpperCase() !== transaction.expectedCurrency.toUpperCase()
    ) {
      return {
        ok: false,
        status: 'failed',
        reason: 'Transaction currency does not match the invoice.',
        amountCents,
        currency,
        txRef,
        providerTxRef,
      };
    }

    if (amountCents === null || amountCents < transaction.expectedAmountCents) {
      return {
        ok: false,
        status: 'failed',
        reason: 'Transaction amount is below the amount due.',
        amountCents,
        currency,
        txRef,
        providerTxRef,
      };
    }

    return {
      ok: true,
      status: 'succeeded',
      reason: null,
      amountCents,
      currency,
      txRef,
      providerTxRef,
    };
  }

  /** Flutterwave's `verif-hash` header must equal the secret hash set in the dashboard. */
  verifyWebhookSignature(presented: string | null): {
    readonly ok: boolean;
    readonly reason: string | null;
  } {
    if (presented === null || presented === '') {
      return { ok: false, reason: 'Missing verif-hash header.' };
    }
    return constantTimeEqualsVariable(presented, this.config.webhookHash)
      ? { ok: true, reason: null }
      : { ok: false, reason: 'verif-hash header does not match.' };
  }
}
