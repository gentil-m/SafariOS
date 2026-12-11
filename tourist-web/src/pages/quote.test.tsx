/**
 * Quote page: money rendering, tourist notes next to the route, and the accept flow.
 *
 * The money assertions are the point: the API sends integer cents, and the payable amount is the
 * complete trip total, not a partial deposit.
 */

import { asCents } from '@safarios/shared';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect } from 'react';
import { describe, expect, it } from 'vitest';
import { useTripQuery } from '../hooks/use-trip-queries';
import { isAccessError } from '../lib/api';
import { loadTripSession } from '../lib/session';
import { useTripSession } from '../lib/trip-session-context';
import {
  apiErrorBody,
  buildAcceptQuoteResponse,
  buildAgentLogsResponse,
  buildQuoteView,
  buildTripView,
  installFetchMock,
  resetFetchMock,
  TRIP_REF,
} from '../test/fixtures';
import { renderWithProviders } from '../test/render';
import { QuotePage } from './quote';

function ClearSessionOnTripAccessError() {
  const trip = useTripQuery();
  const { clear } = useTripSession();

  useEffect(() => {
    if (trip.isError && isAccessError(trip.error)) clear();
  }, [clear, trip.error, trip.isError]);

  return null;
}

const BASE_ROUTES = [
  {
    method: 'GET' as const,
    path: '/api/agent-logs',
    respond: () => ({ json: buildAgentLogsResponse() }),
  },
];

describe('QuotePage', () => {
  it('renders integer cents as dollars and never as a raw number', async () => {
    installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: buildTripView() }) },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<QuotePage />, { route: '/quote' });

    // Both the quote total and amount due are the full $5,889.38, formatted from cents.
    expect(await screen.findAllByText('$5,889.38')).toHaveLength(2);
    // The raw cents value must not appear anywhere: that is the bug this test exists for.
    expect(screen.queryByText('588938')).not.toBeInTheDocument();
    expect(screen.queryByText('$588938.00')).not.toBeInTheDocument();
    resetFetchMock();
  });

  it('shows the tourist notes next to the itinerary and in the "good to know" list', async () => {
    installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: buildTripView() }) },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<QuotePage />, { route: '/quote' });

    // The same note appears on the itinerary step, on the quote line, and in "good to know":
    // that repetition is intentional — the note belongs next to whatever the tourist is reading.
    expect(
      (await screen.findAllByText('Long drive: water, breaks, motion sickness.')).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText('Passport required at the park gate.').length).toBeGreaterThan(0);
    expect(screen.getByText('Good to know')).toBeInTheDocument();
    resetFetchMock();
  });

  it('accepts the quote and points at the payment page', async () => {
    let accepted = false;
    const mock = installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          json: buildTripView({
            status: accepted ? 'accepted' : 'quoted',
            quote: buildQuoteView({ status: accepted ? 'accepted' : 'sent' }),
          }),
        }),
      },
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/quote/accept`,
        respond: () => {
          accepted = true;
          return { json: buildAcceptQuoteResponse() };
        },
      },
      ...BASE_ROUTES,
    ]);
    const user = userEvent.setup();
    renderWithProviders(<QuotePage />, { route: '/quote' });

    await user.click(await screen.findByRole('button', { name: 'Accept this quote' }));

    expect(await screen.findByText('Premium quote accepted')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Pay the full amount' })).toHaveAttribute(
      'href',
      '/deposit',
    );
    const [call] = mock.callsTo('/quote/accept');
    expect(call?.body).toEqual({ quoteRef: 'quo_01M3TC5HZ80000000000000001' });
    resetFetchMock();
  });

  it('explains a superseded quote and refuses nothing silently', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          json: buildTripView({ quote: buildQuoteView({ status: 'superseded' }) }),
        }),
      },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<QuotePage />, { route: '/quote' });

    expect(await screen.findByText('This version has been replaced')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept this quote' })).not.toBeInTheDocument();
    resetFetchMock();
  });

  it('shows the conflict message when the backend refuses the accept', async () => {
    installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: buildTripView() }) },
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/quote/accept`,
        respond: () => ({
          status: 409,
          json: apiErrorBody('conflict', 'This quote has been superseded by a newer version.'),
        }),
      },
      ...BASE_ROUTES,
    ]);
    const user = userEvent.setup();
    renderWithProviders(<QuotePage />, { route: '/quote' });

    await user.click(await screen.findByRole('button', { name: 'Accept this quote' }));

    expect(
      await screen.findByText('This quote has been superseded by a newer version.'),
    ).toBeInTheDocument();
    resetFetchMock();
  });

  it('says the trip is being priced while there is no quote yet', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({ json: buildTripView({ status: 'draft', quote: null }) }),
      },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<QuotePage />, { route: '/quote' });

    expect(await screen.findByText('We are pricing your trip')).toBeInTheDocument();
    resetFetchMock();
  });

  /**
   * R8: a route missing from `trajets` is never priced — the tourist must be told which leg is
   * not sold, and offered the operator, rather than left waiting for a quote that cannot come.
   * This is the behaviour the generic "no quote" screen used to hide.
   */
  it('names the route we do not operate instead of waiting for a quote', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          json: buildTripView({
            quote: null,
            quoteUnavailableReason: 'route_not_offered',
            unroutable: [{ from: 'Kigali', to: 'Goma', why: 'missing', day: 3 }],
          }),
        }),
      },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<QuotePage />, { route: '/quote' });

    expect(await screen.findByText('We do not operate this route yet')).toBeInTheDocument();
    expect(screen.getByText(/Kigali → Goma/)).toBeInTheDocument();
    expect(screen.getByText(/Day 3/)).toBeInTheDocument();
    // The operator contact must be reachable from here, not buried elsewhere.
    expect(screen.getByRole('link', { name: 'hello@safarios.example' })).toHaveAttribute(
      'href',
      'mailto:hello@safarios.example',
    );
    resetFetchMock();
  });

  it('says the trip is over budget and offers a cheaper version', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          json: buildTripView({
            quote: null,
            quoteUnavailableReason: 'over_budget',
            budgetCents: asCents(400_000),
          }),
        }),
      },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<QuotePage />, { route: '/quote' });

    expect(await screen.findByText('This trip costs more than your budget')).toBeInTheDocument();
    // The budget is shown in dollars, never as raw cents.
    expect(screen.getByText(/\$4,000\.00/)).toBeInTheDocument();
    resetFetchMock();
  });

  it('renders the invalid-link page for an access failure, never a blank screen', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          status: 403,
          json: apiErrorBody('forbidden', 'This trip token is not valid.'),
        }),
      },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(
      <>
        <QuotePage />
        <ClearSessionOnTripAccessError />
      </>,
      { route: '/quote' },
    );

    // A 403 is not retryable: the tourist gets the dedicated page with two ways forward.
    expect(await screen.findByText('This link is not valid')).toBeInTheDocument();
    await waitFor(() => expect(loadTripSession()).toBeNull());
    expect(screen.getByText('This link is not valid')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start a new request' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    // And no raw error text leaks onto the page.
    expect(screen.queryByText('This trip token is not valid.')).not.toBeInTheDocument();
    resetFetchMock();
  });

  it('offers a retry when the backend is unreachable', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => {
          throw new TypeError('Failed to fetch');
        },
      },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<QuotePage />, { route: '/quote' });

    expect(await screen.findByText('We could not load your quote')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    resetFetchMock();
  });

  it('formats a small full-trip payment without losing the cents', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          json: buildTripView({
            quote: buildQuoteView({
              depositCents: asCents(4_000),
              totalCents: asCents(40_000),
            }),
          }),
        }),
      },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<QuotePage />, { route: '/quote' });

    // The full amount due is the quote total ($400.00), never a 10% deposit.
    expect(await screen.findAllByText('$400.00')).toHaveLength(2);
    resetFetchMock();
  });
});
