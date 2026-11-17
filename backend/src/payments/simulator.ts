/**
 * Simulator payment provider — the default, and the demo's insurance policy (R13).
 *
 * It needs no external service: a charge is created instantly with a fake provider reference,
 * verification always reports the amount we asked for, and the caller schedules the
 * `payment.succeeded` path a few seconds later through `SIMULATED_CONFIRM_DELAY_MS`.
 *
 * Nothing here invents money: the amount is echoed from the request, never recomputed.
 */
import type { Cents } from '@safarios/shared';
import type { ChargeRequest, ChargeResult, PaymentProvider, VerificationResult } from './provider';

/** How long the simulator pretends the tourist is on the Mobile Money prompt. */
export const SIMULATED_CONFIRM_DELAY_MS = 3000;

export class SimulatorPaymentProvider implements PaymentProvider {
  readonly name = 'simulator' as const;
  readonly simulated = true;

  private readonly delayMs: number;

  constructor(options: { delayMs?: number } = {}) {
    this.delayMs = options.delayMs ?? SIMULATED_CONFIRM_DELAY_MS;
  }

  /** Delay before the simulated confirmation fires, exposed so tests can wait exactly. */
  get confirmDelayMs(): number {
    return this.delayMs;
  }

  async createCharge(request: ChargeRequest): Promise<ChargeResult> {
    return {
      provider: 'simulator',
      providerTxRef: `sim-${request.paymentRef}`,
      checkoutUrl: null,
      simulated: true,
    };
  }

  async verify(transaction: {
    readonly providerTxRef: string;
    readonly txRef: string;
    readonly expectedAmountCents: Cents;
    readonly expectedCurrency: string;
  }): Promise<VerificationResult> {
    return {
      ok: true,
      status: 'succeeded',
      reason: null,
      amountCents: transaction.expectedAmountCents,
      currency: transaction.expectedCurrency,
      txRef: transaction.txRef,
      providerTxRef: transaction.providerTxRef,
    };
  }

  verifyWebhookSignature(): { readonly ok: boolean; readonly reason: string | null } {
    return { ok: false, reason: 'The simulator provider has no webhook endpoint.' };
  }
}
