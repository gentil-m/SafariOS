/**
 * Payment provider port (prompt.md §6.6, R13, §19).
 *
 * Providers share one interface: the built-in `simulator` (default, needs no external service),
 * `flutterwave`, and `saspay` (hosted checkout).
 *
 * The port is deliberately narrow: create a charge, confirm it when the provider says so, and
 * report a status. Recording the `payments` row, moving the trip to `confirmed` and running the
 * orchestrator stay in the service layer, so a provider can never mutate business state directly.
 */
import type { Cents, PaymentMethod } from '@safarios/shared';

export type ProviderName = 'simulator' | 'flutterwave' | 'saspay';

/** Everything a provider needs to start a charge. Money is integer cents. */
export interface ChargeRequest {
  /** Our `pay_<ULID>`; also the `tx_ref` sent to Flutterwave. */
  readonly paymentRef: string;
  readonly tripRef: string;
  readonly invoiceRef: string;
  /** Amount to charge, in US cents. */
  readonly amountCents: Cents;
  readonly method: PaymentMethod;
  readonly currency: 'USD';
  readonly customer: {
    readonly name: string;
    readonly email: string;
    readonly phone?: string | undefined;
  };
  /** Where a hosted checkout should send the browser back after success. */
  readonly redirectUrl?: string | undefined;
}

/** What a provider returns when a charge is created. */
export interface ChargeResult {
  readonly provider: ProviderName;
  /** Provider-side transaction reference, stored in `payments.provider_tx_ref`. */
  readonly providerTxRef: string | null;
  /** Hosted checkout URL; `null` for the simulator (nothing to open). */
  readonly checkoutUrl: string | null;
  /** True when no external service was involved. */
  readonly simulated: boolean;
}

/** Server-side re-verification result (the only thing that may mark a payment paid). */
export interface VerificationResult {
  readonly ok: boolean;
  readonly status: 'pending' | 'succeeded' | 'failed';
  /** Reason for a failed verification, safe to log (never contains keys). */
  readonly reason: string | null;
  /** Amount the provider actually collected, when it reports one. */
  readonly amountCents: Cents | null;
  readonly currency: string | null;
  readonly txRef: string | null;
  readonly providerTxRef: string | null;
}

export interface PaymentProvider {
  readonly name: ProviderName;
  /** True when the provider can run without any external credential. */
  readonly simulated: boolean;

  /** Starts a charge. Throws `ApiError` when the provider is misconfigured. */
  createCharge(request: ChargeRequest): Promise<ChargeResult>;

  /** Retrieves an existing hosted checkout link, when the provider supports it. */
  getCheckoutUrl?(providerTxRef: string): Promise<string | null>;

  /**
   * Re-verifies a transaction server-side. A webhook is never trusted on its own: the route
   * calls this before the payment is marked paid (prompt.md §6.6).
   */
  verify(transaction: {
    readonly providerTxRef: string;
    readonly txRef: string;
    readonly expectedAmountCents: Cents;
    readonly expectedCurrency: string;
  }): Promise<VerificationResult>;

  /**
   * Signature/authenticity check of an inbound webhook, before anything is parsed.
   * The simulator accepts nothing (it has no webhook).
   */
  verifyWebhookSignature(presented: string | null): {
    readonly ok: boolean;
    readonly reason: string | null;
  };
}
