/**
 * Pay page: the three payment states the demo touches.
 *
 *  - **pending then confirmed** (simulator): waiting is a normal state with progress, and the page
 *    flips to "confirmed" on its own when the trip view changes — no reload, no error banner;
 *  - **Flutterwave**: the hosted checkout opens and the page keeps waiting for the webhook;
 *  - **failure**: the tourist is told nothing was charged and can try again.
 */

import { asCents, demoCardPaymentDetails } from '@safarios/shared';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  apiErrorBody,
  buildAgentLogsResponse,
  buildCreatePaymentResponse,
  buildQuoteView,
  buildTripView,
  installFetchMock,
  resetFetchMock,
  TRIP_REF,
} from '../test/fixtures';
import { renderWithProviders } from '../test/render';
import { PayPage } from './pay';

const acceptedTrip = () =>
  buildTripView({ status: 'accepted', quote: buildQuoteView({ status: 'accepted' }) });

async function fillCardForm(
  user: ReturnType<typeof userEvent.setup>,
): Promise<ReturnType<typeof demoCardPaymentDetails>> {
  const card = demoCardPaymentDetails();
  await user.click(await screen.findByRole('radio', { name: /^Card/ }));
  await user.type(screen.getByLabelText('Name on card'), card.cardholderName);
  await user.type(screen.getByLabelText('Card number'), '4242424242424242');
  await user.type(screen.getByLabelText('Expiry'), `${card.expMonth}${card.expYear}`);
  await user.type(screen.getByLabelText('Security code (CVC)'), '123');
  await user.type(screen.getByLabelText('Street address'), card.billing.street);
  await user.type(screen.getByLabelText('City'), card.billing.city);
  await user.type(screen.getByLabelText('Postal code'), card.billing.postal);
  await user.type(screen.getByLabelText('Country'), card.billing.country);
  return card;
}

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
          // The simulator confirms a few seconds later, not in the same tick: the pending state
          // must be visible first, and the settled state must arrive as data.
          setTimeout(() => {
            paid = true;
          }, 300);
          return { status: 201, json: buildCreatePaymentResponse() };
        },
      },
      ...BASE_ROUTES,
    ]);
    const user = userEvent.setup();
    renderWithProviders(<PayPage />, { route: '/pay' });

    await user.type(await screen.findByLabelText('Mobile Money number'), '+250788000000');
    await user.click(screen.getByRole('button', { name: 'Pay $1,766.81' }));

    // The pending state explains itself instead of looking like an error.
    expect(await screen.findByText('The simulator is confirming the payment…')).toBeInTheDocument();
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

  it('blocks a card payment until the form is complete', async () => {
    const mock = installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: acceptedTrip() }) },
      ...BASE_ROUTES,
    ]);
    const user = userEvent.setup();
    renderWithProviders(<PayPage />, { route: '/pay' });

    await user.click(await screen.findByRole('radio', { name: /^Card/ }));
    await user.click(screen.getByRole('button', { name: 'Pay $1,766.81' }));

    expect(await screen.findByText(/name as it appears on the card/i)).toBeInTheDocument();
    expect(mock.callsTo('/payments')).toHaveLength(0);
    resetFetchMock();
  });

  it('opens the Flutterwave checkout and keeps waiting for the provider', async () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    const mock = installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: acceptedTrip() }) },
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/payments`,
        respond: () => ({
          status: 201,
          json: buildCreatePaymentResponse({
            method: 'card',
            simulated: false,
            provider: 'flutterwave',
            checkoutUrl: 'https://checkout.flutterwave.example/pay/abc',
          }),
        }),
      },
      ...BASE_ROUTES,
    ]);
    const user = userEvent.setup();
    renderWithProviders(<PayPage />, { route: '/pay' });

    expect(await screen.findByText('$1,766.81')).toBeInTheDocument();
    const card = await fillCardForm(user);
    await user.click(screen.getByRole('button', { name: 'Pay $1,766.81' }));

    expect(await screen.findByText('Waiting for the payment provider…')).toBeInTheDocument();
    expect(screen.getByText(/•••• •••• •••• 4242/)).toBeInTheDocument();
    expect(openSpy).toHaveBeenCalledWith(
      'https://checkout.flutterwave.example/pay/abc',
      '_blank',
      'noopener',
    );
    // Never the raw provider payload.
    expect(screen.queryByText(/flutterwave\.example/)).not.toBeInTheDocument();
    const [call] = mock.callsTo('/payments');
    expect(call?.body).toEqual({ method: 'card', card });
    openSpy.mockRestore();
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
