/**
 * The Premium payment path, as one test.
 *
 * request → quote → accept → full payment → travel preparation opens
 *
 * It runs the real route table and the real providers, with `fetch` mocked by one stateful fake
 * backend and the WebSocket deliberately unavailable. Supplier reservations remain unconfirmed
 * after payment; this flow verifies that only preparation opens.
 */

import { asCents, type QuoteView, type TripStatus } from '@safarios/shared';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { AppShell } from '../components/app-shell';
import { DepositPage } from '../pages/deposit';
import { HomePage } from '../pages/home';
import { QuotePage } from '../pages/quote';
import { TripPage } from '../pages/trip';
import {
  buildAcceptQuoteResponse,
  buildCreatePaymentResponse,
  buildQuoteView,
  buildTripRequestResponse,
  buildTripView,
  installFetchMock,
  PAYMENT_REF,
  resetFetchMock,
  TRIP_REF,
} from '../test/fixtures';
import { renderWithProviders } from '../test/render';

/** Where the scripted demo has got to. */
interface DemoState {
  created: boolean;
  adjusted: boolean;
  accepted: boolean;
  paid: boolean;
}

/**
 * A tiny stateful backend: each step of the demo advances it, so the assertions are about what the
 * tourist sees after the backend changed — not about a frozen fixture.
 */
/** The trip status the demo backend reports at each step, in one readable mapping. */
function statusFor(state: DemoState): TripStatus {
  if (state.paid) return 'accepted';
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
    depositCents: asCents(512_000),
    status: state.accepted || state.paid ? 'accepted' : 'sent',
  });
}

function createDemoBackend() {
  const state: DemoState = {
    created: true,
    adjusted: true,
    accepted: false,
    paid: false,
  };

  const trip = () =>
    buildTripView({
      status: statusFor(state),
      workflowStatus: state.paid
        ? 'awaiting_supplier_confirmation'
        : state.accepted
          ? 'accepted'
          : 'awaiting_operator_review',
      quote: quoteFor(state),
    });

  const routes = [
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
        return { json: buildAcceptQuoteResponse(512_000) };
      },
    },
    {
      method: 'POST' as const,
      path: `/api/trips/${TRIP_REF}/payments`,
      respond: () => {
        // Full payment opens preparation; suppliers are confirmed separately.
        state.paid = true;
        return {
          status: 201,
          json: buildCreatePaymentResponse({ amountCents: 512_000 as never }),
        };
      },
    },
    {
      method: 'GET' as const,
      path: `/api/trips/${TRIP_REF}/payments/${PAYMENT_REF}`,
      respond: () => ({
        json: buildCreatePaymentResponse({
          status: state.paid ? 'succeeded' : 'pending',
          amountCents: 512_000 as never,
        }),
      }),
    },
  ];

  return { state, routes };
}

function DemoApp() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<HomePage />} />
        <Route path="trip" element={<TripPage />} />
        <Route path="quote" element={<QuotePage />} />
        <Route path="deposit" element={<DepositPage />} />
      </Route>
    </Routes>
  );
}

describe('the Premium demo path', () => {
  it('goes quote → accept → full payment → preparation open', async () => {
    const backend = createDemoBackend();
    installFetchMock(backend.routes);
    const user = userEvent.setup();
    renderWithProviders(<DemoApp />, { route: '/quote' });

    expect(await screen.findByText('v2')).toBeInTheDocument();

    const accept = await screen.findByRole('button', { name: 'Accept this quote' });
    await user.click(accept);
    expect(await screen.findByText('Premium quote accepted')).toBeInTheDocument();

    /* 2:00–2:45 — she pays the full trip total (simulator). ------------- */
    await user.click(screen.getByRole('link', { name: 'Pay the full amount' }));
    await user.type(await screen.findByLabelText('Mobile Money number'), '+250788000000');
    await user.click(screen.getByRole('button', { name: 'Pay $5,120.00' }));

    expect(
      await screen.findByText('Full payment received — preparation is open'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open Current Travel' })).toBeInTheDocument();

    resetFetchMock();
  }, 30_000);
});
