/**
 * MyTrip — the living trip (§B.5).
 *
 * This is the screen that has to visibly react when the demo's flight delay happens, so it is
 * built around three sources that all survive a reload:
 *
 *  1. today's programme (`GET /api/trips/:ref/today`);
 *  2. the alerts and incidents carried by the trip view (`GET /api/trips/:ref`);
 *  3. the Travel Assistant (`POST /api/trips/:ref/assistant`).
 *
 * The alerts are rendered from the trip data, not from the realtime event: the socket only
 * triggers a refetch (see `use-trip-realtime`), so a reloaded page shows the same alert as a live
 * one. That is what makes the incident demonstration reliable.
 */

import type { TodayProgramme, TripIncidentView, TripView } from '@safarios/shared';
import type { UseQueryResult } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';
import { AgentActivityPanel } from '../components/agent-activity-panel';
import { TripError, TripLoading } from '../components/trip-load-fallback';
import { ItineraryDays } from '../components/trip-steps';
import {
  Banner,
  Button,
  Card,
  EmptyState,
  LoadingBlock,
  Pill,
  SectionTitle,
  TextArea,
} from '../components/ui';
import { useAskAssistant, useTodayQuery, useTripQuery } from '../hooks/use-trip-queries';
import { isApiError, isUnreachable } from '../lib/api';
import { dateRange, longDay, money, TRIP_STATUS_LABELS } from '../lib/format';
import { useRealtime } from '../lib/realtime-context';
import { useTripSession } from '../lib/trip-session-context';

const INCIDENT_LABEL: Record<TripIncidentView['type'], string> = {
  flight_delay: 'Flight delay',
  vehicle_breakdown: 'Vehicle breakdown',
  park_closed: 'Park closed',
};

interface AssistantTurn {
  id: string;
  question: string;
  answer: string;
}

export function MyTripPage() {
  const { session, clear } = useTripSession();
  const trip = useTripQuery();
  const today = useTodayQuery();
  const askAssistant = useAskAssistant();
  const { status: realtimeStatus } = useRealtime();

  const [question, setQuestion] = useState('');
  const [turns, setTurns] = useState<AssistantTurn[]>([]);
  const [askError, setAskError] = useState<string | null>(null);

  if (session === null) {
    return (
      <EmptyState title="No trip on this device yet">
        <p>Describe your trip and it will appear here — today’s programme, contacts and alerts.</p>
        <Link className="font-semibold text-brand underline" to="/trip">
          Describe my trip →
        </Link>
        <Link className="font-semibold text-brand underline" to="/requests">
          View my travel requests →
        </Link>
      </EmptyState>
    );
  }

  if (trip.isPending) return <TripLoading label="Loading your trip…" />;
  if (trip.isError) return <TripError query={trip} title="We could not load your trip" />;

  const view = trip.data;
  const openIncidents = view.incidents.filter((incident) => incident.status !== 'resolved');

  async function handleAsk(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const text = question.trim();
    if (text === '') return;
    setAskError(null);
    setQuestion('');
    try {
      const answer = await askAssistant.mutateAsync(text);
      setTurns((current) => [
        ...current,
        { id: `turn_${String(Date.now())}`, question: text, answer: answer.answer },
      ]);
    } catch (error) {
      setAskError(
        isApiError(error)
          ? error.message
          : 'The travel assistant did not answer. Please try again in a moment.',
      );
    }
  }

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-black tracking-tight">{view.title}</h1>
          <Pill
            tone={
              view.status === 'confirmed' || view.status === 'in_progress' ? 'brand' : 'neutral'
            }
          >
            {TRIP_STATUS_LABELS[view.status] ?? view.status}
          </Pill>
        </div>
        <p className="text-sm text-ink-soft">
          {dateRange(view.startDate, view.endDate)} · {String(view.pax)} traveller(s)
        </p>
        <TripTotal view={view} />
        <p className="text-xs text-ink-soft">
          {realtimeStatus === 'connected'
            ? 'Live updates on'
            : realtimeStatus === 'polling'
              ? 'Live updates via 2-second refresh'
              : 'Reconnecting…'}
        </p>
      </header>

      {/* Alerts come first: a delay is the one thing a tourist must not have to scroll for. */}
      <AlertsSection incidents={openIncidents} todayAlerts={today.data?.alerts ?? []} />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <div className="flex flex-col gap-5">
          <TodaySection today={today} />

          <section aria-labelledby="itinerary-title" className="flex flex-col gap-3">
            <SectionTitle id="itinerary-title">The whole trip</SectionTitle>
            <ItineraryDays steps={view.steps} />
          </section>

          <AssistantSection
            turns={turns}
            question={question}
            askError={askError}
            asking={askAssistant.isPending}
            onQuestionChange={setQuestion}
            onAsk={handleAsk}
          />
        </div>

        <aside className="flex flex-col gap-4">
          <ContactsCard view={view} />
          <BookingsCard view={view} />
          <AgentActivityPanel compact />
          <div className="flex flex-col gap-2 text-sm">
            <Link to="/quote" className="font-semibold text-brand underline">
              Quote and itinerary
            </Link>
            <button type="button" className="self-start text-ink-soft underline" onClick={clear}>
              Start another trip on this device
            </button>
          </div>
        </aside>
      </div>
    </div>
  );
}

/**
 * Open incidents first, then the alerts the Trip Monitor attached to today's programme.
 * Both are rendered from data, so a reload shows what a live event showed.
 */
function AlertsSection({
  incidents,
  todayAlerts,
}: {
  incidents: readonly TripIncidentView[];
  todayAlerts: readonly string[];
}) {
  return (
    <section aria-labelledby="alerts-title" className="flex flex-col gap-2">
      <SectionTitle id="alerts-title">Alerts</SectionTitle>
      {incidents.length === 0 ? (
        <p className="text-sm text-ink-soft">
          Nothing to report — your trip is running as planned.
        </p>
      ) : (
        <ul className="flex flex-col gap-2">
          {incidents.map((incident) => (
            <li key={incident.incidentRef}>
              <Banner
                tone={incident.status === 'needs_operator' ? 'warning' : 'info'}
                title={`${INCIDENT_LABEL[incident.type]} — we are on it`}
              >
                {incident.summary === ''
                  ? 'Our team is reorganising today’s programme. Details follow here.'
                  : incident.summary}
              </Banner>
            </li>
          ))}
        </ul>
      )}
      {todayAlerts.length === 0 ? null : (
        <ul className="flex flex-col gap-1 pl-1 text-sm text-ink-soft">
          {todayAlerts.map((alert) => (
            <li key={alert}>• {alert}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Today's programme, with its own loading / error / empty states. */
function TodaySection({ today }: { today: UseQueryResult<TodayProgramme> }) {
  return (
    <section aria-labelledby="today-title" className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-2">
        <SectionTitle id="today-title">Today’s programme</SectionTitle>
        {today.data === undefined ? null : (
          <span className="text-xs text-ink-soft">
            {longDay(today.data.date)}
            {today.data.dayNumber === null ? '' : ` · day ${String(today.data.dayNumber)}`}
          </span>
        )}
      </div>
      <TodayBody today={today} />
    </section>
  );
}

function TodayBody({ today }: { today: UseQueryResult<TodayProgramme> }) {
  if (today.isPending) return <LoadingBlock label="Loading today’s programme…" />;

  if (today.isError) {
    return (
      <Banner tone="warning" title="Today’s programme is not available">
        {isUnreachable(today.error)
          ? 'We could not reach Safari OS. Your full itinerary is below.'
          : 'Reload the page to try again.'}
      </Banner>
    );
  }

  if (today.data.steps.length === 0) {
    return (
      <p className="text-sm text-ink-soft">
        No steps are planned for today. Tomorrow’s programme appears the day before.
      </p>
    );
  }

  return <ItineraryDays steps={today.data.steps} />;
}

/** The Travel Assistant: a short conversational box, answers kept for this page view only. */
function AssistantSection({
  turns,
  question,
  askError,
  asking,
  onQuestionChange,
  onAsk,
}: {
  turns: readonly AssistantTurn[];
  question: string;
  askError: string | null;
  asking: boolean;
  onQuestionChange: (value: string) => void;
  onAsk: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <section aria-labelledby="assistant-title" className="flex flex-col gap-3">
      <SectionTitle id="assistant-title">Ask the travel assistant</SectionTitle>
      <Card className="flex flex-col gap-3">
        {turns.length === 0 ? (
          <p className="text-sm text-ink-soft">
            Ask anything about your trip — “what time is the pick-up tomorrow?”, “do I need cash for
            the permits?”.
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {turns.map((turn) => (
              <li key={turn.id} className="flex flex-col gap-1">
                <p className="self-end rounded-2xl bg-brand px-3 py-2 text-sm text-white">
                  {turn.question}
                </p>
                <p className="self-start rounded-2xl bg-surface-muted px-3 py-2 text-sm">
                  {turn.answer}
                </p>
              </li>
            ))}
          </ul>
        )}

        {askError === null ? null : (
          <Banner tone="error" title="The assistant could not answer">
            {askError}
          </Banner>
        )}

        <form className="flex flex-col gap-2" onSubmit={onAsk}>
          <label htmlFor="assistant-question" className="text-sm font-medium">
            Your question
          </label>
          <TextArea
            id="assistant-question"
            name="question"
            className="min-h-16"
            value={question}
            placeholder="What time is the pick-up tomorrow?"
            onChange={(event) => onQuestionChange(event.target.value)}
            required
          />
          <Button
            type="submit"
            busy={asking}
            disabled={question.trim() === ''}
            className="self-start"
          >
            Ask
          </Button>
        </form>
      </Card>
    </section>
  );
}

/** Driver and guide contacts: the tourist's phone call in an emergency. */
function ContactsCard({ view }: { view: TripView }) {
  const { contacts } = view;
  return (
    <Card className="flex flex-col gap-3">
      <SectionTitle>Who to call</SectionTitle>
      <ul className="flex flex-col gap-3 text-sm">
        <li>
          <p className="font-semibold">{contacts.operatorName}</p>
          <p className="text-xs text-ink-soft">Your travel agency</p>
          <ContactLinks phone={contacts.operatorPhone} email={contacts.operatorEmail} />
        </li>
        <li>
          <p className="font-semibold">{contacts.driver?.name ?? 'Driver to be assigned'}</p>
          <p className="text-xs text-ink-soft">Driver</p>
          {contacts.driver === null ? null : (
            <ContactLinks phone={contacts.driver.phone} email={null} />
          )}
        </li>
        <li>
          <p className="font-semibold">{contacts.guide?.name ?? 'Guide to be assigned'}</p>
          <p className="text-xs text-ink-soft">Guide</p>
          {contacts.guide === null ? null : (
            <ContactLinks phone={contacts.guide.phone} email={null} />
          )}
        </li>
      </ul>
    </Card>
  );
}

function ContactLinks({ phone, email }: { phone: string | null; email: string | null }) {
  if (phone === null && email === null) {
    return <p className="text-xs text-ink-soft">Details confirmed before departure.</p>;
  }
  return (
    <p className="mt-1 flex flex-wrap gap-3 text-sm">
      {phone === null ? null : (
        <a className="font-semibold text-brand underline" href={`tel:${phone.replace(/\s+/g, '')}`}>
          {phone}
        </a>
      )}
      {email === null ? null : (
        <a className="font-semibold text-brand underline" href={`mailto:${email}`}>
          {email}
        </a>
      )}
    </p>
  );
}

/** Holds the Booker placed: rooms, permits, vehicle, driver, guide. */
function BookingsCard({ view }: { view: TripView }) {
  if (view.bookings.length === 0) return null;
  return (
    <Card className="flex flex-col gap-3">
      <SectionTitle>Booked for you</SectionTitle>
      <ul className="flex flex-col divide-y divide-line text-sm">
        {view.bookings.map((booking) => (
          <li key={booking.bookingRef} className="flex items-start justify-between gap-2 py-2">
            <div className="min-w-0">
              <p className="truncate font-medium">{booking.label}</p>
              <p className="text-xs text-ink-soft">
                {booking.dateFrom === booking.dateTo
                  ? booking.dateFrom
                  : `${booking.dateFrom} → ${booking.dateTo}`}
              </p>
            </div>
            <Pill tone={booking.status === 'confirmed' ? 'brand' : 'neutral'}>
              {booking.status}
            </Pill>
          </li>
        ))}
      </ul>
    </Card>
  );
}

/**
 * The money, at a glance, without leaving MyTrip: total and deposit from the trip's current quote.
 * Renderable only when a quote exists; the page decides where it sits.
 */
export function TripTotal({ view }: { view: TripView }) {
  if (view.quote === null) return null;
  return (
    <p className="text-xs text-ink-soft">
      Total {money(view.quote.totalCents)} · deposit {money(view.quote.depositCents)}
    </p>
  );
}
