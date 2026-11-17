/**
 * Chat — the core screen (§B.2).
 *
 * Two modes, one page:
 *  - **no trip yet**: a short form (who you are + what you want) that calls `POST /api/trips/request`;
 *  - **trip exists**: the transcript plus a composer that calls `POST /api/trips/:ref/messages`.
 *
 * The `tripToken` returned at creation is stored by `TripSessionProvider` (localStorage) and is the
 * only credential: every per-trip call reads it from there. The transcript itself is local, so a
 * reload keeps the conversation (see `lib/chat-log.ts`).
 *
 * "Working" is derived, not guessed: a run is pending until the quote version moves, the trip
 * status changes, or a generous timeout expires. That keeps the indicator honest when the backend
 * answers slowly, and stops it spinning forever if an event is lost.
 */

import { type Cents, type QuoteView, type TripRequestBody, usdToCents } from '@safarios/shared';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { AgentActivityPanel } from '../components/agent-activity-panel';
import { TripError, TripLoading } from '../components/trip-load-fallback';
import { Banner, Button, Card, Field, Pill, TextArea, TextInput } from '../components/ui';
import { useSendMessage, useTripQuery } from '../hooks/use-trip-queries';
import { isApiError, isUnreachable, requestTrip } from '../lib/api';
import { type ChatMessage, loadChatLog, newChatMessageId, saveChatLog } from '../lib/chat-log';
import { money, TRIP_STATUS_LABELS } from '../lib/format';
import { useRealtime } from '../lib/realtime-context';
import { useTripSession } from '../lib/trip-session-context';

/** How long the "agents are working" state may last before we stop claiming it. */
const WORKING_TIMEOUT_MS = 120_000;

const EXAMPLE_REQUESTS = [
  '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000.',
  'Three days in Akagera with my family, we would like a mid-range lodge.',
];

export function ChatPage() {
  const { session } = useTripSession();
  return session === null ? <NewRequestForm /> : <TripConversation tripRef={session.tripRef} />;
}

/* ------------------------------------------------------------------------- */
/* First request                                                             */
/* ------------------------------------------------------------------------- */

interface RequestFormValues {
  name: string;
  email: string;
  phone: string;
  country: string;
  pax: string;
  budgetDollars: string;
  startDate: string;
  text: string;
}

const EMPTY_FORM: RequestFormValues = {
  name: '',
  email: '',
  phone: '',
  country: '',
  pax: '2',
  budgetDollars: '',
  startDate: '',
  text: '',
};

type FormErrors = Partial<Record<keyof RequestFormValues, string>>;

/** Client-side checks only: the backend validates the body again (§B.2). */
function validateForm(values: RequestFormValues): FormErrors {
  const errors: FormErrors = {};
  if (values.name.trim() === '') errors.name = 'Please tell us your name.';
  if (values.email.trim() === '') {
    errors.email = 'We need an email to send the quote to.';
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(values.email.trim())) {
    errors.email = 'That does not look like an email address.';
  }
  if (values.text.trim().length < 10) {
    errors.text = 'Tell us a little more — dates, places, how many of you.';
  }
  if (values.pax.trim() !== '') {
    const pax = Number(values.pax);
    if (!Number.isInteger(pax) || pax < 1 || pax > 30) {
      errors.pax = 'Between 1 and 30 travellers.';
    }
  }
  if (values.budgetDollars.trim() !== '') {
    const budget = Number(values.budgetDollars);
    if (!Number.isFinite(budget) || budget < 0) {
      errors.budgetDollars = 'Enter an amount in US dollars.';
    }
  }
  return errors;
}

/**
 * Builds the request body from the form values.
 *
 * Extracted from the component so the money boundary is visible and testable: the tourist types
 * dollars, the API takes integer cents (`usdToCents`, money rule §7). Empty optional fields are
 * omitted rather than sent as `''`, because the backend validates `min(3)` on a phone.
 */
export function buildRequestBody(values: {
  name: string;
  email: string;
  phone: string;
  country: string;
  pax: string;
  budgetDollars: string;
  startDate: string;
  text: string;
}): TripRequestBody {
  const budgetCents: Cents | undefined =
    values.budgetDollars.trim() === '' ? undefined : usdToCents(Number(values.budgetDollars));
  return {
    customer: {
      name: values.name.trim(),
      email: values.email.trim(),
      ...(values.phone.trim() === '' ? {} : { phone: values.phone.trim() }),
      ...(values.country.trim() === '' ? {} : { country: values.country.trim() }),
    },
    text: values.text.trim(),
    ...(values.pax.trim() === '' ? {} : { pax: Number(values.pax) }),
    ...(budgetCents === undefined ? {} : { budgetUsd: budgetCents }),
    ...(values.startDate === '' ? {} : { startDate: values.startDate }),
    channel: 'web',
  };
}

function NewRequestForm() {
  const { start } = useTripSession();
  const [values, setValues] = useState<RequestFormValues>(EMPTY_FORM);
  const [errors, setErrors] = useState<FormErrors>({});
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [showDetails, setShowDetails] = useState(false);

  function update<K extends keyof RequestFormValues>(key: K, value: string): void {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: undefined }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const found = validateForm(values);
    setErrors(found);
    if (Object.keys(found).length > 0) return;

    setSubmitting(true);
    setFailure(null);
    try {
      const response = await requestTrip(buildRequestBody(values));

      // Seed the transcript with the first message, then persist the session: from here the
      // component switches to the conversation branch on the next render.
      saveChatLog(response.tripRef, [
        {
          id: newChatMessageId(),
          role: 'tourist',
          text: values.text.trim(),
          at: new Date().toISOString(),
        },
      ]);
      start({ tripRef: response.tripRef, tripToken: response.tripToken });
    } catch (error) {
      setFailure(
        isApiError(error)
          ? error.message
          : 'Something went wrong while sending your request. Please try again.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-black tracking-tight">Tell us about your trip</h1>
        <p className="text-sm text-ink-soft">
          Write it the way you would say it. Dates, places, people, budget — whatever you already
          know. We come back with a day-by-day plan and a price.
        </p>
      </header>

      {failure === null ? null : (
        <Banner tone="error" title="We could not send that request">
          {failure}
        </Banner>
      )}

      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => void handleSubmit(event)}
        noValidate
      >
        <Card className="flex flex-col gap-4">
          <Field
            id="request-text"
            label="Your trip"
            hint="In your own words."
            error={errors.text ?? null}
          >
            {({ id, describedBy, invalid }) => (
              <TextArea
                id={id}
                name="text"
                value={values.text}
                invalid={invalid}
                aria-describedby={describedBy}
                placeholder="6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000."
                onChange={(event) => update('text', event.target.value)}
                required
              />
            )}
          </Field>
          <div className="flex flex-wrap gap-2">
            {EXAMPLE_REQUESTS.map((example) => (
              <button
                key={example}
                type="button"
                className="rounded-full border border-line bg-surface-muted px-3 py-1.5 text-left text-xs text-ink-soft hover:border-brand/40 hover:text-brand-strong"
                onClick={() => update('text', example)}
              >
                {example}
              </button>
            ))}
          </div>
        </Card>

        <button
          type="button"
          className="self-start text-sm font-semibold text-brand underline"
          aria-expanded={showDetails}
          onClick={() => setShowDetails((open) => !open)}
        >
          {showDetails ? 'Hide traveller details' : 'Add traveller details (optional)'}
        </button>

        {showDetails ? (
          <Card className="grid gap-4 sm:grid-cols-2">
            <Field id="request-pax" label="Travellers" error={errors.pax ?? null} optional>
              {({ id, describedBy, invalid }) => (
                <TextInput
                  id={id}
                  name="pax"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={30}
                  value={values.pax}
                  invalid={invalid}
                  aria-describedby={describedBy}
                  onChange={(event) => update('pax', event.target.value)}
                />
              )}
            </Field>
            <Field
              id="request-budget"
              label="Budget, in US dollars"
              hint="For the whole trip. We will tell you if it is realistic."
              error={errors.budgetDollars ?? null}
              optional
            >
              {({ id, describedBy, invalid }) => (
                <TextInput
                  id={id}
                  name="budget"
                  type="number"
                  inputMode="decimal"
                  min={0}
                  step="1"
                  value={values.budgetDollars}
                  invalid={invalid}
                  aria-describedby={describedBy}
                  onChange={(event) => update('budgetDollars', event.target.value)}
                />
              )}
            </Field>
            <Field id="request-start" label="Start date" error={null} optional>
              {({ id, describedBy }) => (
                <TextInput
                  id={id}
                  name="startDate"
                  type="date"
                  value={values.startDate}
                  aria-describedby={describedBy}
                  onChange={(event) => update('startDate', event.target.value)}
                />
              )}
            </Field>
            <Field id="request-phone" label="Phone" hint="WhatsApp is fine." error={null} optional>
              {({ id, describedBy }) => (
                <TextInput
                  id={id}
                  name="phone"
                  type="tel"
                  autoComplete="tel"
                  value={values.phone}
                  aria-describedby={describedBy}
                  onChange={(event) => update('phone', event.target.value)}
                />
              )}
            </Field>
          </Card>
        ) : null}

        <Card className="grid gap-4 sm:grid-cols-2">
          <Field id="request-name" label="Your name" error={errors.name ?? null}>
            {({ id, describedBy, invalid }) => (
              <TextInput
                id={id}
                name="name"
                autoComplete="name"
                value={values.name}
                invalid={invalid}
                aria-describedby={describedBy}
                onChange={(event) => update('name', event.target.value)}
                required
              />
            )}
          </Field>
          <Field id="request-email" label="Email" error={errors.email ?? null}>
            {({ id, describedBy, invalid }) => (
              <TextInput
                id={id}
                name="email"
                type="email"
                autoComplete="email"
                value={values.email}
                invalid={invalid}
                aria-describedby={describedBy}
                onChange={(event) => update('email', event.target.value)}
                required
              />
            )}
          </Field>
          <Field id="request-country" label="Country" error={null} optional>
            {({ id, describedBy }) => (
              <TextInput
                id={id}
                name="country"
                autoComplete="country-name"
                value={values.country}
                aria-describedby={describedBy}
                onChange={(event) => update('country', event.target.value)}
              />
            )}
          </Field>
        </Card>

        <div className="flex flex-col gap-2">
          <Button type="submit" busy={submitting}>
            {submitting ? 'Sending your request…' : 'Send my request'}
          </Button>
          <p className="text-xs text-ink-soft">
            We keep your trip on this device, so you can close the page and come back with the same
            link. There is no account to create.
          </p>
        </div>
      </form>
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* Conversation for an existing trip                                         */
/* ------------------------------------------------------------------------- */

/**
 * The quote, summarised in the conversation. The full breakdown lives on the Quote page; here the
 * tourist needs the version, the total and the deposit, plus a way through.
 */
function QuoteSummaryCard({ quote }: { quote: QuoteView }) {
  return (
    <Card className="flex flex-col gap-2 border-brand/30 bg-brand-soft">
      <div className="flex items-center justify-between gap-2">
        <Pill tone="brand">Quote v{quote.version}</Pill>
        <span className="text-lg font-bold tabular-nums">{money(quote.totalCents)}</span>
      </div>
      <p className="text-xs text-ink-soft">
        Deposit {money(quote.depositCents)} · {String(quote.lines.length)} lines
        {quote.touristNotes.length > 0
          ? ` · ${String(quote.touristNotes.length)} tourist note(s)`
          : ''}
      </p>
      <Link to="/quote" className="text-sm font-semibold text-brand-strong underline">
        See the day-by-day itinerary and the full quote →
      </Link>
    </Card>
  );
}

/**
 * The transcript, as a proper `role="log"`: a live region that announces appended turns without
 * interrupting the tourist mid-sentence.
 *
 * Scrolling lives here rather than in the page: the transcript owns its own overflow, and the
 * effect depends on the number of turns, so a re-render that did not add a message does not yank
 * the view.
 */
function Transcript({ messages, working }: { messages: readonly ChatMessage[]; working: boolean }) {
  const endRef = useRef<HTMLDivElement | null>(null);
  const turnCount = messages.length;

  useEffect(() => {
    if (turnCount === 0) return;
    // jsdom (and some older browsers) do not implement `scrollIntoView`: the transcript is a
    // convenience, never a requirement, so a missing method must not break the page.
    endRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [turnCount]);

  return (
    <div
      className="flex max-h-[45dvh] min-h-32 flex-col gap-2 overflow-y-auto rounded-card border border-line bg-surface p-3"
      role="log"
      aria-live="polite"
      aria-relevant="additions"
      aria-label="Conversation with Safari OS"
    >
      {messages.length === 0 ? (
        <p className="text-sm text-ink-soft">
          This is where your conversation appears. Ask for a change any time — “cheaper hotel in
          Rubavu”, “one more night in Musanze”.
        </p>
      ) : (
        messages.map((message) => (
          <p
            key={message.id}
            className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${
              message.role === 'tourist'
                ? 'self-end bg-brand text-white'
                : 'self-start bg-surface-muted text-ink'
            }`}
          >
            {message.text}
          </p>
        ))
      )}
      {working ? (
        <p className="self-start rounded-2xl bg-surface-muted px-3 py-2 text-sm text-ink-soft">
          {/* A slow, low-contrast pulse: "something is happening" without pulling the eye away
              from the transcript. Exponential fade, no bounce. */}
          <span className="mr-2 inline-flex gap-1" aria-hidden="true">
            <span className="dot-pulse size-1.5 rounded-full bg-ink-soft" />
            <span className="dot-pulse size-1.5 rounded-full bg-ink-soft [animation-delay:200ms]" />
            <span className="dot-pulse size-1.5 rounded-full bg-ink-soft [animation-delay:400ms]" />
          </span>
          The agents are working on it — the itinerary takes a moment.
          <span className="sr-only">Working, please wait.</span>
        </p>
      ) : null}
      <div ref={endRef} aria-hidden="true" />
    </div>
  );
}

function TripConversation({ tripRef }: { tripRef: string }) {
  const trip = useTripQuery();
  const sendMessage = useSendMessage();
  const { status: realtimeStatus } = useRealtime();
  const [messages, setMessages] = useState<ChatMessage[]>(() => loadChatLog(tripRef));
  const [draft, setDraft] = useState('');
  const [working, setWorking] = useState(false);
  /** Quote version + trip status at the moment the adjustment was sent. */
  const [baseline, setBaseline] = useState<{ version: number | null; status: string | null }>({
    version: null,
    status: null,
  });
  const [composerError, setComposerError] = useState<string | null>(null);

  const quoteVersion = trip.data?.quote?.version ?? null;
  const tripStatus = trip.data?.status ?? null;

  // Persist the transcript whenever it grows (at most 100 short strings).
  useEffect(() => {
    saveChatLog(tripRef, messages);
  }, [tripRef, messages]);

  // The run has answered when *anything* it would change has changed: a new quote version, or a
  // status move. Comparing against a snapshot taken at send time is what makes this correct for
  // both the first request (v0 → v1, draft → quoted) and an adjustment (v1 → v2, quoted → quoted).
  useEffect(() => {
    if (!working) return;
    const versionMoved = quoteVersion !== null && quoteVersion !== baseline.version;
    const statusMoved = tripStatus !== null && tripStatus !== baseline.status;
    if (versionMoved || statusMoved) setWorking(false);
  }, [working, quoteVersion, tripStatus, baseline]);

  // Safety net: never spin forever if an event is lost and polling is down too.
  useEffect(() => {
    if (!working) return;
    const timer = setTimeout(() => setWorking(false), WORKING_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [working]);

  const quote = trip.data?.quote ?? null;

  async function handleSend(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const text = draft.trim();
    if (text === '') return;
    setComposerError(null);
    setDraft('');
    setMessages((current) => [
      ...current,
      { id: newChatMessageId(), role: 'tourist', text, at: new Date().toISOString() },
    ]);
    try {
      // Snapshot what the trip looks like now; the indicator clears when either changes.
      setBaseline({ version: quoteVersion, status: tripStatus });
      await sendMessage.mutateAsync(text);
      setWorking(true);
    } catch (error) {
      setComposerError(
        isUnreachable(error)
          ? 'We could not reach Safari OS. Your message is still here — try again in a moment.'
          : isApiError(error)
            ? error.message
            : 'That message did not go through. Please try again.',
      );
    }
  }

  if (trip.isPending) return <TripLoading label="Opening your trip…" />;
  if (trip.isError) return <TripError query={trip} title="We could not load your trip" />;

  const status = trip.data.status;

  return (
    <div className="flex flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-xl font-black tracking-tight">{trip.data.title}</h1>
          <p className="text-xs text-ink-soft">
            {TRIP_STATUS_LABELS[status] ?? status} · {String(trip.data.pax)} traveller(s)
          </p>
        </div>
        <Pill tone={status === 'draft' ? 'neutral' : 'brand'}>
          {realtimeStatus === 'connected'
            ? 'Live'
            : realtimeStatus === 'polling'
              ? 'Refreshing'
              : 'Planning'}
        </Pill>
      </header>

      {quote === null ? null : <QuoteSummaryCard quote={quote} />}

      <Transcript messages={messages} working={working} />

      {composerError === null ? null : (
        <Banner tone="warning" title="Your message was not sent">
          {composerError}
        </Banner>
      )}

      <form className="flex flex-col gap-2" onSubmit={(event) => void handleSend(event)}>
        <label htmlFor="adjustment" className="text-sm font-medium">
          Ask for a change
        </label>
        <div className="flex items-end gap-2">
          <TextArea
            id="adjustment"
            name="adjustment"
            className="min-h-16"
            value={draft}
            placeholder="Cheaper hotel in Rubavu"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // Enter sends, Shift+Enter adds a line: phone keyboards have no send button.
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }}
            required
          />
          <Button type="submit" busy={sendMessage.isPending} disabled={draft.trim() === ''}>
            Send
          </Button>
        </div>
      </form>
      <AgentActivityPanel />
    </div>
  );
}
