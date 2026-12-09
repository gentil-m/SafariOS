/**
 * Payment service (prompt.md §6.6, §11).
 *
 * Owns the money path:
 *  - creates the `payments` row (`pending`) and asks the configured provider for a charge;
 *  - confirms a payment only after the provider has been re-verified server-side;
 *  - on success: `payments.status = succeeded`, invoice → `paid`, trip → `confirmed`, and an
 *    orchestrator run for `payment.succeeded` (Finance records, Booker holds).
 *
 * Amounts always come from the invoice row and are compared in **cents**; the provider's decimal
 * amount is converted once, at the adapter boundary, and never used for arithmetic here.
 */
import {
  type BookingRow,
  type Cents,
  type EventPayloadOf,
  type InvoiceRow,
  newRawRef,
  type PaymentMethod,
  type PaymentRow,
  type QuoteRow,
  type TripRow,
} from '@safarios/shared';
import type { OrchestratorClient } from '../do/orchestrator';
import type { Config } from '../env';
import { ApiError } from '../lib/errors';
import { parseRow, parseRows } from '../lib/rows';
import { addDaysToDate, kigaliDateOf, nowIso } from '../lib/time';
import type { EventPublisher } from '../services/events';
import type { NotificationService } from '../services/notifications';
import type { ReplicaClient } from '../services/replica-client';
import { FlutterwavePaymentProvider } from './flutterwave';
import type { ChargeResult, PaymentProvider, ProviderName, VerificationResult } from './provider';
import { SasPayPaymentProvider } from './saspay';
import { SIMULATED_CONFIRM_DELAY_MS, SimulatorPaymentProvider } from './simulator';

export interface CreatePaymentInput {
  readonly trip: TripRow;
  readonly invoice: InvoiceRow;
  readonly method: PaymentMethod;
  readonly phone?: string | undefined;
  readonly customer: { name: string; email: string; phone?: string | undefined };
}

export interface CreatePaymentOutput {
  readonly paymentRef: string;
  readonly status: 'pending' | 'succeeded' | 'failed';
  readonly amountCents: Cents;
  readonly method: PaymentMethod;
  readonly provider: ProviderName | 'manual';
  readonly checkoutUrl: string | null;
  readonly simulated: boolean;
}

export class PaymentService {
  private readonly replica: ReplicaClient;
  private readonly events: EventPublisher;
  private readonly config: Config;
  private readonly provider: PaymentProvider;
  private readonly orchestrator: OrchestratorClient;
  private readonly notifications: NotificationService | null;
  /**
   * Inbound webhook verification is a *Flutterwave* concern and is deliberately independent of
   * `provider`: `PAYMENT_PROVIDER` selects who charges the tourist, not who may call the webhook.
   * Delegating the `verif-hash` check to the selected provider made the route unreachable while
   * `PAYMENT_PROVIDER=simulator` (the default), so a real Flutterwave webhook for a payment
   * created earlier in `flutterwave` mode was answered 401 and the payment never settled.
   */
  private readonly webhookVerifier: PaymentProvider | null;

  constructor(deps: {
    replica: ReplicaClient;
    events: EventPublisher;
    config: Config;
    orchestrator: OrchestratorClient;
    /** Injected in tests to substitute a fake provider. */
    provider?: PaymentProvider;
    /** Verifier for the inbound webhook; defaults to the configured Flutterwave adapter. */
    webhookVerifier?: PaymentProvider | null;
    notifications?: NotificationService | null;
  }) {
    this.replica = deps.replica;
    this.events = deps.events;
    this.config = deps.config;
    this.orchestrator = deps.orchestrator;
    this.notifications = deps.notifications ?? null;
    this.provider = deps.provider ?? buildProvider(deps.config);
    this.webhookVerifier =
      deps.webhookVerifier !== undefined ? deps.webhookVerifier : buildWebhookVerifier(deps.config);
  }

  /** Which provider this deployment uses. */
  get providerName(): ProviderName {
    return this.provider.name;
  }

  /** Delay after which the simulator confirms, so the route can schedule it. */
  get simulatedDelayMs(): number {
    return SIMULATED_CONFIRM_DELAY_MS;
  }

  /**
   * Creates a charge. The `payments` row is written first, so a provider failure still leaves an
   * auditable `pending` payment instead of losing the attempt.
   */
  async createPayment(input: CreatePaymentInput): Promise<CreatePaymentOutput> {
    const paymentRef = newRawRef('pay');
    const amountCents = input.invoice.amount_usd as Cents;
    if (amountCents <= 0) {
      throw ApiError.conflict('This invoice has nothing left to pay.', {
        invoiceRef: input.invoice.ref,
      });
    }

    const now = nowIso();
    const pendingRow: PaymentRow = {
      ref: paymentRef,
      created_at: now,
      updated_at: now,
      source: 'tourist',
      trip_ref: input.trip.ref as PaymentRow['trip_ref'],
      invoice_ref: input.invoice.ref as PaymentRow['invoice_ref'],
      amount_usd: amountCents,
      method: input.method,
      provider: this.provider.name,
      provider_tx_ref: null,
      status: 'pending',
    };
    let reservation = await this.replica.reservePayment(
      pendingRow as unknown as Record<string, unknown>,
    );
    if (!reservation.created) {
      const existing = parseRow('payments', reservation.row);
      if (existing.status === 'pending' && existing.provider === 'simulator') {
        throw ApiError.conflict(
          'A payment for this invoice is already being processed. Wait before trying again.',
          { paymentRef: existing.ref },
        );
      }

      const current =
        existing.status === 'pending'
          ? await this.confirmPayment({ paymentRef: existing.ref })
          : { status: existing.status, payment: existing };
      if (current.status === 'succeeded' && current.payment !== null) {
        return {
          paymentRef: current.payment.ref,
          status: 'succeeded',
          amountCents: current.payment.amount_usd as Cents,
          method: current.payment.method,
          provider: current.payment.provider as ProviderName,
          checkoutUrl: null,
          simulated: current.payment.provider === 'simulator',
        };
      }
      if (current.status === 'pending' && current.payment !== null) {
        const provider = this.providerFor(current.payment);
        const checkoutUrl =
          current.payment.provider_tx_ref === null
            ? null
            : ((await provider.getCheckoutUrl?.(current.payment.provider_tx_ref)) ?? null);
        if (checkoutUrl !== null) {
          return {
            paymentRef: current.payment.ref,
            status: 'pending',
            amountCents: current.payment.amount_usd as Cents,
            method: current.payment.method,
            provider: current.payment.provider as ProviderName,
            checkoutUrl,
            simulated: false,
          };
        }
        throw ApiError.conflict(
          'A payment for this invoice is already being checked. Wait for its status before trying again.',
          { paymentRef: current.payment.ref },
        );
      }

      // The earlier attempt became terminal while we checked it. Try to reserve this request once.
      reservation = await this.replica.reservePayment(
        pendingRow as unknown as Record<string, unknown>,
      );
      if (!reservation.created) {
        throw ApiError.conflict('Another payment attempt is already active for this invoice.');
      }
    }

    let charge: ChargeResult;
    try {
      charge = await this.provider.createCharge({
        paymentRef,
        tripRef: input.trip.ref,
        invoiceRef: input.invoice.ref,
        amountCents,
        method: input.method,
        currency: 'USD',
        customer: input.customer,
        redirectUrl: this.redirectUrl(paymentRef),
      });
    } catch (error) {
      // The session creation response may have been lost after the provider created it. Keep the
      // pending row so a retry cannot silently create a second checkout session.
      throw error instanceof ApiError
        ? error
        : new ApiError('payment_failed', 'The payment provider could not start the charge.');
    }

    await this.updatePayment(pendingRow, {
      status: 'pending',
      providerTxRef: charge.providerTxRef,
    });

    return {
      paymentRef,
      status: 'pending',
      amountCents,
      method: input.method,
      provider: charge.provider,
      checkoutUrl: charge.checkoutUrl,
      simulated: charge.simulated,
    };
  }

  /**
   * Confirms a payment after a server-side re-verification. Idempotent: a payment that is
   * already `succeeded` returns without touching the trip or firing a second run.
   */
  async confirmPayment(input: {
    paymentRef: string;
    /** Server-side reference to verify (Flutterwave transaction id); defaults to our own. */
    providerTxRef?: string | undefined;
    /** Set only by the simulator path, which has nothing to verify remotely. */
    trusted?: boolean;
  }): Promise<{ status: 'pending' | 'succeeded' | 'failed'; payment: PaymentRow | null }> {
    const row = await this.replica.getRow('payments', input.paymentRef);
    if (row === null) throw ApiError.notFound('Payment not found.');
    const payment = parseRow('payments', row);
    if (payment.status === 'succeeded') {
      return { status: 'succeeded', payment };
    }
    if (payment.status === 'failed') {
      return { status: 'failed', payment };
    }

    const verification = await this.verify(payment, input);

    if (verification.status === 'pending') {
      return { status: 'pending', payment };
    }
    if (!verification.ok || verification.status !== 'succeeded') {
      await this.markFailed(payment, verification.reason);
      return { status: 'failed', payment: { ...payment, status: 'failed' } };
    }

    const now = nowIso();
    const confirmed = await this.updatePayment(payment, {
      status: 'succeeded',
      providerTxRef: verification.providerTxRef ?? payment.provider_tx_ref,
    });
    await this.settleInvoice(payment);
    await this.confirmTrip(payment.trip_ref, now);

    await this.events.emitForTrip({
      type: 'payment_updated',
      tripRef: payment.trip_ref,
      data: {
        tripRef: payment.trip_ref,
        paymentRef: payment.ref,
        status: 'succeeded',
        amountCents: payment.amount_usd as Cents,
        method: payment.method,
        provider: payment.provider,
      },
    });

    // Finance records the payment and Booker holds the resources (prompt.md §10.1).
    await this.orchestrator.startRun({
      eventId: `payment.succeeded:${payment.ref}`,
      trigger: 'payment.succeeded',
      tripRef: payment.trip_ref,
      payload: {
        paymentRef: payment.ref,
        invoiceRef: payment.invoice_ref,
        amountCents: payment.amount_usd,
      },
    });
    await this.notifyPaymentConfirmed(payment);

    return { status: 'succeeded', payment: confirmed };
  }

  private async notifyPaymentConfirmed(payment: PaymentRow): Promise<void> {
    if (this.notifications === null) return;
    try {
      const trip = await this.replica.getRow('trips', payment.trip_ref);
      if (trip === null || typeof trip['customer_ref'] !== 'string') return;
      const customer = await this.replica.getRow('customers', trip['customer_ref']);
      const email = typeof customer?.['email'] === 'string' ? customer['email'] : '';
      if (email === '') return;
      await this.notifications.notify({
        dedupeKey: `payment:confirmed:${payment.ref}`,
        eventType: 'payment_confirmed',
        emailTo: email,
        emailPreference: 'trip',
        data: {
          tripTitle: typeof trip['title'] === 'string' ? trip['title'] : 'your trip',
          tripRef: payment.trip_ref,
        },
      });
    } catch {
      console.warn(
        JSON.stringify({
          level: 'warn',
          scope: 'tourist-notifications',
          eventType: 'payment_confirmed',
          outcome: 'lookup_failed',
        }),
      );
    }
  }

  /** Rechecks a pending payment and returns its current hosted checkout link, if any. */
  async getPaymentStatus(paymentRef: string): Promise<CreatePaymentOutput> {
    const row = await this.replica.getRow('payments', paymentRef);
    if (row === null) throw ApiError.notFound('Payment not found.');
    const storedPayment = parseRow('payments', row);
    const result =
      storedPayment.status === 'pending' && storedPayment.provider === 'simulator'
        ? { status: 'pending' as const, payment: storedPayment }
        : await this.confirmPayment({ paymentRef });
    if (result.payment === null) throw ApiError.notFound('Payment not found.');
    const payment = result.payment;
    let checkoutUrl: string | null = null;
    if (result.status === 'pending' && payment.provider_tx_ref !== null) {
      const provider = this.providerFor(payment);
      checkoutUrl = (await provider.getCheckoutUrl?.(payment.provider_tx_ref)) ?? null;
    }
    return {
      paymentRef: payment.ref,
      status: result.status,
      amountCents: payment.amount_usd as Cents,
      method: payment.method,
      provider: payment.provider as ProviderName,
      checkoutUrl,
      simulated: payment.provider === 'simulator',
    };
  }

  /** Records a failed payment (provider said no, or verification did not match). */
  async markFailed(payment: PaymentRow, reason: string | null): Promise<void> {
    await this.updatePayment(payment, { status: 'failed' });
    await this.events.emitForTrip({
      type: 'payment_updated',
      tripRef: payment.trip_ref,
      data: {
        tripRef: payment.trip_ref,
        paymentRef: payment.ref,
        status: 'failed',
        amountCents: payment.amount_usd as Cents,
        method: payment.method,
        provider: payment.provider,
      },
    });
    await this.events.notifyTourist({
      tripRef: payment.trip_ref,
      level: 'warning',
      title: 'Payment not completed',
      body:
        reason === null
          ? 'The payment did not go through. You can try again.'
          : `The payment did not go through: ${reason}`,
    });
  }

  /**
   * Handles a Flutterwave webhook body. The route has already checked the `verif-hash` header;
   * this method re-verifies the transaction server-side and only then marks the payment paid.
   */
  async handleFlutterwaveWebhook(payload: {
    event: string;
    data: {
      id: number | string;
      tx_ref: string;
      flw_ref?: string | undefined;
      amount: number;
      currency: string;
      status: string;
    };
  }): Promise<{ status: 'ok'; outcome: 'confirmed' | 'ignored' | 'unknown_payment' }> {
    const paymentRef = payload.data.tx_ref;
    const row = await this.replica.getRow('payments', paymentRef);
    if (row === null) return { status: 'ok', outcome: 'unknown_payment' };
    const payment = parseRow('payments', row);

    if (payload.data.status !== 'successful') {
      await this.markFailed(payment, `Flutterwave reported "${payload.data.status}".`);
      return { status: 'ok', outcome: 'ignored' };
    }
    if (payment.status === 'succeeded') {
      return { status: 'ok', outcome: 'ignored' };
    }

    const result = await this.confirmPayment({
      paymentRef,
      providerTxRef: String(payload.data.id),
    });
    return { status: 'ok', outcome: result.status === 'succeeded' ? 'confirmed' : 'ignored' };
  }

  /**
   * Webhook signature check, delegated to the Flutterwave adapter rather than to whichever
   * provider charges tourists: the `verif-hash` header is a Flutterwave contract, and a
   * deployment running the simulator must still accept (and verify) a webhook for a payment
   * that was started in `flutterwave` mode.
   */
  verifyWebhookSignature(presented: string | null): { ok: boolean; reason: string | null } {
    if (this.webhookVerifier === null) {
      return { ok: false, reason: 'FLW_WEBHOOK_HASH is not configured on this deployment.' };
    }
    return this.webhookVerifier.verifyWebhookSignature(presented);
  }

  /* ----------------------------------------------------------------------- */
  /* Internals                                                               */
  /* ----------------------------------------------------------------------- */

  private async verify(
    payment: PaymentRow,
    input: { providerTxRef?: string | undefined; trusted?: boolean },
  ): Promise<VerificationResult> {
    if (input.trusted === true) {
      return {
        ok: true,
        status: 'succeeded',
        reason: null,
        amountCents: payment.amount_usd as Cents,
        currency: 'USD',
        txRef: payment.ref,
        providerTxRef: payment.provider_tx_ref,
      };
    }
    if (payment.provider_tx_ref === null) {
      return {
        ok: false,
        status: 'pending',
        reason: 'The provider has not returned a checkout reference yet.',
        amountCents: null,
        currency: null,
        txRef: payment.ref,
        providerTxRef: null,
      };
    }
    const reference = input.providerTxRef ?? payment.provider_tx_ref ?? payment.ref;
    return this.providerFor(payment).verify({
      providerTxRef: reference,
      txRef: payment.ref,
      expectedAmountCents: payment.amount_usd as Cents,
      expectedCurrency: 'USD',
    });
  }

  private async updatePayment(
    payment: PaymentRow,
    patch: { status: PaymentRow['status']; providerTxRef?: string | null },
  ): Promise<PaymentRow> {
    const updated: PaymentRow = {
      ...payment,
      status: patch.status,
      provider_tx_ref:
        patch.providerTxRef === undefined ? payment.provider_tx_ref : patch.providerTxRef,
      updated_at: nowIso(),
    };
    await this.replica.append('payments', updated as unknown as Record<string, unknown>, {
      syncState: 'pending',
    });
    return updated;
  }

  /** Marks the invoice paid; a partially paid invoice stays open for the remainder. */
  private async settleInvoice(payment: PaymentRow): Promise<void> {
    const row = await this.replica.getRow('invoices', payment.invoice_ref);
    if (row === null) return;
    const invoice = parseRow('invoices', row);
    const paidCents = await this.paidTotal(invoice.ref);
    const status = paidCents >= invoice.amount_usd ? 'paid' : 'partially_paid';
    const updated: InvoiceRow = { ...invoice, status, updated_at: nowIso() };
    await this.replica.append('invoices', updated as unknown as Record<string, unknown>, {
      syncState: 'pending',
    });
  }

  /** Sum of succeeded payments of one invoice, in cents. */
  private async paidTotal(invoiceRef: string): Promise<number> {
    const rows = await this.replica.rows('payments', { filter: { invoice_ref: invoiceRef } });
    let total = 0;
    for (const payment of parseRows('payments', rows)) {
      if (payment.status !== 'succeeded') continue;
      total += payment.amount_usd;
    }
    return total;
  }

  /** Moves the trip to `confirmed` and announces it. */
  private async confirmTrip(tripRef: string, now: string): Promise<void> {
    const row = await this.replica.getRow('trips', tripRef);
    if (row === null) return;
    const trip = parseRow('trips', row);
    if (trip.status === 'confirmed' || trip.status === 'in_progress') return;
    const updated: TripRow = { ...trip, status: 'confirmed', updated_at: now };
    await this.replica.append('trips', updated as unknown as Record<string, unknown>, {
      syncState: 'pending',
    });
    await this.events.emitForTrip({
      type: 'trip_updated',
      tripRef,
      data: { tripRef, status: 'confirmed', changedFields: ['status'] },
    });
    await this.events.notifyTourist({
      tripRef,
      level: 'info',
      title: 'Trip confirmed',
      body: 'Your deposit is in. We are now booking your hotels, permits and driver.',
    });
  }

  private providerFor(payment: PaymentRow): PaymentProvider {
    if (payment.provider === 'saspay') {
      if (this.config.saspay === null) {
        throw new ApiError(
          'upstream_error',
          'SASPAY_API_KEY is not configured on this deployment.',
        );
      }
      return new SasPayPaymentProvider(this.config.saspay);
    }
    if (payment.provider === 'flutterwave') {
      if (this.config.flutterwave === null) {
        throw new ApiError('upstream_error', 'Flutterwave credentials are not configured.');
      }
      return new FlutterwavePaymentProvider(this.config.flutterwave);
    }
    if (payment.provider === 'simulator') return new SimulatorPaymentProvider();
    throw ApiError.conflict('This payment method cannot be verified automatically.');
  }

  private redirectUrl(paymentRef: string): string | undefined {
    const base = this.config.publicAppOrigin;
    if (base === null) return undefined;
    try {
      const url = new URL('/pay', base);
      url.searchParams.set('paymentRef', paymentRef);
      return url.toString();
    } catch {
      return undefined;
    }
  }
}

/** Selects the provider from `PAYMENT_PROVIDER`, falling back to the simulator when unconfigured. */
export function buildProvider(config: Config): PaymentProvider {
  if (config.paymentProvider === 'saspay') {
    if (config.saspay === null) return new UnconfiguredSasPayProvider();
    return new SasPayPaymentProvider(config.saspay);
  }
  if (config.paymentProvider === 'flutterwave') {
    if (config.flutterwave === null) {
      // A misconfigured deployment must not break the demo: the simulator is the documented
      // default and fallback (R13).
      return new SimulatorPaymentProvider();
    }
    return new FlutterwavePaymentProvider(config.flutterwave);
  }
  return new SimulatorPaymentProvider();
}

/** Fail closed: a missing SasPay key must never fall back to simulated successful payments. */
class UnconfiguredSasPayProvider implements PaymentProvider {
  readonly name = 'saspay' as const;
  readonly simulated = false;

  async createCharge(): Promise<ChargeResult> {
    throw new ApiError('upstream_error', 'SASPAY_API_KEY is not configured on this deployment.');
  }

  async verify(): Promise<VerificationResult> {
    return {
      ok: false,
      status: 'pending',
      reason: 'SASPAY_API_KEY is not configured on this deployment.',
      amountCents: null,
      currency: null,
      txRef: null,
      providerTxRef: null,
    };
  }

  verifyWebhookSignature(): { readonly ok: boolean; readonly reason: string | null } {
    return { ok: false, reason: 'SASPAY_API_KEY is not configured on this deployment.' };
  }
}

/**
 * Builds the verifier used for the inbound Flutterwave webhook.
 *
 * This is intentionally *not* `buildProvider`: the webhook is a Flutterwave endpoint whatever
 * `PAYMENT_PROVIDER` says (prompt.md §11 lists it unconditionally), and `FLW_WEBHOOK_HASH` is
 * exactly the secret that proves the call comes from Flutterwave. When the hash is missing the
 * verifier is `null`, so the route refuses every call instead of silently accepting one.
 */
export function buildWebhookVerifier(config: Config): PaymentProvider | null {
  if (config.flutterwave === null) return null;
  return new FlutterwavePaymentProvider(config.flutterwave);
}

/** Re-exported so the route can schedule a simulator confirmation without knowing the class. */
export { SIMULATED_CONFIRM_DELAY_MS };

/** Helper: a booking hold for the demo pipeline (Phase 1 stub, replaced by the Booker agent). */
export type BookingDraft = Omit<BookingRow, 'ref' | 'created_at' | 'updated_at' | 'source'>;

/** Helper: due date for a fresh invoice. */
export function defaultDueDate(): string {
  return addDaysToDate(kigaliDateOf(), 7);
}

/** Helper type re-export so route files import one module for payment shapes. */
export type { EventPayloadOf, QuoteRow };
