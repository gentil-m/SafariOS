/**
 * The 5-minute demo path, as one test (§16 of prompt.md, left half).
 *
 * request → itinerary + quote → adjust → accept → pay → MyTrip → an incident arrives live
 *
 * It runs the real route table and the real providers, with `fetch` mocked by one stateful fake
 * backend and the WebSocket deliberately unavailable so the polling fallback carries the live
 * update. If this test passes, the demo half the tourist sees is wired end to end.
 */

import { asCents, type QuoteView, type TripIncidentView, type TripStatus } from '@safarios/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AppShell } from '../components/app-shell';
import { ChatPage } from '../pages/chat';
import { HomePage } from '../pages/home';
import { MyTripPage } from '../pages/my-trip';
import { PayPage } from '../pages/pay';
import { QuotePage } from '../pages/quote';
import {
  buildAcceptQuoteResponse,
  buildAgentLogsResponse,
  buildAssistantAnswer,
  buildCreatePaymentResponse,
  buildQuoteView,
  buildTodayProgramme,
  buildTripRequestResponse,
  buildTripView,
  installFetchMock,
  resetFetchMock,
  TRIP_REF,
} from '../test/fixtures';
import { renderWithProviders } from '../test/render';

const delayIncident: TripIncidentView = {
  incidentRef: 'inc_01M3TC5HZ80000000000000001',
  type: 'flight_delay',
  status: 'open',
  summary: 'Flight QR 1385 is 4 hours late. Pick-up moved to 15:20; Alice Mukamana drives instead.',
  openedAt: '2026-11-17T09:05:00.000Z',
};

/** Where the scripted demo has got to. */
interface DemoState {
  created: boolean;
  adjusted: boolean;
  accepted: boolean;
  paid: boolean;
  incident: boolean;
  polls: number;
}

/**
 * A tiny stateful backend: each step of the demo advances it, so the assertions are about what the
 * tourist sees after the backend changed — not about a frozen fixture.
 */
/** The trip status the demo backend reports at each step, in one readable mapping. */
function statusFor(state: DemoState): TripStatus {
  if (state.paid) return 'confirmed';
  if (state.accepted) return 'accepted';
  if (state.adjusted || state.created) return 'quoted';
  return 'draft';
}

/** Quote v1 before the adjustment, v2 after it (and accepted once she pays). */
function quoteFor(state: DemoState): QuoteView | null {
  if (!state.created) return null;
  if (!state.adjusted) return buildQuoteView({ version: 1 });
  return buildQuoteView({
    version: 2,
    totalCents: asCents(512_000),
    depositCents: asCents(153_600),
    status: state.accepted || state.paid ? 'accepted' : 'sent',
  });
}

function createDemoBackend() {
  const state: DemoState = {
    created: false,
    adjusted: false,
    accepted: false,
    paid: false,
    incident: false,
    polls: 0,
  };

  const trip = () =>
    buildTripView({
      status: statusFor(state),
      quote: quoteFor(state),
      incidents: state.incident ? [delayIncident] : [],
    });

  const routes = [
    {
      method: 'GET' as const,
      path: '/api/agent-logs',
      respond: () => {
        state.polls += 1;
        // The demo's plot twist lands on the first poll after the payment.
        if (state.paid && state.polls >= 2) state.incident = true;
        return { json: buildAgentLogsResponse() };
      },
    },
    {
      method: 'POST' as const,
      path: '/api/trips/request',
      respond: () => {
        state.created = true;
        return { status: 201, json: buildTripRequestResponse() };
      },
    },
    { method: 'GET' as const, path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: trip() }) },
    {
      method: 'GET' as const,
      path: `/api/trips/${TRIP_REF}/today`,
      respond: () => ({ json: buildTodayProgramme() }),
    },
    {
      method: 'POST' as const,
      path: `/api/trips/${TRIP_REF}/messages`,
      respond: () => {
        state.adjusted = true;
        return { status: 202, json: { runId: 'run_2' } };
      },
    },
    {
      method: 'POST' as const,
      path: `/api/trips/${TRIP_REF}/quote/accept`,
      respond: () => {
        state.accepted = true;
        return { json: buildAcceptQuoteResponse(153_600) };
      },
    },
    {
      method: 'POST' as const,
      path: `/api/trips/${TRIP_REF}/payments`,
      respond: () => {
        // The simulator confirms immediately for the test: the settled state is a data change.
        state.paid = true;
        return { status: 201, json: buildCreatePaymentResponse({ amountCents: 153_600 as never }) };
      },
    },
    {
      method: 'POST' as const,
      path: `/api/trips/${TRIP_REF}/assistant`,
      respond: () => ({ json: buildAssistantAnswer() }),
    },
  ];

  return { state, routes };
}

function DemoApp() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<HomePage />} />
        <Route path="chat" element={<ChatPage />} />
        <Route path="quote" element={<QuotePage />} />
        <Route path="pay" element={<PayPage />} />
        <Route path="trip" element={<MyTripPage />} />
      </Route>
    </Routes>
  );
}

describe('the 5-minute demo path', () => {
  it('goes request → quote → adjust → accept → pay → live incident', async () => {
    const backend = createDemoBackend();
    installFetchMock(backend.routes);
    const user = userEvent.setup();
    renderWithProviders(<DemoApp />, { withSession: false, route: '/chat' });

    /* 0:30 — Sarah describes the trip. ---------------------------------- */
    await user.type(
      await screen.findByLabelText('Your trip'),
      '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000.',
    );
    await user.type(screen.getByLabelText('Your name'), 'Sarah Miller');
    await user.type(screen.getByLabelText('Email'), 'sarah@example.com');
    await user.click(screen.getByRole('button', { name: 'Send my request' }));

    // The trip exists, and the quote is summarised in the conversation.
    expect(await screen.findByText('Quote v1')).toBeInTheDocument();
    expect(screen.getByText('$5,889.38')).toBeInTheDocument();

    /* 1:30 — she adjusts: a cheaper hotel in Rubavu. -------------------- */
    await user.type(screen.getByLabelText('Ask for a change'), 'cheaper hotel in Rubavu');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    // Quote v2 replaces v1 in the summary.
    await waitFor(() => {
      expect(screen.getByText('Quote v2')).toBeInTheDocument();
    });

    /* 2:00 — she opens the quote and accepts it. ------------------------ */
    await user.click(
      screen.getByRole('link', { name: 'See the day-by-day itinerary and the full quote →' }),
    );
    const accept = await screen.findByRole('button', { name: 'Accept this quote' });
    await user.click(accept);
    expect(await screen.findByText('Quote accepted')).toBeInTheDocument();

    /* 2:00–2:45 — she pays the deposit (simulator). --------------------- */
    await user.click(screen.getByRole('link', { name: 'Pay the deposit' }));
    await user.type(await screen.findByLabelText('Mobile Money number'), '+250788000000');
    await user.click(screen.getByRole('button', { name: 'Pay $1,536.00' }));

    expect(
      await screen.findByText('Deposit received — your trip is confirmed'),
    ).toBeInTheDocument();

    /* 2:45–3:45 — My Trip, where the plot twist must land. -------------- */
    await user.click(screen.getByRole('button', { name: 'Open my trip' }));

    // Today's programme and the driver are on screen…
    expect(await screen.findByText('Today’s programme')).toBeInTheDocument();
    expect(screen.getByText('Eric Habimana')).toBeInTheDocument();

    // …then the delay appears without a reload, carried by the polling fallback. The fallback
    // ticks every 2 s, so this waits longer than the default assertion timeout on purpose.
    const alerts = await screen.findByRole('region', { name: 'Alerts' }, { timeout: 5000 });
    expect(
      await within(alerts).findByText('Flight delay — we are on it', undefined, {
        timeout: 12_000,
      }),
    ).toBeInTheDocument();
    expect(within(alerts).getByText(/Pick-up moved to 15:20/)).toBeInTheDocument();

    /* 3:45 — she asks the assistant what it means for her. -------------- */
    await user.type(screen.getByLabelText('Your question'), 'What time is the pick-up now?');
    await user.click(screen.getByRole('button', { name: 'Ask' }));
    expect(
      await screen.findByText('Your pick-up is at 07:00 from the lodge lobby.'),
    ).toBeInTheDocument();

    resetFetchMock();
  }, 30_000);
});
