/**
 * Quote — the day-by-day itinerary and the priced quote (§B.3).
 *
 * Layout on a phone: the itinerary first (that is what the tourist is judging), then the money,
 * then the two facts that decide the booking — the deposit and the tourist notes. On a wider
 * screen the quote column becomes sticky next to the itinerary.
 *
 * Every amount goes through `money()` / `formatUsd`. The API sends integer cents; a raw `4000`
 * here is $40.00, and rendering it by hand is the one mistake this page must never make.
 */

import type {
  Cents,
  QuoteUnavailableReason,
  QuoteView,
  TripClarification,
  UnroutableRoute,
} from '@safarios/shared';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { InvalidLink } from '../components/invalid-link';
import { TripError, TripLoading } from '../components/trip-load-fallback';
import { ItineraryDays } from '../components/trip-steps';
import { Banner, Button, Card, EmptyState, Pill, SectionTitle, TextArea } from '../components/ui';
import { useAcceptQuote, useTripQuery } from '../hooks/use-trip-queries';
import { addTripClarification, isAccessError, isApiError } from '../lib/api';
import { dateRange, money, TRIP_STATUS_LABELS } from '../lib/format';
import { queryKeys } from '../lib/query-keys';
import { useTripSession } from '../lib/trip-session-context';

const LINE_KIND_LABEL: Record<QuoteView['lines'][number]['kind'], string> = {
  transfer: 'Drive',
  night: 'Hotel',
  activity: 'Activity',
  permit: 'Permit',
  guide: 'Guide',
  park_entry: 'Park entry',
};

export function QuotePage() {
  const { session } = useTripSession();
  const trip = useTripQuery();
  const acceptQuote = useAcceptQuote();
  const queryClient = useQueryClient();
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [clarificationText, setClarificationText] = useState('');
  const [clarificationBusy, setClarificationBusy] = useState(false);
  const [clarificationError, setClarificationError] = useState<string | null>(null);
  const [accessFailure, setAccessFailure] = useState(false);
  const accessError = trip.isError && isAccessError(trip.error);

  useEffect(() => {
    if (accessError) setAccessFailure(true);
  }, [accessError]);

  if (accessError || accessFailure) return <InvalidLink />;
  if (session === null) {
    return (
      <EmptyState title="No trip on this device yet">
        <p>
          Start by describing the trip you want — the quote appears here as soon as the planner has
          priced it.
        </p>
        <Link className="font-semibold text-brand underline" to="/trip">
          Describe my trip →
        </Link>
      </EmptyState>
    );
  }

  if (trip.isPending) return <TripLoading label="Loading your quote…" />;
  if (trip.isError) return <TripError query={trip} title="We could not load your quote" />;

  const view = trip.data;
  const quote = view.quote;

  async function handleAccept(): Promise<void> {
    if (quote === null) return;
    setAcceptError(null);
    try {
      await acceptQuote.mutateAsync(quote.quoteRef);
    } catch (error) {
      setAcceptError(
        isApiError(error) ? error.message : 'We could not accept this quote. Please try again.',
      );
    }
  }

  async function handleClarificationSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (session === null || clarificationText.trim() === '') return;
    setClarificationBusy(true);
    setClarificationError(null);
    try {
      await addTripClarification(session.tripRef, session.tripToken, {
        message: clarificationText.trim(),
      });
      setClarificationText('');
      await queryClient.invalidateQueries({ queryKey: queryKeys.trip(session.tripRef) });
    } catch (error) {
      setClarificationError(
        isApiError(error) ? error.message : 'Could not send clarification message.',
      );
    } finally {
      setClarificationBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-black tracking-tight">{view.title}</h1>
          {view.workflowStatus === undefined ? null : (
            <Pill tone="neutral">{view.workflowStatus.replace(/_/g, ' ')}</Pill>
          )}
        </div>
        <p className="text-sm text-ink-soft">
          {dateRange(view.startDate, view.endDate)} · {String(view.pax)} traveller(s) ·{' '}
          {TRIP_STATUS_LABELS[view.status] ?? view.status}
        </p>
      </header>

      {view.workflowStatus === 'needs_clarification' ? (
        <Banner tone="warning" title="Operator requested clarification">
          Review the operator’s note below and reply before the detailed quote is finalized.
        </Banner>
      ) : null}
      {view.workflowStatus === 'awaiting_operator_review' ? (
        <Banner tone="info" title="Supplier prices and availability are being verified">
          The planning estimate is not a payable quote. SafariOS will show the full trip total only
          after the operator records current supplier prices and availability.
        </Banner>
      ) : null}

      {quote === null ? (
        <NotPricedYet
          status={view.status}
          reason={view.quoteUnavailableReason ?? null}
          unroutable={view.unroutable ?? []}
          budgetCents={view.budgetCents}
        />
      ) : null}

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="flex flex-col gap-5">
          <section aria-labelledby="itinerary-title" className="flex flex-col gap-3">
            <SectionTitle id="itinerary-title">Day by day</SectionTitle>
            <ItineraryDays steps={view.steps} />
          </section>

          <ClarificationCard
            clarifications={view.clarifications}
            draft={clarificationText}
            busy={clarificationBusy}
            error={clarificationError}
            onDraftChange={setClarificationText}
            onSubmit={(event) => void handleClarificationSubmit(event)}
          />
        </div>

        {quote === null ? null : (
          <QuotePanel
            quote={quote}
            acceptError={acceptError}
            accepting={acceptQuote.isPending}
            onAccept={() => void handleAccept()}
          />
        )}
      </div>
    </div>
  );
}

/** The priced column: lines, totals, and the accept action with its state-specific wording. */
function QuotePanel({
  quote,
  acceptError,
  accepting,
  onAccept,
}: {
  quote: QuoteView;
  acceptError: string | null;
  accepting: boolean;
  onAccept: () => void;
}) {
  return (
    <aside className="lg:sticky lg:top-20 lg:self-start">
      <div className="flex flex-col gap-4">
        <Card className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <SectionTitle>Your quote</SectionTitle>
            <Pill tone={quote.status === 'superseded' ? 'neutral' : 'brand'}>v{quote.version}</Pill>
          </div>

          <ul className="flex flex-col divide-y divide-line">
            {quote.lines.map((line, index) => (
              <li key={`${line.kind}-${line.label}-${String(index)}`} className="py-2.5">
                <div className="flex items-baseline justify-between gap-3">
                  <p className="font-medium leading-snug">{line.label}</p>
                  <p className="shrink-0 font-semibold tabular-nums">
                    {money(line.partnerCostCents)}
                  </p>
                </div>
                <p className="text-xs text-ink-soft">
                  {LINE_KIND_LABEL[line.kind]} · {line.detail}
                  {line.day === undefined ? '' : ` · day ${String(line.day)}`}
                </p>
                {line.touristNotes.length === 0 ? null : (
                  <ul className="mt-1.5 flex flex-col gap-1">
                    {line.touristNotes.map((note) => (
                      <li
                        key={note}
                        className="rounded-lg border border-accent/25 bg-accent-soft px-2 py-1 text-xs text-accent"
                      >
                        {note}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>

          <dl className="flex flex-col gap-1 border-t border-line pt-3 text-sm">
            {quote.breakdown === null ? (
              <>
                <MoneyRow label="Services" value={quote.subtotalCents} />
                <MoneyRow label="Agency margin" value={quote.marginCents} />
                <MoneyRow label="Tax" value={quote.taxCents} />
              </>
            ) : (
              <>
                <MoneyRow
                  label="Supplier costs (lodges, transport, permits, guides)"
                  value={quote.breakdown.supplierCostsCents}
                />
                <MoneyRow
                  label="SafariOS Premium service fee"
                  value={quote.breakdown.safariosServiceFeeCents}
                />
                {quote.breakdown.operatorMarginCents > 0 ? (
                  <MoneyRow
                    label="SafariOS Premium fee (10% of supplier costs)"
                    value={quote.breakdown.operatorMarginCents}
                  />
                ) : null}
                <MoneyRow
                  label={`Commission (${quote.breakdown.commissionBeneficiary} · ${
                    quote.breakdown.commissionMode === 'included_in_supplier_price'
                      ? 'included in supplier price'
                      : 'added to quote'
                  })`}
                  value={quote.breakdown.commissionTotalCents}
                />
                <MoneyRow
                  label="Taxes on supplier items"
                  value={quote.breakdown.taxOnSuppliersCents}
                />
                <MoneyRow
                  label="Taxes on service fee"
                  value={quote.breakdown.taxOnServiceFeeCents}
                />
              </>
            )}
            <div className="mt-1 flex items-baseline justify-between border-t border-line pt-2">
              <dt className="font-semibold">Total</dt>
              <dd className="text-lg font-black tabular-nums">{money(quote.totalCents)}</dd>
            </div>
            <div className="flex items-baseline justify-between">
              <dt className="font-semibold text-brand-strong">Full amount due now</dt>
              <dd className="font-bold tabular-nums text-brand-strong">
                {money(quote.totalCents)}
              </dd>
            </div>
            {quote.breakdown === null || quote.breakdown.balanceDueCents === 0 ? null : (
              <MoneyRow
                label="Balance due before departure"
                value={quote.breakdown.balanceDueCents}
              />
            )}
          </dl>

          {quote.breakdown === null ? null : (
            <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-surface-muted p-3 text-xs text-ink-soft">
              <p>
                <span className="font-semibold text-ink">Cancellation:</span>{' '}
                {quote.breakdown.cancellationTerms}
              </p>
              <p>
                <span className="font-semibold text-ink">Payment schedule:</span>{' '}
                {quote.breakdown.paymentTerms}
              </p>
              <p>
                <span className="font-semibold text-ink">Confirmation rule:</span>{' '}
                {quote.breakdown.confirmationTerms}
              </p>
            </div>
          )}

          {quote.explanation === null ? null : (
            <p className="rounded-lg bg-surface-muted p-3 text-sm text-ink-soft">
              {quote.explanation}
            </p>
          )}

          <AcceptAction
            status={quote.status}
            acceptError={acceptError}
            accepting={accepting}
            onAccept={onAccept}
          />
        </Card>

        {quote.touristNotes.length === 0 ? null : (
          <Card className="flex flex-col gap-2">
            <SectionTitle>Good to know</SectionTitle>
            <ul className="flex flex-col gap-2 text-sm text-ink-soft">
              {quote.touristNotes.map((note) => (
                <li key={note} className="flex gap-2">
                  <span aria-hidden="true" className="text-accent">
                    •
                  </span>
                  {note}
                </li>
              ))}
            </ul>
          </Card>
        )}

        <div className="flex flex-wrap gap-3 text-sm">
          <Link to="/chat" className="font-semibold text-brand underline">
            Ask for a change
          </Link>
          <Link to="/live" className="font-semibold text-brand underline">
            My trip
          </Link>
        </div>
      </div>
    </aside>
  );
}

/** Accept / accepted / superseded, with the reason spelled out in each case. */
function AcceptAction({
  status,
  acceptError,
  accepting,
  onAccept,
}: {
  status: QuoteView['status'];
  acceptError: string | null;
  accepting: boolean;
  onAccept: () => void;
}) {
  if (status === 'accepted') {
    return (
      <div className="flex flex-col gap-2">
        <Banner tone="success" title="Premium quote accepted">
          Your invoice for the full trip total is ready.
        </Banner>
        <Link
          to="/deposit"
          className="inline-flex min-h-12 items-center justify-center rounded-xl bg-brand px-5 py-3 font-semibold text-white hover:bg-brand-strong"
        >
          Pay the full amount
        </Link>
      </div>
    );
  }

  if (status === 'superseded') {
    return (
      <Banner tone="info" title="This version has been replaced">
        A newer quote is on its way — this one can no longer be accepted.
      </Banner>
    );
  }

  return (
    <div className="flex flex-col gap-2">
      {acceptError === null ? null : (
        <Banner tone="error" title="The quote was not accepted">
          {acceptError}
        </Banner>
      )}
      <Button busy={accepting} onClick={onAccept} className="w-full">
        {accepting ? 'Accepting…' : 'Accept this quote'}
      </Button>
      <p className="text-xs text-ink-soft">
        Accepting creates an invoice for the full approved total. Nothing is charged until you
        complete payment, and you can still ask for a change in the chat.
      </p>
    </div>
  );
}

function MoneyRow({ label, value }: { label: string; value: QuoteView['subtotalCents'] }) {
  return (
    <div className="flex items-baseline justify-between">
      <dt className="text-ink-soft">{label}</dt>
      <dd className="tabular-nums">{money(value)}</dd>
    </div>
  );
}

/**
 * No quote yet. The API now says why (`quoteUnavailableReason`), so each case gets its own
 * wording instead of a generic "not available":
 *  - `pending`: an agent run is in flight, the page updates by itself;
 *  - `route_not_offered`: the R8 refusal — name the leg plainly and offer the operator;
 *  - `over_budget`: the trip costs more than the budget given, with the amount;
 *  - `no_template` / `failed`: nothing we can fix from here, so offer the operator.
 */
function NotPricedYet({
  status,
  reason,
  unroutable,
  budgetCents,
}: {
  status: string;
  reason: QuoteUnavailableReason | null;
  unroutable: readonly UnroutableRoute[];
  budgetCents: Cents | null;
}) {
  const stillPlanning = reason === null ? status === 'draft' : reason === 'pending';

  if (reason === 'route_not_offered' && unroutable.length > 0) {
    return (
      <Card className="flex flex-col gap-2">
        <SectionTitle>We do not operate this route yet</SectionTitle>
        <p className="text-sm text-ink-soft">
          So we will not put a price on it. Rather than inventing one, we would rather hand you to
          an operator who can quote it by hand.
        </p>
        <ul className="flex flex-col gap-1 text-sm text-ink-soft">
          {unroutable.map((route) => (
            <li key={`${route.from}-${route.to}-${String(route.day)}`}>
              {route.day === null ? '' : `Day ${String(route.day)} · `}
              {route.from} → {route.to}
              {route.why === 'on_quote' ? ' (quoted case by case)' : ''}
            </li>
          ))}
        </ul>
        <p className="text-sm text-ink-soft">
          <a className="underline" href="mailto:hello@safarios.example">
            hello@safarios.example
          </a>{' '}
          — tell us the trip you have in mind and we will come back with a price.
        </p>
        <Link to="/chat" className="text-sm font-semibold text-brand underline">
          Change the trip in the conversation
        </Link>
      </Card>
    );
  }

  if (reason === 'over_budget') {
    return (
      <Card className="flex flex-col gap-2">
        <SectionTitle>This trip costs more than your budget</SectionTitle>
        <p className="text-sm text-ink-soft">
          {budgetCents === null
            ? 'The itinerary is priced above the budget you gave us.'
            : `The itinerary is priced above the ${money(budgetCents)} you gave us.`}{' '}
          Ask us for a cheaper version — a lower hotel tier or one fewer park day usually closes the
          gap.
        </p>
        <Link to="/chat" className="text-sm font-semibold text-brand underline">
          Ask for a cheaper version
        </Link>
      </Card>
    );
  }

  return (
    <Card className="flex flex-col gap-2">
      <SectionTitle>
        {stillPlanning ? 'We are pricing your trip' : 'No quote on this trip'}
      </SectionTitle>
      <p className="text-sm text-ink-soft">
        {stillPlanning
          ? 'The planner is building the days and finance is pricing them. This page updates by itself — no need to reload.'
          : 'The current quote is not available in this view. If you expected one, contact us and an operator will quote it by hand.'}
      </p>
      <p className="text-sm text-ink-soft">
        <a className="underline" href="mailto:hello@safarios.example">
          hello@safarios.example
        </a>
      </p>
      <Link to="/chat" className="text-sm font-semibold text-brand underline">
        Back to the conversation
      </Link>
    </Card>
  );
}

function ClarificationCard({
  clarifications,
  draft,
  busy,
  error,
  onDraftChange,
  onSubmit,
}: {
  clarifications: readonly TripClarification[];
  draft: string;
  busy: boolean;
  error: string | null;
  onDraftChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <Card className="flex flex-col gap-3">
      <SectionTitle>Operator clarifications</SectionTitle>
      {clarifications.length === 0 ? (
        <p className="text-sm text-ink-soft">
          Need to adjust preferences or answer an operator question before quoting? Send a note
          here.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {clarifications.map((item) => (
            <li
              key={item.clarificationRef}
              className="rounded-lg border border-line bg-surface-muted p-3 text-sm"
            >
              <div className="flex items-center justify-between gap-2 text-xs text-ink-soft">
                <strong className="text-ink">
                  {item.authorType === 'operator' ? 'Operator' : 'You'} · {item.authorName}
                </strong>
                <span>{new Date(item.createdAt).toLocaleString()}</span>
              </div>
              <p className="mt-1 text-ink">{item.message}</p>
            </li>
          ))}
        </ul>
      )}
      {error === null ? null : (
        <Banner tone="error" title="Could not send reply">
          {error}
        </Banner>
      )}
      <form className="flex flex-col gap-2" onSubmit={onSubmit}>
        <TextArea
          aria-label="Clarification message"
          value={draft}
          rows={2}
          placeholder="Reply to operator questions or clarify trip details…"
          onChange={(event) => onDraftChange(event.target.value)}
        />
        <div>
          <Button type="submit" variant="secondary" busy={busy} disabled={draft.trim() === ''}>
            Send clarification reply
          </Button>
        </div>
      </form>
    </Card>
  );
}
