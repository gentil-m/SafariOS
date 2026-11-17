/**
 * Chat page behaviour: the first request, an adjustment, and the working indicator.
 *
 * Network is mocked at `fetch`; responses come from schema-built fixtures, so a contract change
 * fails here too.
 */

import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  apiErrorBody,
  buildAgentLogsResponse,
  buildQuoteView,
  buildTripRequestResponse,
  buildTripView,
  installFetchMock,
  resetFetchMock,
  TRIP_REF,
  TRIP_TOKEN,
} from '../test/fixtures';
import { renderWithProviders } from '../test/render';
import { ChatPage } from './chat';

describe('ChatPage — first request', () => {
  it('validates the form before calling the API', async () => {
    const mock = installFetchMock([]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

    await user.click(screen.getByRole('button', { name: 'Send my request' }));

    expect(await screen.findByText('Please tell us your name.')).toBeInTheDocument();
    expect(screen.getByText('We need an email to send the quote to.')).toBeInTheDocument();
    expect(mock.callsTo('/api/trips/request')).toHaveLength(0);
    resetFetchMock();
  });

  it('creates the trip and persists the token, then shows the conversation', async () => {
    const mock = installFetchMock([
      {
        method: 'POST',
        path: '/api/trips/request',
        respond: () => ({ status: 201, json: buildTripRequestResponse() }),
      },
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({ json: buildTripView({ status: 'draft', quote: null }) }),
      },
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

    await user.type(
      screen.getByLabelText('Your trip'),
      '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000.',
    );
    await user.type(screen.getByLabelText('Your name'), 'Sarah Miller');
    await user.type(screen.getByLabelText('Email'), 'sarah@example.com');
    await user.click(screen.getByRole('button', { name: 'Send my request' }));

    // The trip view replaces the form, and the transcript carries the first message.
    expect(
      await screen.findByText('Gorillas + Lake Kivu (Sarah & Tom Miller)'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000.'),
    ).toBeInTheDocument();

    // The token is the only credential: it is persisted, and sent on the per-trip GET.
    const stored = JSON.parse(localStorage.getItem('safarios.trip') ?? '{}');
    expect(stored).toEqual({ tripRef: TRIP_REF, tripToken: TRIP_TOKEN });
    const [call] = mock.callsTo(`/api/trips/${TRIP_REF}`);
    expect(call?.headers['x-trip-token']).toBe(TRIP_TOKEN);
    resetFetchMock();
  });

  it('shows the API message when the request is rejected', async () => {
    installFetchMock([
      {
        method: 'POST',
        path: '/api/trips/request',
        respond: () => ({
          status: 429,
          json: apiErrorBody('rate_limited', 'Too many requests today.'),
        }),
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

    await user.type(screen.getByLabelText('Your trip'), 'Three days in Akagera with my family.');
    await user.type(screen.getByLabelText('Your name'), 'Sarah Miller');
    await user.type(screen.getByLabelText('Email'), 'sarah@example.com');
    await user.click(screen.getByRole('button', { name: 'Send my request' }));

    expect(await screen.findByText('Too many requests today.')).toBeInTheDocument();
    resetFetchMock();
  });
});

describe('ChatPage — adjustment', () => {
  it('posts the adjustment and shows the working indicator', async () => {
    const mock = installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        // No quote version change: the indicator must rely on its own state, not the data.
        respond: () => ({ json: buildTripView({ status: 'draft', quote: null }) }),
      },
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/messages`,
        respond: () => ({ status: 202, json: { runId: 'run_2' } }),
      },
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { route: '/chat' });

    const composer = await screen.findByLabelText('Ask for a change');
    await user.type(composer, 'cheaper hotel in Rubavu');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(
      await screen.findByText('The agents are working on it — the itinerary takes a moment.'),
    ).toBeInTheDocument();
    const [call] = mock.callsTo('/messages');
    expect(call?.body).toEqual({ text: 'cheaper hotel in Rubavu' });
    resetFetchMock();
  });

  it('keeps the message and explains when the backend is unreachable', async () => {
    installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: buildTripView() }) },
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/messages`,
        respond: () => {
          throw new TypeError('Failed to fetch');
        },
      },
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { route: '/chat' });

    const composer = await screen.findByLabelText('Ask for a change');
    await user.type(composer, 'one more night in Musanze');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Your message was not sent')).toBeInTheDocument();
    expect(screen.getByText('one more night in Musanze')).toBeInTheDocument();
    resetFetchMock();
  });

  it('clears the working indicator when the quote version moves', async () => {
    let version = 1;
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          json: buildTripView({ quote: buildQuoteView({ version, status: 'sent' }) }),
        }),
      },
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/messages`,
        respond: () => {
          version = 2;
          return { status: 202, json: { runId: 'run_2' } };
        },
      },
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { route: '/chat' });

    await user.type(await screen.findByLabelText('Ask for a change'), 'cheaper hotel in Rubavu');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    // The send invalidates the trip query; v2 arrives and the indicator must go away by itself.
    expect(await screen.findByText('Quote v2')).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.queryByText('The agents are working on it — the itinerary takes a moment.'),
      ).not.toBeInTheDocument();
    });
    resetFetchMock();
  });

  it('survives a reload: the transcript is read back from storage', async () => {
    localStorage.setItem(
      `safarios.chat.${TRIP_REF}`,
      JSON.stringify({
        tripRef: TRIP_REF,
        messages: [
          { id: 'm1', role: 'tourist', text: 'Earlier message', at: '2026-11-17T08:00:00.000Z' },
        ],
      }),
    );
    installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: buildTripView() }) },
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);

    renderWithProviders(<ChatPage />, { route: '/chat' });
    expect(await screen.findByText('Earlier message')).toBeInTheDocument();
    resetFetchMock();
  });
});

describe('ChatPage — agent panel', () => {
  it('renders log lines from the polling fallback', async () => {
    installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: buildTripView() }) },
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);

    renderWithProviders(<ChatPage />, { route: '/chat' });

    await waitFor(() => {
      expect(screen.getByText('build itinerary')).toBeInTheDocument();
    });
    resetFetchMock();
  });
});
