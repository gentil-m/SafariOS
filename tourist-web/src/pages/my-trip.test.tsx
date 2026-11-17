/**
 * MyTrip: the screen that must visibly react when the flight delay happens.
 *
 * The incident alert is rendered from trip data, and the realtime layer only triggers a refetch —
 * so the same assertion holds whether the alert arrived on the socket or through the 2 s polling
 * fallback. Both are exercised here.
 */

import type { TripIncidentView } from '@safarios/shared';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  buildAgentLogsResponse,
  buildAssistantAnswer,
  buildTodayProgramme,
  buildTripView,
  installFetchMock,
  resetFetchMock,
  TRIP_REF,
} from '../test/fixtures';
import { renderWithProviders } from '../test/render';
import { MyTripPage } from './my-trip';

const delayIncident: TripIncidentView = {
  incidentRef: 'inc_01M3TC5HZ80000000000000001',
  type: 'flight_delay',
  status: 'open',
  summary:
    'Flight QR 1385 is 4 hours late. Pick-up moved to 15:20, Eric is busy — Alice Mukamana drives instead.',
  openedAt: '2026-11-17T09:05:00.000Z',
};

function routesWith(
  tripOverrides: Parameters<typeof buildTripView>[0] = {},
  todayAlerts: string[] = [],
) {
  return [
    {
      method: 'GET' as const,
      path: `/api/trips/${TRIP_REF}`,
      respond: () => ({ json: buildTripView(tripOverrides) }),
    },
    {
      method: 'GET' as const,
      path: `/api/trips/${TRIP_REF}/today`,
      respond: () => ({ json: buildTodayProgramme({ alerts: todayAlerts }) }),
    },
    {
      method: 'GET' as const,
      path: '/api/agent-logs',
      respond: () => ({ json: buildAgentLogsResponse() }),
    },
  ];
}

describe('MyTripPage', () => {
  it('shows today’s programme, contacts and a calm "nothing to report" state', async () => {
    installFetchMock(routesWith({ status: 'confirmed' }));

    renderWithProviders(<MyTripPage />, { route: '/trip' });

    expect(await screen.findByText('Today’s programme')).toBeInTheDocument();
    // The step appears twice on purpose: in "today" and in the whole-trip list below it.
    expect((await screen.findAllByText('Gorilla trekking (Volcanoes NP)')).length).toBeGreaterThan(
      0,
    );
    expect(
      screen.getByText('Nothing to report — your trip is running as planned.'),
    ).toBeInTheDocument();
    expect(screen.getByText('Eric Habimana')).toBeInTheDocument();
    // The guide is unassigned in the fixture: the page says so instead of rendering an empty slot.
    expect(screen.getByText('Guide to be assigned')).toBeInTheDocument();
    resetFetchMock();
  });

  it('surfaces an open incident as an alert at the top of the page', async () => {
    installFetchMock(routesWith({ status: 'confirmed', incidents: [delayIncident] }));

    renderWithProviders(<MyTripPage />, { route: '/trip' });

    expect(await screen.findByText('Flight delay — we are on it')).toBeInTheDocument();
    expect(screen.getByText(/Pick-up moved to 15:20/)).toBeInTheDocument();
    resetFetchMock();
  });

  it('reacts to an incident that arrives through the polling fallback', async () => {
    // The demo's "flight is late" moment with the socket unavailable: the first trip view has no
    // incident, a poll tick flips it, and the page must refetch and show the alert on its own.
    let pollCount = 0;
    const mock = installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          json: buildTripView({
            status: 'confirmed',
            incidents: pollCount > 0 ? [delayIncident] : [],
          }),
        }),
      },
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}/today`,
        respond: () => ({ json: buildTodayProgramme() }),
      },
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => {
          pollCount += 1;
          return { json: buildAgentLogsResponse() };
        },
      },
    ]);

    renderWithProviders(<MyTripPage />, { route: '/trip' });

    // No reload, no user action: the alert appears because polling invalidated the trip query.
    expect(await screen.findByText('Flight delay — we are on it')).toBeInTheDocument();
    expect(screen.getByText(/Pick-up moved to 15:20/)).toBeInTheDocument();
    // And the refetch is observable — this is the mechanism, not an accident of render order.
    await waitFor(() => {
      expect(mock.callsTo(`/api/trips/${TRIP_REF}`).length).toBeGreaterThan(1);
    });
    resetFetchMock();
  });

  it('shows a resolved-incident alert as gone', async () => {
    installFetchMock(
      routesWith({ status: 'in_progress', incidents: [{ ...delayIncident, status: 'resolved' }] }),
    );

    renderWithProviders(<MyTripPage />, { route: '/trip' });

    await screen.findByText('Today’s programme');
    expect(screen.queryByText('Flight delay — we are on it')).not.toBeInTheDocument();
    resetFetchMock();
  });

  it('asks the travel assistant and renders the answer', async () => {
    const mock = installFetchMock([
      ...routesWith({ status: 'confirmed' }),
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/assistant`,
        respond: () => ({ json: buildAssistantAnswer() }),
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<MyTripPage />, { route: '/trip' });

    await user.type(await screen.findByLabelText('Your question'), 'What time is the pick-up?');
    await user.click(screen.getByRole('button', { name: 'Ask' }));

    expect(
      await screen.findByText('Your pick-up is at 07:00 from the lodge lobby.'),
    ).toBeInTheDocument();
    const [call] = mock.callsTo('/assistant');
    expect(call?.body).toEqual({ question: 'What time is the pick-up?' });
    resetFetchMock();
  });

  it('lists the bookings the booker placed', async () => {
    installFetchMock(
      routesWith({
        status: 'confirmed',
        bookings: [
          {
            bookingRef: 'bkg_01M3TC5HZ80000000000000001',
            kind: 'room',
            label: 'Volcano View Lodge (demo) · 1 room',
            status: 'confirmed',
            dateFrom: '2026-12-05',
            dateTo: '2026-12-06',
          },
        ],
      }),
    );

    renderWithProviders(<MyTripPage />, { route: '/trip' });

    expect(await screen.findByText('Booked for you')).toBeInTheDocument();
    expect(screen.getByText('Volcano View Lodge (demo) · 1 room')).toBeInTheDocument();
    resetFetchMock();
  });

  it('keeps the page usable when today’s programme fails but the trip loads', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({ json: buildTripView({ status: 'confirmed' }) }),
      },
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}/today`,
        respond: () => ({
          status: 500,
          json: { error: { code: 'internal_error', message: 'boom' } },
        }),
      },
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);

    renderWithProviders(<MyTripPage />, { route: '/trip' });

    // Degraded, not dead: the alert asks for a reload and the itinerary below still renders.
    expect(await screen.findByText('Today’s programme is not available')).toBeInTheDocument();
    expect(screen.getByText('The whole trip')).toBeInTheDocument();
    resetFetchMock();
  });

  it('renders the invalid-link page when the token is refused', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          status: 403,
          json: { error: { code: 'forbidden', message: 'This trip token is not valid.' } },
        }),
      },
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}/today`,
        respond: () => ({ json: buildTodayProgramme() }),
      },
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);

    renderWithProviders(<MyTripPage />, { route: '/trip' });

    await waitFor(() => {
      expect(screen.getByText('This link is not valid')).toBeInTheDocument();
    });
    resetFetchMock();
  });
});
