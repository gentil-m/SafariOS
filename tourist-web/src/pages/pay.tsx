/**
 * Pay — the deposit (§B.4).
 *
 * Two payment paths exist in the contract and both are first-class here:
 *
 *  - **simulated** (`simulated: true`): the built-in simulator confirms on its own after a few
 *    seconds. That is the demo path, so it gets a proper waiting state with progress — not an
 *    error, and never a raw provider payload on screen.
 *  - **Flutterwave** (`simulated: false` with a `checkoutUrl`): we send the tourist to the hosted
 *    checkout and wait for the webhook to settle it. The page keeps polling the trip view so it
 *    flips to "paid" without asking the tourist to come back to a stale tab.
 *
 * There is no `GET /payments/:ref` in the contract (§11), so settlement is observed through the
 * trip's own status plus the `payment_updated` realtime event, which invalidates the trip query.
 * Until the trip reaches `confirmed`, this page polls slowly as a belt-and-braces fallback.
 */

import type { Cents, CreatePaymentResponse, PaymentMethod, QuoteView } from '@safarios/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { PaymentCardForm, PaymentCardMaskedSummary } from '../components/payment-card-form';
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
import { useCreatePayment, useTripQuery } from '../hooks/use-trip-queries';
import { isApiError } from '../lib/api';
import { money, TRIP_STATUS_LABELS } from '../lib/format';
import { queryKeys } from '../lib/query-keys';
import {
  buildCardCreatePaymentBody,
  demoCardPaymentForm,
  emptyCardPaymentForm,
  type CardPaymentField,
  type CardPaymentFieldErrors,
  type CardPaymentFormValues,
} from '../lib/card-payment';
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

  const [method, setMethod] = useState<PayMethod>('momo');
  const [phone, setPhone] = useState('');
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [cardForm, setCardForm] = useState<CardPaymentFormValues>(() =>
    import.meta.env.DEV ? demoCardPaymentForm() : emptyCardPaymentForm(),
  );
  const [cardErrors, setCardErrors] = useState<CardPaymentFieldErrors>({});
  const [cardLast4, setCardLast4] = useState<string | null>(null);
  const [payment, setPayment] = useState<CreatePaymentResponse | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const tripRef = session?.tripRef ?? null;

  const tripStatus = trip.data?.status ?? null;
  const settled =
    tripStatus === 'confirmed' || tripStatus === 'in_progress' || tripStatus === 'completed';

  useSettlePolling(payment !== null, settled, tripRef);

  // A quiet second counter, so "waiting for the network" never looks like a frozen page.
  useEffect(() => {
    if (payment === null || settled || startedAt === null) return;
    const timer = setInterval(() => setElapsed(Date.now() - startedAt), 500);
    return () => clearInterval(timer);
  }, [payment, settled, startedAt]);

  if (session === null) {
    return (
      <EmptyState title="No trip on this device yet">
        <p>Describe your trip first — the deposit comes after you have accepted a quote.</p>
        <Link className="font-semibold text-brand underline" to="/chat">
          Describe my trip →
        </Link>
      </EmptyState>
    );
  }

  if (trip.isPending) return <TripLoading label="Loading your deposit…" />;
  if (trip.isError) return <TripError query={trip} title="We could not load the payment page" />;

  const quote = trip.data.quote;
  const stage = resolveStage({ settled, payment, quote });

  function updateCardField(key: CardPaymentField, value: string): void {
    setCardForm((current) => ({ ...current, [key]: value }));
    setCardErrors((current) => {
      if (current[key] === undefined) return current;
      const next = { ...current };
      delete next[key];
      return next;
    });
  }

  async function handlePay(): Promise<void> {
    setFailure(null);
    setPhoneError(null);
    setCardErrors({});
    if (method === 'momo' && phone.trim().length < 6) {
      setPhoneError('Enter the Mobile Money number, including the country code.');
      return;
    }
    let paymentBody: Parameters<typeof createPayment.mutateAsync>[0];
    if (method === 'card') {
      const built = buildCardCreatePaymentBody(cardForm);
      if (!built.ok) {
        setCardErrors(built.errors);
        return;
      }
      paymentBody = built.body;
    } else {
      paymentBody = { method: 'momo', phone: phone.trim() };
    }
    try {
      const response = await createPayment.mutateAsync(paymentBody);
      if (method === 'card' && paymentBody.method === 'card' && paymentBody.card !== undefined) {
        setCardLast4(paymentBody.card.last4);
        setCardForm(import.meta.env.DEV ? demoCardPaymentForm() : emptyCardPaymentForm());
      }
      setPayment(response);
      setStartedAt(Date.now());
      setElapsed(0);
      // Flutterwave: hand over to the hosted checkout. The tab is left open on purpose so the
      // tourist can come back; the webhook settles the payment either way.
      if (response.checkoutUrl !== null) window.open(response.checkoutUrl, '_blank', 'noopener');
    } catch (error) {
      setFailure(
        isApiError(error)
          ? error.message
          : 'The payment could not be started. Nothing was charged — please try again.',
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
          <Button onClick={() => navigate('/trip')}>Open my trip</Button>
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
        cardLast4={cardLast4}
        onRetry={() => {
          setPayment(null);
          setStartedAt(null);
          setCardLast4(null);
        }}
        timedOut={elapsed > SETTLE_TIMEOUT_MS}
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
        cardForm={cardForm}
        cardErrors={cardErrors}
        onCardFieldChange={updateCardField}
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
  cardForm,
  cardErrors,
  onCardFieldChange,
  submitting,
  onSubmit,
}: {
  depositCents: Cents;
  method: PayMethod;
  onMethodChange: (method: PayMethod) => void;
  phone: string;
  phoneError: string | null;
  onPhoneChange: (value: string) => void;
  cardForm: CardPaymentFormValues;
  cardErrors: CardPaymentFieldErrors;
  onCardFieldChange: (key: CardPaymentField, value: string) => void;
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
        <PaymentCardForm
          values={cardForm}
          errors={cardErrors}
          disabled={submitting}
          onChange={onCardFieldChange}
        />
      )}

      <Button busy={submitting} onClick={onSubmit} className="w-full">
        {submitting ? 'Starting the payment…' : `Pay ${money(depositCents)}`}
      </Button>
      <p className="text-xs text-ink-soft">
        In this environment payments run on the Safari OS simulator (or Flutterwave test mode). No
        real money moves. Only the last four digits and billing address are sent to the server —
        never the full card number or CVC.
      </p>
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
  cardLast4,
  timedOut,
  onRetry,
}: {
  payment: CreatePaymentResponse;
  elapsedMs: number;
  depositCents: Cents;
  cardLast4: string | null;
  timedOut: boolean;
  onRetry: () => void;
}) {
  const seconds = Math.max(0, Math.floor(elapsedMs / 1000));
  const simulated = payment.simulated;
  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h1 className="text-xl font-black tracking-tight">Confirming your deposit</h1>
        <p className="text-sm text-ink-soft">
          {money(depositCents)} · {payment.method === 'momo' ? 'Mobile Money' : 'Card'}
          {payment.method === 'card' && cardLast4 !== null ? ` · •••• ${cardLast4}` : null}
        </p>
      </header>

      {payment.method === 'card' && cardLast4 !== null ? (
        <PaymentCardMaskedSummary last4={cardLast4} />
      ) : null}

      {timedOut ? (
        <Banner tone="warning" title="This is taking longer than usual">
          Your payment is still pending; nothing has been lost. Check your phone for the prompt, or
          start again — a duplicate charge is not possible while this one is pending.
        </Banner>
      ) : (
        <Card className="flex flex-col gap-3" role="status" live="polite">
          <div className="flex items-center gap-3">
            <span
              aria-hidden="true"
              className="size-4 animate-spin rounded-full border-2 border-brand border-t-transparent"
            />
            <p className="font-semibold">
              {simulated
                ? 'The simulator is confirming the payment…'
                : 'Waiting for the payment provider…'}
            </p>
          </div>
          <p className="text-sm text-ink-soft">
            {simulated
              ? 'In this demo the built-in simulator approves the payment after a few seconds. You can stay on this page — it updates by itself.'
              : 'If you completed the payment in the other tab, this page will notice within a couple of seconds. You can close it: the confirmation is also sent by email.'}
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
        <Pill tone="accent">Pending · {payment.paymentRef.slice(0, 12)}…</Pill>
        <Button variant="secondary" onClick={onRetry}>
          Start a different payment
        </Button>
        <Link to="/trip" className="text-sm font-semibold text-brand underline">
          Go to my trip
        </Link>
      </div>
    </div>
  );
}
