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
  asCents,
  type BookingRow,
  type Cents,
  type EventPayloadOf,
  type InvoiceRow,
  newRawRef,
  PAYMENT_AMOUNT_MINOR_MAX,
  PAYMENT_AMOUNT_MINOR_MIN,
  type PaymentIntentResponse,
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
import type { OperationsService } from '../services/operations';
import type { ReplicaClient } from '../services/replica-client';
import type { WalletService } from '../services/wallet';
import { FlutterwavePaymentProvider } from './flutterwave';
import type { ChargeResult, PaymentProvider, ProviderName, VerificationResult } from './provider';
import { SasPayPaymentProvider, verifySasPayWebhookSignature } from './saspay';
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

export interface CreatePaymentIntentInput {
  readonly accountRef: string;
  readonly idempotencyKey: string;
  readonly purpose?: 'payin' | 'wallet_top_up' | undefined;
  readonly amountMinor: number;
  readonly currency: 'USD' | 'RWF';
  readonly method: 'momo' | 'card';
  readonly phone?: string | undefined;
  readonly reference?: string | undefined;
  readonly customer: { name: string; email: string };
}

interface StandalonePaymentRow {
  payment_ref: string;
  account_ref: string;
  purpose: 'payin' | 'wallet_top_up';
  idempotency_key: string;
  request_fingerprint: string;
  amount_minor: number;
  currency: 'USD' | 'RWF';
  method: 'momo' | 'card';
  reference: string | null;
  provider: 'flutterwave' | 'saspay';
  provider_tx_ref: string | null;
  checkout_url: string | null;
  status: 'pending' | 'succeeded' | 'failed';
  created_at: string;
  updated_at: string;
}

export class PaymentService {
  private readonly replica: ReplicaClient;
  private readonly events: EventPublisher;
  private readonly config: Config;
  private readonly provider: PaymentProvider;
  private readonly orchestrator: OrchestratorClient;
  private readonly notifications: NotificationService | null;
  private readonly operations: OperationsService | null;
  private readonly wallet: WalletService | null;
  private readonly authDb: D1Database | null;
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
    operations?: OperationsService | null;
    wallet?: WalletService | null;
    authDb?: D1Database | null;
  }) {
    this.replica = deps.replica;
    this.events = deps.events;
    this.config = deps.config;
    this.orchestrator = deps.orchestrator;
    this.notifications = deps.notifications ?? null;
    this.operations = deps.operations ?? null;
    this.wallet = deps.wallet ?? null;
    this.authDb = deps.authDb ?? null;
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
    const quoteRow = await this.replica.getRow('quotes', input.invoice.quote_ref);
    if (
      quoteRow === null ||
      input.invoice.trip_ref !== input.trip.ref ||
      input.invoice.amount_usd !== parseRow('quotes', quoteRow).total_usd ||
      this.operations === null ||
      !(await this.operations.isQuoteVerified(input.invoice.quote_ref))
    ) {
      throw ApiError.conflict(
        'Payment is unavailable until the complete quote has verified supplier prices and availability.',
      );
    }
    if (this.provider.simulated && (!this.config.demoMode || this.config.isProduction)) {
      throw new ApiError(
        'upstream_error',
        'Simulated payments are disabled for Premium travel. Configure SasPay or another live provider.',
      );
    }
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
        idempotencyKey: paymentRef,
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

  /** Starts an account-owned hosted pay-in or wallet top-up, independent of trips and invoices. */
  async createPaymentIntent(input: CreatePaymentIntentInput): Promise<PaymentIntentResponse> {
    const db = this.requireAuthDb();
    if (this.provider.name === 'simulator' || this.provider.simulated) {
      throw new ApiError(
        'upstream_error',
        'A real payment provider must be configured before starting a hosted payment.',
      );
    }
    if (this.provider.name !== 'saspay' && this.provider.name !== 'flutterwave') {
      throw new ApiError(
        'upstream_error',
        'The configured provider does not support hosted pay-ins.',
      );
    }
    if (this.provider.name === 'saspay' && this.config.saspay === null) {
      throw new ApiError('upstream_error', 'SASPAY_API_KEY is not configured on this deployment.');
    }
    if (this.provider.name === 'flutterwave' && this.config.flutterwave === null) {
      throw new ApiError('upstream_error', 'Flutterwave credentials are not configured.');
    }
    if (
      !Number.isSafeInteger(input.amountMinor) ||
      input.amountMinor < PAYMENT_AMOUNT_MINOR_MIN ||
      input.amountMinor > PAYMENT_AMOUNT_MINOR_MAX ||
      (input.method === 'card' && input.currency !== 'USD') ||
      (input.method === 'momo' && input.currency !== 'RWF') ||
      (input.currency === 'RWF' && input.amountMinor % 100 !== 0) ||
      (input.method === 'momo' && input.phone === undefined) ||
      (input.purpose === 'wallet_top_up' &&
        (input.currency !== 'USD' || input.method !== 'card' || input.phone !== undefined))
    ) {
      throw ApiError.badRequest('The amount, currency, method, or phone number is invalid.');
    }
    if (this.config.publicAppOrigin === null) {
      throw new ApiError(
        'upstream_error',
        'PUBLIC_APP_ORIGIN must be configured before starting hosted checkout.',
      );
    }

    const purpose = input.purpose ?? 'payin';
    const reference = input.reference?.trim() || null;
    const fingerprint = await paymentIntentFingerprint({
      amountMinor: input.amountMinor,
      currency: input.currency,
      method: input.method,
      purpose,
      phone: input.phone ?? null,
      reference,
    });
    const existing = await db
      .prepare(
        `SELECT * FROM standalone_payment_intents
         WHERE account_ref = ? AND idempotency_key = ? LIMIT 1`,
      )
      .bind(input.accountRef, input.idempotencyKey)
      .first<StandalonePaymentRow>();
    if (existing !== null) {
      if (existing.request_fingerprint !== fingerprint) {
        throw ApiError.conflict('This idempotency key was already used for a different payment.');
      }
      // Reusing the same payment reference is safe because SasPay receives it as Idempotency-Key.
      if (
        existing.purpose === 'wallet_top_up' &&
        existing.provider === 'saspay' &&
        existing.status === 'pending' &&
        existing.provider_tx_ref === null
      ) {
        return this.startPaymentIntentCharge(existing, input);
      }
      return this.paymentIntentResponse(existing);
    }

    const paymentRef = newRawRef('pay');
    const now = nowIso();
    await db
      .prepare(
        `INSERT INTO standalone_payment_intents (
          payment_ref, account_ref, purpose, idempotency_key, request_fingerprint, amount_minor,
          currency, method, reference, provider, provider_tx_ref, checkout_url, status,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'pending', ?, ?)
        ON CONFLICT(account_ref, idempotency_key) DO NOTHING`,
      )
      .bind(
        paymentRef,
        input.accountRef,
        purpose,
        input.idempotencyKey,
        fingerprint,
        input.amountMinor,
        input.currency,
        input.method,
        reference,
        this.provider.name,
        now,
        now,
      )
      .run();

    const reserved = await db
      .prepare(
        `SELECT * FROM standalone_payment_intents
         WHERE account_ref = ? AND idempotency_key = ? LIMIT 1`,
      )
      .bind(input.accountRef, input.idempotencyKey)
      .first<StandalonePaymentRow>();
    if (reserved === null) {
      throw new ApiError('internal_error', 'The payment reservation could not be read.');
    }
    if (reserved.payment_ref !== paymentRef) {
      if (reserved.request_fingerprint !== fingerprint) {
        throw ApiError.conflict('This idempotency key was already used for a different payment.');
      }
      return this.paymentIntentResponse(reserved);
    }

    return this.startPaymentIntentCharge(reserved, input);
  }

  private async startPaymentIntentCharge(
    row: StandalonePaymentRow,
    input: CreatePaymentIntentInput,
  ): Promise<PaymentIntentResponse> {
    let charge: ChargeResult;
    try {
      charge = await this.providerForName(row.provider).createCharge({
        paymentRef: row.payment_ref,
        idempotencyKey: row.payment_ref,
        amountCents: asCents(row.amount_minor),
        method: row.method,
        currency: row.currency,
        customer: {
          name: input.customer.name,
          email: input.customer.email,
          ...(input.phone === undefined ? {} : { phone: input.phone }),
        },
        ...(row.method === 'momo' ? { country: 'RW' } : {}),
        paymentOptions: row.method === 'card' ? 'card' : 'mobilemoneyrwanda',
        description:
          row.reference === null
            ? row.purpose === 'wallet_top_up'
              ? 'SafariOS Wallet Top-up'
              : 'SafariOS International Payin'
            : `SafariOS Payin — ${row.reference}`,
        redirectUrl: this.redirectUrl(row.payment_ref, row.purpose),
      });
    } catch (error) {
      // Keep ambiguous SasPay top-up attempts pending so the same persisted provider key can
      // safely replay the create request. Never mint a new payment reference for this attempt.
      if (!(row.purpose === 'wallet_top_up' && row.provider === 'saspay')) {
        await this.updatePaymentIntent(row, { status: 'failed' });
      }
      throw error instanceof ApiError
        ? error
        : new ApiError('payment_failed', 'The payment provider could not start the checkout.');
    }

    const checkoutUrl = this.validStandaloneCheckoutUrl(charge.provider, charge.checkoutUrl);
    if (charge.simulated || checkoutUrl === null || charge.provider !== row.provider) {
      if (!(row.purpose === 'wallet_top_up' && row.provider === 'saspay')) {
        await this.updatePaymentIntent(row, { status: 'failed' });
      }
      throw new ApiError(
        'upstream_error',
        'The payment provider did not return a valid hosted checkout.',
      );
    }
    const updated = await this.updatePaymentIntent(row, {
      provider: charge.provider,
      providerTxRef: charge.providerTxRef,
      checkoutUrl,
      status: 'pending',
    });
    return this.paymentIntentResponse(updated);
  }

  /** Rechecks provider state for an account-owned standalone payment. */
  async getPaymentIntentStatus(
    accountRef: string,
    paymentRef: string,
  ): Promise<PaymentIntentResponse> {
    let row = await this.findPaymentIntent(accountRef, paymentRef);
    if (row === null) throw ApiError.notFound('Payment not found.');
    if (row.status === 'pending' && row.provider_tx_ref !== null) {
      row = await this.confirmPaymentIntent(row);
    }
    if (row.status === 'succeeded') await this.ensureWalletTopUpCredited(row);
    return this.paymentIntentResponse(row);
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
    await this.markAwaitingSuppliers(payment, now);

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
    if (row === null) {
      const intent = await this.findPaymentIntentByRef(paymentRef);
      if (intent === null) return { status: 'ok', outcome: 'unknown_payment' };
      if (intent.provider !== 'flutterwave') {
        return { status: 'ok', outcome: 'ignored' };
      }
      if (intent.status === 'succeeded') {
        await this.ensureWalletTopUpCredited(intent);
        return { status: 'ok', outcome: 'confirmed' };
      }
      if (intent.status !== 'pending') return { status: 'ok', outcome: 'ignored' };
      if (payload.data.status !== 'successful') {
        await this.updatePaymentIntent(intent, { status: 'failed' });
        return { status: 'ok', outcome: 'ignored' };
      }
      const confirmed = await this.confirmPaymentIntent(intent, String(payload.data.id));
      return {
        status: 'ok',
        outcome: confirmed.status === 'succeeded' ? 'confirmed' : 'ignored',
      };
    }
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

  async verifySasPayWebhook(input: {
    readonly rawBody: string;
    readonly signature: string | null;
    readonly timestamp: string | null;
  }): Promise<{ readonly ok: boolean; readonly reason: string | null }> {
    return verifySasPayWebhookSignature({
      rawBody: input.rawBody,
      signature: input.signature,
      timestamp: input.timestamp,
      secret: this.config.saspay?.webhookSecret,
    });
  }

  async handleSasPayWebhook(payload: {
    readonly event: string;
    readonly data: Record<string, unknown>;
  }): Promise<{ status: 'ok'; outcome: 'confirmed' | 'ignored' | 'unknown_payment' }> {
    if (payload.event === 'webhook.test' || payload.event === 'transaction.created') {
      return { status: 'ok', outcome: 'ignored' };
    }
    if (
      payload.event !== 'transaction.success' &&
      payload.event !== 'transaction.failed' &&
      payload.event !== 'transaction.cancelled'
    ) {
      return { status: 'ok', outcome: 'ignored' };
    }

    const data = payload.data;
    const rawMeta = data['metadata'];
    const metadataPaymentRef =
      typeof rawMeta === 'object' &&
      rawMeta !== null &&
      !Array.isArray(rawMeta) &&
      typeof (rawMeta as Record<string, unknown>)['safarios_payment_ref'] === 'string'
        ? ((rawMeta as Record<string, unknown>)['safarios_payment_ref'] as string)
        : null;
    const checkoutSessionId =
      typeof data['checkout_session'] === 'string' ? data['checkout_session'] : null;

    if (metadataPaymentRef !== null) {
      const row = await this.replica.getRow('payments', metadataPaymentRef);
      if (row !== null) {
        const payment = parseRow('payments', row);
        if (payment.provider !== 'saspay') return { status: 'ok', outcome: 'ignored' };
        if (payment.status === 'succeeded') return { status: 'ok', outcome: 'confirmed' };
        if (payment.status !== 'pending') return { status: 'ok', outcome: 'ignored' };
        const result = await this.confirmPayment({ paymentRef: payment.ref });
        return {
          status: 'ok',
          outcome: result.status === 'succeeded' ? 'confirmed' : 'ignored',
        };
      }
    }

    let intent =
      metadataPaymentRef !== null ? await this.findPaymentIntentByRef(metadataPaymentRef) : null;
    if (intent === null && checkoutSessionId !== null) {
      intent = await this.findPaymentIntentByProviderTxRef('saspay', checkoutSessionId);
    }
    if (intent === null) return { status: 'ok', outcome: 'unknown_payment' };
    if (intent.provider !== 'saspay') return { status: 'ok', outcome: 'ignored' };
    if (intent.status === 'succeeded') {
      await this.ensureWalletTopUpCredited(intent);
      return { status: 'ok', outcome: 'confirmed' };
    }
    if (intent.status !== 'pending' || intent.provider_tx_ref === null) {
      return { status: 'ok', outcome: 'ignored' };
    }
    const confirmed = await this.confirmPaymentIntent(intent);
    return {
      status: 'ok',
      outcome: confirmed.status === 'succeeded' ? 'confirmed' : 'ignored',
    };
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

  /**
   * Records the full Premium payment and places the trip in `awaiting_supplier_confirmation`.
   * A trip NEVER jumps directly to `confirmed` on payment alone — only verified supplier
   * agreements recorded by an operator move bookings and the trip to `confirmed`.
   */
  private async markAwaitingSuppliers(payment: PaymentRow, now: string): Promise<void> {
    if (this.operations !== null) {
      await this.operations.markFullPaymentAwaitingSuppliers(payment.trip_ref, now);
    }
    if (this.wallet !== null && this.authDb !== null) {
      try {
        const trip = await this.replica.getRow('trips', payment.trip_ref);
        const customer =
          trip !== null && typeof trip['customer_ref'] === 'string'
            ? await this.replica.getRow('customers', trip['customer_ref'])
            : null;
        const email =
          typeof customer?.['email'] === 'string' ? customer['email'].trim().toLowerCase() : null;
        if (email !== null && email !== '') {
          const acc = await this.authDb
            .prepare('SELECT account_ref FROM tourist_accounts WHERE email_normalized = ? LIMIT 1')
            .bind(email)
            .first<{ account_ref: string }>();
          if (acc !== null) {
            await this.wallet.recordClientPaymentLedger({
              accountRef: acc.account_ref,
              tripRef: payment.trip_ref,
              paymentRef: payment.ref,
              amountCents: payment.amount_usd as Cents,
              description: `Premium full payment (${payment.method})`,
            });
          }
        }
      } catch {
        // Ledger enrichment must never block payment settlement.
      }
    }
    const row = await this.replica.getRow('trips', payment.trip_ref);
    if (row === null) return;
    const trip = parseRow('trips', row);
    await this.events.emitForTrip({
      type: 'trip_updated',
      tripRef: payment.trip_ref,
      data: { tripRef: payment.trip_ref, status: trip.status, changedFields: ['payments'] },
    });
    await this.events.notifyTourist({
      tripRef: payment.trip_ref,
      level: 'info',
      title: 'Full payment received — preparation is open',
      body: 'Your full Premium payment is recorded. Travel preparation is now open while an operator confirms each supplier; bookings are not marked confirmed until written supplier evidence is recorded.',
    });
  }

  private requireAuthDb(): D1Database {
    if (this.authDb === null) {
      throw new ApiError('internal_error', 'The payment database is not configured.');
    }
    return this.authDb;
  }

  private async findPaymentIntent(
    accountRef: string,
    paymentRef: string,
  ): Promise<StandalonePaymentRow | null> {
    return this.requireAuthDb()
      .prepare(
        `SELECT * FROM standalone_payment_intents
         WHERE account_ref = ? AND payment_ref = ? LIMIT 1`,
      )
      .bind(accountRef, paymentRef)
      .first<StandalonePaymentRow>();
  }

  private async findPaymentIntentByRef(paymentRef: string): Promise<StandalonePaymentRow | null> {
    try {
      return await this.requireAuthDb()
        .prepare('SELECT * FROM standalone_payment_intents WHERE payment_ref = ? LIMIT 1')
        .bind(paymentRef)
        .first<StandalonePaymentRow>();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('no such table:')) return null;
      throw error;
    }
  }

  private async findPaymentIntentByProviderTxRef(
    provider: StandalonePaymentRow['provider'],
    providerTxRef: string,
  ): Promise<StandalonePaymentRow | null> {
    try {
      return await this.requireAuthDb()
        .prepare(
          `SELECT * FROM standalone_payment_intents
           WHERE provider = ? AND provider_tx_ref = ? LIMIT 1`,
        )
        .bind(provider, providerTxRef)
        .first<StandalonePaymentRow>();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('no such table:')) return null;
      throw error;
    }
  }

  private paymentIntentResponse(row: StandalonePaymentRow): PaymentIntentResponse {
    return {
      paymentRef: row.payment_ref,
      status: row.status,
      purpose: row.purpose,
      amountMinor: row.amount_minor,
      currency: row.currency,
      method: row.method,
      provider: row.provider,
      checkoutUrl: row.status === 'pending' ? row.checkout_url : null,
    };
  }

  private async updatePaymentIntent(
    row: StandalonePaymentRow,
    patch: {
      status: StandalonePaymentRow['status'];
      provider?: StandalonePaymentRow['provider'];
      providerTxRef?: string | null;
      checkoutUrl?: string | null;
    },
  ): Promise<StandalonePaymentRow> {
    const updated: StandalonePaymentRow = {
      ...row,
      status: patch.status,
      ...(patch.provider === undefined ? {} : { provider: patch.provider }),
      ...(patch.providerTxRef === undefined ? {} : { provider_tx_ref: patch.providerTxRef }),
      ...(patch.checkoutUrl === undefined ? {} : { checkout_url: patch.checkoutUrl }),
      updated_at: nowIso(),
    };
    await this.requireAuthDb()
      .prepare(
        `UPDATE standalone_payment_intents
         SET provider = ?, provider_tx_ref = ?, checkout_url = ?, status = ?, updated_at = ?
         WHERE payment_ref = ? AND status = 'pending'`,
      )
      .bind(
        updated.provider,
        updated.provider_tx_ref,
        updated.checkout_url,
        updated.status,
        updated.updated_at,
        updated.payment_ref,
      )
      .run();
    const saved = await this.findPaymentIntentByRef(updated.payment_ref);
    if (saved === null) {
      throw new ApiError('internal_error', 'The payment status could not be read after update.');
    }
    return saved;
  }

  private async confirmPaymentIntent(
    row: StandalonePaymentRow,
    providerTxRef?: string,
  ): Promise<StandalonePaymentRow> {
    if (row.status === 'succeeded') {
      await this.ensureWalletTopUpCredited(row);
      return row;
    }
    if (row.status !== 'pending' || row.provider_tx_ref === null) return row;
    const verification = await this.providerForName(row.provider).verify({
      providerTxRef: providerTxRef ?? row.provider_tx_ref,
      txRef: row.payment_ref,
      expectedAmountCents: asCents(row.amount_minor),
      expectedCurrency: row.currency,
    });
    if (verification.status === 'pending') return row;
    if (!verification.ok || verification.status !== 'succeeded') {
      return this.updatePaymentIntent(row, { status: 'failed', checkoutUrl: null });
    }
    if (
      row.purpose === 'wallet_top_up' &&
      (verification.txRef !== row.payment_ref ||
        verification.currency?.toUpperCase() !== row.currency ||
        verification.amountCents === null ||
        verification.amountCents < row.amount_minor)
    ) {
      return this.updatePaymentIntent(row, { status: 'failed', checkoutUrl: null });
    }
    const confirmed = await this.updatePaymentIntent(row, {
      status: 'succeeded',
      providerTxRef: verification.providerTxRef ?? row.provider_tx_ref,
      checkoutUrl: null,
    });
    if (confirmed.status === 'succeeded') await this.ensureWalletTopUpCredited(confirmed);
    return confirmed;
  }

  private async ensureWalletTopUpCredited(row: StandalonePaymentRow): Promise<void> {
    if (row.purpose !== 'wallet_top_up' || row.status !== 'succeeded') return;
    if (this.wallet === null) {
      throw new ApiError('internal_error', 'The wallet ledger is not configured.');
    }
    await this.wallet.creditClientPayment({
      accountRef: row.account_ref,
      paymentRef: row.payment_ref,
      amountCents: asCents(row.amount_minor),
      description: `Verified wallet top-up via ${row.provider}.`,
    });
  }

  private validStandaloneCheckoutUrl(provider: ProviderName, value: string | null): string | null {
    if (value === null) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:') return null;
      if (provider === 'flutterwave') {
        return url.hostname === 'checkout.flutterwave.com' ? url.toString() : null;
      }
      if (provider === 'saspay') {
        const sandbox = this.config.saspay?.apiKey.startsWith('sk_test_') ?? false;
        const allowedHosts = sandbox
          ? new Set(['pay.saspay.me', 'sandbox-checkout.saspay.me', 'sandbox-pay.saspay.me'])
          : new Set(['pay.saspay.me']);
        return allowedHosts.has(url.hostname) ? url.toString() : null;
      }
      return null;
    } catch {
      return null;
    }
  }

  private providerFor(payment: PaymentRow): PaymentProvider {
    return this.providerForName(payment.provider as ProviderName);
  }

  private providerForName(provider: ProviderName): PaymentProvider {
    const saspayConfig = this.config.saspay;
    if (provider === 'saspay' && saspayConfig === null) {
      throw new ApiError('upstream_error', 'SASPAY_API_KEY is not configured on this deployment.');
    }
    const flutterwaveConfig = this.config.flutterwave;
    if (provider === 'flutterwave' && flutterwaveConfig === null) {
      throw new ApiError('upstream_error', 'Flutterwave credentials are not configured.');
    }
    if (provider === this.provider.name) return this.provider;
    if (provider === 'saspay') {
      if (saspayConfig === null) throw new ApiError('upstream_error', 'SasPay is not configured.');
      return new SasPayPaymentProvider(saspayConfig);
    }
    if (provider === 'flutterwave') {
      if (flutterwaveConfig === null) {
        throw new ApiError('upstream_error', 'Flutterwave credentials are not configured.');
      }
      return new FlutterwavePaymentProvider(flutterwaveConfig);
    }
    if (provider === 'simulator') return new SimulatorPaymentProvider();
    throw ApiError.conflict('This payment method cannot be verified automatically.');
  }

  private redirectUrl(
    paymentRef: string,
    purpose: 'payin' | 'wallet_top_up' = 'payin',
  ): string | undefined {
    const base = this.config.publicAppOrigin;
    if (base === null) return undefined;
    try {
      // `/deposit` remains trip-bound; account-owned top-ups return to the wallet.
      const url = new URL(purpose === 'wallet_top_up' ? '/wallet' : '/deposit', base);
      url.searchParams.set('paymentRef', paymentRef);
      return url.toString();
    } catch {
      return undefined;
    }
  }
}

async function paymentIntentFingerprint(input: {
  amountMinor: number;
  currency: 'USD' | 'RWF';
  method: 'momo' | 'card';
  purpose: 'payin' | 'wallet_top_up';
  phone: string | null;
  reference: string | null;
}): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify(input)),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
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
