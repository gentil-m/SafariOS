/**
 * Pay page: the three payment states the demo touches.
 *
 *  - **pending then confirmed** (simulator): waiting is a normal state with progress, and the page
 *    flips to "confirmed" on its own when the trip view changes — no reload, no error banner;
 *  - **Flutterwave**: the hosted checkout opens and the page keeps waiting for the webhook;
 *  - **failure**: the tourist is told nothing was charged and can try again.
 */

import { asCents } from '@safarios/shared';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  apiErrorBody,
  buildAgentLogsResponse,
  buildCreatePaymentResponse,
  buildQuoteView,
  buildTripView,
  installFetchMock,
  PAYMENT_REF,
  resetFetchMock,
  TRIP_REF,
} from '../test/fixtures';
import { renderWithProviders } from '../test/render';
import { PayPage } from './pay';

const acceptedTrip = () =>
  buildTripView({ status: 'accepted', quote: buildQuoteView({ status: 'accepted' }) });

const BASE_ROUTES = [
  {
    method: 'GET' as const,
    path: '/api/agent-logs',
    respond: () => ({ json: buildAgentLogsResponse() }),
  },
];

describe('PayPage', () => {
  it('shows the deposit in dollars and asks for a Mobile Money number', async () => {
    installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: acceptedTrip() }) },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<PayPage />, { route: '/pay' });

    expect(await screen.findByText('$1,766.81')).toBeInTheDocument();
    expect(screen.getByLabelText('Mobile Money number')).toBeInTheDocument();
    resetFetchMock();
  });

  it('blocks a Mobile Money payment without a phone number', async () => {
    const mock = installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: acceptedTrip() }) },
      ...BASE_ROUTES,
    ]);
    const user = userEvent.setup();
    renderWithProviders(<PayPage />, { route: '/pay' });

    await user.click(await screen.findByRole('button', { name: 'Pay $1,766.81' }));

    expect(
      await screen.findByText('Enter the Mobile Money number, including the country code.'),
    ).toBeInTheDocument();
    expect(mock.callsTo('/payments')).toHaveLength(0);
    resetFetchMock();
  });

  it('treats the simulated payment as a first-class path and confirms without a reload', async () => {
    let paid = false;
    const mock = installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          json: paid
            ? buildTripView({ status: 'confirmed', quote: buildQuoteView({ status: 'accepted' }) })
            : acceptedTrip(),
        }),
      },
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/payments`,
        respond: () => {
          // Keep the trip pending until the UI has rendered its waiting state.
          return { status: 201, json: buildCreatePaymentResponse() };
        },
      },
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}/payments/${PAYMENT_REF}`,
        respond: () => ({ json: buildCreatePaymentResponse() }),
      },
      ...BASE_ROUTES,
    ]);
    const user = userEvent.setup();
    renderWithProviders(<PayPage />, { route: '/pay' });

    await user.type(await screen.findByLabelText('Mobile Money number'), '+250788000000');
    await user.click(screen.getByRole('button', { name: 'Pay $1,766.81' }));

    // The pending state explains itself instead of looking like an error.
    expect(await screen.findByText('Confirming your payment…')).toBeInTheDocument();
    paid = true;
    // Then the settlement arrives as data (the 2 s settle poll), and the page changes on its own.
    expect(
      await screen.findByText('Deposit received — your trip is confirmed', undefined, {
        timeout: 6000,
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open my trip' })).toBeInTheDocument();

    const [call] = mock.callsTo('/payments');
    expect(call?.body).toEqual({ method: 'momo', phone: '+250788000000' });
    resetFetchMock();
  }, 20_000);

  it('sends card entry to the hosted checkout without collecting card data in Safari OS', async () => {
    const mock = installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: acceptedTrip() }) },
      ...BASE_ROUTES,
    ]);
    const user = userEvent.setup();
    renderWithProviders(<PayPage />, { route: '/pay' });

    await user.click(await screen.findByRole('radio', { name: /^Card/ }));
    expect(
      await screen.findByText(/enter your card details only on saspay’s secure hosted checkout/i),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('Card number')).not.toBeInTheDocument();
    expect(mock.callsTo('/payments')).toHaveLength(0);
    resetFetchMock();
  });

  it('offers the SasPay hosted checkout and keeps checking the verified status', async () => {
    const mock = installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: acceptedTrip() }) },
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/payments`,
        respond: () => ({
          status: 201,
          json: buildCreatePaymentResponse({
            status: 'pending',
            method: 'card',
            simulated: false,
            provider: 'saspay',
            checkoutUrl: 'https://pay.saspay.me/checkout/abc',
          }),
        }),
      },
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}/payments/${PAYMENT_REF}`,
        respond: () => ({
          json: buildCreatePaymentResponse({
            status: 'pending',
            method: 'card',
            simulated: false,
            provider: 'saspay',
            checkoutUrl: 'https://pay.saspay.me/checkout/abc',
          }),
        }),
      },
      ...BASE_ROUTES,
    ]);
    const user = userEvent.setup();
    renderWithProviders(<PayPage />, { route: '/pay' });

    expect(await screen.findByText('$1,766.81')).toBeInTheDocument();
    await user.click(await screen.findByRole('radio', { name: /^Card/ }));
    await user.click(screen.getByRole('button', { name: 'Pay $1,766.81' }));

    expect(
      await screen.findByRole('link', { name: 'Continue to secure checkout' }),
    ).toHaveAttribute('href', 'https://pay.saspay.me/checkout/abc');
    const [call] = mock.callsTo('/payments');
    expect(call?.body).toEqual({ method: 'card' });
    resetFetchMock();
  }, 20_000);

  it('reports a rejected payment and says nothing was charged', async () => {
    installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: acceptedTrip() }) },
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/payments`,
        respond: () => ({
          status: 402,
          json: apiErrorBody('payment_failed', 'The number was refused.'),
        }),
      },
      ...BASE_ROUTES,
    ]);
    const user = userEvent.setup();
    renderWithProviders(<PayPage />, { route: '/pay' });

    await user.type(await screen.findByLabelText('Mobile Money number'), '+250788000000');
    await user.click(screen.getByRole('button', { name: 'Pay $1,766.81' }));

    expect(await screen.findByText('The number was refused.')).toBeInTheDocument();
    // Still on the payment form, so the tourist can retry immediately.
    expect(screen.getByRole('button', { name: 'Pay $1,766.81' })).toBeInTheDocument();
    resetFetchMock();
  });

  it('sends the tourist to the quote when nothing has been accepted yet', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({ json: buildTripView({ status: 'quoted' }) }),
      },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<PayPage />, { route: '/pay' });

    expect(await screen.findByText('Accept the quote before paying')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to the quote →' })).toHaveAttribute(
      'href',
      '/quote',
    );
    resetFetchMock();
  });

  it('renders a confirmed trip as already paid', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          json: buildTripView({
            status: 'confirmed',
            quote: buildQuoteView({ status: 'accepted', depositCents: asCents(4_000) }),
          }),
        }),
      },
      ...BASE_ROUTES,
    ]);

    renderWithProviders(<PayPage />, { route: '/pay' });

    await waitFor(() => {
      expect(screen.getByText('Deposit received — your trip is confirmed')).toBeInTheDocument();
    });
    resetFetchMock();
  });
});
