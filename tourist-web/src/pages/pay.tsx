/**
 * Pay — the deposit (§B.4).
 *
 * The simulator and hosted-provider paths are both first-class here:
 *
 *  - **simulated** (`simulated: true`): the built-in simulator confirms on its own after a few
 *    seconds. That is the demo path, so it gets a proper waiting state with progress — not an
 *    error, and never a raw provider payload on screen.
 *  - **Hosted checkout** (`simulated: false` with a `checkoutUrl`): card details are entered on the
 *    provider's page, and the page polls the server-verified payment state after the tourist returns.
 *
 * A redirect is not proof of payment. The payment-status endpoint re-verifies with the provider;
 * successful verification settles the invoice and trip on the server.
 */

import type { Cents, CreatePaymentResponse, PaymentMethod, QuoteView } from '@safarios/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { TripError, TripLoading } from '../components/trip-load-fallback';
import {
  Banner,
  Button,
  Card,
  EmptyState,
  Field,
  Pill,
  SectionTitle,
  TextInput,
} from '../components/ui';
import { useCreatePayment, usePaymentStatusQuery, useTripQuery } from '../hooks/use-trip-queries';
import { isApiError } from '../lib/api';
import { money, TRIP_STATUS_LABELS } from '../lib/format';
import { queryKeys } from '../lib/query-keys';
import { useTripSession } from '../lib/trip-session-context';

/** The simulator confirms in a few seconds; poll gently until the trip settles. */
const SETTLE_POLL_MS = 2000;
/** After this, stop automating and tell the tourist what to do; nothing is lost either way. */
const SETTLE_TIMEOUT_MS = 45_000;

type PayMethod = Extract<PaymentMethod, 'momo' | 'card'>;

/**
 * Polls the trip view while a payment is pending, so settlement is noticed even with a dead socket.
 * The socket normally beats it to the news; this is the belt to its braces, and it stops as soon
 * as the trip settles.
 */
function useSettlePolling(pending: boolean, settled: boolean, tripRef: string | null): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!pending || settled || tripRef === null) return;
    const timer = setInterval(() => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.trip(tripRef) });
    }, SETTLE_POLL_MS);
    return () => clearInterval(timer);
  }, [pending, settled, tripRef, queryClient]);
}

/**
 * Which screen the page is on, decided from state rather than a chain of early returns. A pure
 * function so the precedence is explicit and testable: settled beats everything, then a pending
 * payment, then the two "you cannot pay yet" cases, then the form.
 */
type PaymentStage =
  | { stage: 'settled' }
  | { stage: 'pending'; payment: CreatePaymentResponse }
  | { stage: 'no-quote' }
  | { stage: 'not-accepted'; quoteVersion: number }
  | { stage: 'form'; depositCents: Cents; quoteVersion: number; totalCents: Cents };

function resolveStage(input: {
  settled: boolean;
  payment: CreatePaymentResponse | null;
  quote: QuoteView | null;
}): PaymentStage {
  if (input.settled) return { stage: 'settled' };
  if (input.payment !== null) return { stage: 'pending', payment: input.payment };
  const { quote } = input;
  if (quote === null) return { stage: 'no-quote' };
  if (quote.status !== 'accepted') return { stage: 'not-accepted', quoteVersion: quote.version };
  return {
    stage: 'form',
    depositCents: quote.depositCents,
    quoteVersion: quote.version,
    totalCents: quote.totalCents,
  };
}

export function PayPage() {
  const { session } = useTripSession();
  const trip = useTripQuery();
  const createPayment = useCreatePayment();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const returnedPaymentRef = searchParams.get('paymentRef');
  const paymentStatus = usePaymentStatusQuery(returnedPaymentRef);

  const [method, setMethod] = useState<PayMethod>('momo');
  const [phone, setPhone] = useState('');
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [payment, setPayment] = useState<CreatePaymentResponse | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const tripRef = session?.tripRef ?? null;

  const tripStatus = trip.data?.status ?? null;
  const activePayment = paymentStatus.data ?? payment;
  const settled =
    activePayment?.status === 'succeeded' ||
    tripStatus === 'confirmed' ||
    tripStatus === 'in_progress' ||
    tripStatus === 'completed';

  useSettlePolling(activePayment?.status === 'pending', settled, tripRef);

  // A quiet second counter, so "waiting for the network" never looks like a frozen page.
  useEffect(() => {
    if (
      activePayment === null ||
      activePayment.status !== 'pending' ||
      settled ||
      startedAt === null
    ) {
      return;
    }
    const timer = setInterval(() => setElapsed(Date.now() - startedAt), 500);
    return () => clearInterval(timer);
  }, [activePayment, settled, startedAt]);

  if (session === null) {
    return (
      <EmptyState title="No trip on this device yet">
        <p>Describe your trip first — the deposit comes after you have accepted a quote.</p>
        <Link className="font-semibold text-brand underline" to="/trip">
          Describe my trip →
        </Link>
      </EmptyState>
    );
  }

  if (trip.isPending) return <TripLoading label="Loading your deposit…" />;
  if (trip.isError) return <TripError query={trip} title="We could not load the payment page" />;
  if (returnedPaymentRef !== null && paymentStatus.isPending) {
    return <TripLoading label="Checking your payment with SasPay…" />;
  }
  if (returnedPaymentRef !== null && paymentStatus.isError && payment === null) {
    return (
      <Banner tone="warning" title="We could not verify the payment yet">
        No new payment will be started automatically. Refresh this page to ask SasPay for the latest
        status.
      </Banner>
    );
  }

  const quote = trip.data.quote;
  const stage = resolveStage({ settled, payment: activePayment, quote });

  async function handlePay(): Promise<void> {
    setFailure(null);
    setPhoneError(null);
    if (method === 'momo' && phone.trim().length < 6) {
      setPhoneError('Enter the Mobile Money number, including the country code.');
      return;
    }
    const paymentBody =
      method === 'momo'
        ? { method: 'momo' as const, phone: phone.trim() }
        : { method: 'card' as const };
    try {
      const response = await createPayment.mutateAsync(paymentBody);
      setPayment(response);
      setStartedAt(Date.now());
      setElapsed(0);
      navigate(`/pay?paymentRef=${encodeURIComponent(response.paymentRef)}`, { replace: true });
    } catch (error) {
      setFailure(
        isApiError(error)
          ? error.message
          : 'We could not confirm whether checkout started. Check the payment status before trying again.',
      );
    }
  }

  if (stage.stage === 'settled') {
    return (
      <div className="flex flex-col gap-4">
        <Banner tone="success" title="Deposit received — your trip is confirmed">
          Everything is booked. Your driver and guide details are on the trip page.
        </Banner>
        <Card className="flex flex-col gap-3">
          <SectionTitle>{trip.data.title}</SectionTitle>
          <p className="text-sm text-ink-soft">
            {TRIP_STATUS_LABELS[tripStatus ?? ''] ?? tripStatus} · {String(trip.data.pax)}{' '}
            traveller(s)
          </p>
          <Button onClick={() => navigate('/live')}>Open my trip</Button>
        </Card>
      </div>
    );
  }

  if (stage.stage === 'no-quote') {
    return (
      <EmptyState title="Nothing to pay yet">
        <p>Accept your quote first — the deposit is fixed by the quote version you accept.</p>
        <Link className="font-semibold text-brand underline" to="/quote">
          See the quote →
        </Link>
      </EmptyState>
    );
  }

  if (stage.stage === 'not-accepted') {
    return (
      <EmptyState title="Accept the quote before paying">
        <p>
          Quote v{stage.quoteVersion} is not accepted yet. Accepting it holds the price and creates
          the deposit invoice.
        </p>
        <Link className="font-semibold text-brand underline" to="/quote">
          Go to the quote →
        </Link>
      </EmptyState>
    );
  }

  if (stage.stage === 'pending') {
    return (
      <PaymentPending
        payment={stage.payment}
        elapsedMs={elapsed}
        depositCents={stage.payment.amountCents}
        onRetry={() => {
          setPayment(null);
          setStartedAt(null);
          navigate('/pay', { replace: true });
        }}
        timedOut={stage.payment.status === 'pending' && elapsed > SETTLE_TIMEOUT_MS}
      />
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-black tracking-tight">Pay the deposit</h1>
        <p className="text-sm text-ink-soft">
          {trip.data.title} · quote v{stage.quoteVersion}
        </p>
      </header>

      <Card className="flex flex-col gap-1 border-brand/30 bg-brand-soft">
        <p className="text-xs font-semibold uppercase tracking-wide text-brand-strong">Due now</p>
        <p className="text-3xl font-black tabular-nums text-brand-strong">
          {money(stage.depositCents)}
        </p>
        <p className="text-xs text-ink-soft">
          Deposit only. The balance of {money(stage.totalCents)} is due before departure; your
          invoice carries the details.
        </p>
      </Card>

      {failure === null ? null : (
        <Banner tone="error" title="The payment was not started">
          {failure}
        </Banner>
      )}

      <PaymentForm
        depositCents={stage.depositCents}
        method={method}
        onMethodChange={setMethod}
        phone={phone}
        phoneError={phoneError}
        onPhoneChange={(value) => {
          setPhone(value);
          setPhoneError(null);
        }}
        submitting={createPayment.isPending}
        onSubmit={() => void handlePay()}
      />
    </div>
  );
}

/** Method choice, the Mobile Money number, and the submit button. Kept out of the page so the
 * page's branching stays about state, not markup. */
function PaymentForm({
  depositCents,
  method,
  onMethodChange,
  phone,
  phoneError,
  onPhoneChange,
  submitting,
  onSubmit,
}: {
  depositCents: Cents;
  method: PayMethod;
  onMethodChange: (method: PayMethod) => void;
  phone: string;
  phoneError: string | null;
  onPhoneChange: (value: string) => void;
  submitting: boolean;
  onSubmit: () => void;
}) {
  return (
    <Card className="flex flex-col gap-4">
      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-medium">How would you like to pay?</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          <MethodOption
            id="method-momo"
            label="Mobile Money"
            hint="MTN MoMo or Airtel Money"
            checked={method === 'momo'}
            onSelect={() => onMethodChange('momo')}
          />
          <MethodOption
            id="method-card"
            label="Card"
            hint="Visa or Mastercard"
            checked={method === 'card'}
            onSelect={() => onMethodChange('card')}
          />
        </div>
      </fieldset>

      {method === 'momo' ? (
        <Field
          id="momo-phone"
          label="Mobile Money number"
          hint="The number that will receive the payment prompt."
          error={phoneError}
        >
          {({ id, describedBy, invalid }) => (
            <TextInput
              id={id}
              name="phone"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              placeholder="+250 788 000 000"
              value={phone}
              invalid={invalid}
              aria-describedby={describedBy}
              onChange={(event) => onPhoneChange(event.target.value)}
            />
          )}
        </Field>
      ) : (
        <p className="rounded-xl bg-surface-muted p-3 text-sm text-ink-soft">
          You’ll enter your card details only on SasPay’s secure hosted checkout. Safari OS never
          receives or stores your card number or security code.
        </p>
      )}

      <Button busy={submitting} onClick={onSubmit} className="w-full">
        {submitting ? 'Starting the payment…' : `Pay ${money(depositCents)}`}
      </Button>
    </Card>
  );
}

function MethodOption({
  id,
  label,
  hint,
  checked,
  onSelect,
}: {
  id: string;
  label: string;
  hint: string;
  checked: boolean;
  onSelect: () => void;
}) {
  return (
    <label
      htmlFor={id}
      className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 ${
        checked ? 'border-brand bg-brand-soft' : 'border-line bg-surface hover:bg-surface-muted'
      }`}
    >
      <input
        id={id}
        type="radio"
        name="payment-method"
        className="mt-1 size-4 accent-[var(--color-brand)]"
        checked={checked}
        onChange={onSelect}
      />
      <span>
        <span className="block font-semibold">{label}</span>
        <span className="block text-xs text-ink-soft">{hint}</span>
      </span>
    </label>
  );
}

/**
 * Waiting for settlement. The simulator's confirmation is a normal state, so this is a progress
 * screen with a real explanation, not a spinner next to an error.
 */
function PaymentPending({
  payment,
  elapsedMs,
  depositCents,
  timedOut,
  onRetry,
}: {
  payment: CreatePaymentResponse;
  elapsedMs: number;
  depositCents: Cents;
  timedOut: boolean;
  onRetry: () => void;
}) {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const simulated = payment.simulated;
  const failed = payment.status === 'failed';
  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-black tracking-tight">
          {failed ? 'Payment not completed' : 'Confirming your deposit'}
        </h1>
        <p className="text-sm text-ink-soft">
          {money(depositCents)} · {payment.method === 'momo' ? 'Mobile Money' : 'Card'}
        </p>
      </header>

      {failed ? (
        <Banner tone="error" title="SasPay did not confirm this payment">
          Nothing was recorded as paid. You can try another payment method.
        </Banner>
      ) : timedOut ? (
        <Banner tone="warning" title="This is taking longer than usual">
          Your payment is still pending; nothing has been lost. Do not start another payment while
          SasPay is checking this one.
        </Banner>
      ) : (
        <Card className="flex flex-col gap-3" role="status" live="polite">
          <div className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className="size-4 animate-spin rounded-full border-2 border-brand border-t-transparent"
            />
            <p className="font-semibold">
              {simulated ? 'Confirming your payment…' : 'Waiting for the payment provider…'}
            </p>
          </div>
          <p className="text-sm text-ink-soft">
            {simulated
              ? 'This can take a few seconds. Stay on this page — it updates automatically when the deposit is confirmed.'
              : 'Complete the payment on SasPay’s secure page. This page checks the verified payment status automatically.'}
          </p>
          <p className="text-xs tabular-nums text-ink-soft">Waiting {String(seconds)}s…</p>
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-muted">
            <div
              className="h-full rounded-full bg-brand transition-[width] duration-500 ease-out"
              style={{ width: `${String(Math.min(95, Math.round((elapsedMs / 12_000) * 100)))}%` }}
            />
          </div>
        </Card>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <Pill tone={failed ? 'danger' : 'accent'}>
          {failed ? 'Not paid' : 'Pending'} · {payment.paymentRef.slice(0, 12)}…
        </Pill>
        {payment.checkoutUrl === null || failed ? null : (
          <a
            href={payment.checkoutUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex min-h-11 items-center justify-center rounded-xl bg-brand px-4 font-semibold text-white hover:bg-brand-strong"
          >
            Continue to secure checkout
          </a>
        )}
        {failed ? (
          <Button variant="secondary" onClick={onRetry}>
            Try another payment
          </Button>
        ) : null}
        <Link to="/live" className="text-sm font-semibold text-brand underline">
          Go to my trip
        </Link>
      </div>
    </div>
  );
}
