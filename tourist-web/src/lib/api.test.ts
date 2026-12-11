/**
 * API client contract tests.
 *
 * These are the tests that notice a backend/contract drift first: every response is parsed by its
 * shared schema, so a renamed or retyped field must break one of them.
 */

import { asCents } from '@safarios/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  acceptQuote,
  askAssistant,
  createPayment,
  getPaymentStatus,
  getToday,
  getTrip,
  isAccessError,
  isUnreachable,
  listAgentLogs,
  requestTrip,
  sendTripMessage,
} from '../lib/api';
import { saveAuthSession } from '../lib/auth-session';
import {
  apiErrorBody,
  buildAcceptQuoteResponse,
  buildAgentLogsResponse,
  buildAssistantAnswer,
  buildAuthUser,
  buildCreatePaymentResponse,
  buildTodayProgramme,
  buildTripRequestResponse,
  buildTripView,
  installFetchMock,
  PAYMENT_REF,
  resetFetchMock,
  TRIP_REF,
  TRIP_TOKEN,
} from '../test/fixtures';

beforeEach(() => {
  vi.useRealTimers();
});

describe('getTrip', () => {
  it('parses a valid trip view and sends the trip token header', async () => {
    const view = buildTripView();
    const mock = installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: view }) },
    ]);

    const result = await getTrip(TRIP_REF, TRIP_TOKEN);

    expect(result.title).toBe(view.title);
    // Money stays integer cents all the way through the client: no conversion, no formatting.
    expect(result.quote?.depositCents).toBe(asCents(588_938));
    const [call] = mock.callsTo(`/api/trips/${TRIP_REF}`);
    expect(call?.headers['x-trip-token']).toBe(TRIP_TOKEN);
    resetFetchMock();
  });

  it('fails loudly with invalid_response when the contract drifts', async () => {
    // `totalCents` became a decimal-dollar string at some point in the backend.
    const drifted = {
      ...buildTripView(),
      quote: { ...buildTripView().quote, totalCents: '5889.38' },
    };
    installFetchMock([
      { method: 'GET', path: `/api/trips/${TRIP_REF}`, respond: () => ({ json: drifted }) },
    ]);

    await expect(getTrip(TRIP_REF, TRIP_TOKEN)).rejects.toMatchObject({
      name: 'ApiError',
      code: 'invalid_response',
    });
    resetFetchMock();
  });

  it('turns a 403 into an access error the UI can branch on', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}`,
        respond: () => ({
          status: 403,
          json: apiErrorBody('forbidden', 'This trip token is not valid.'),
        }),
      },
    ]);

    await expect(getTrip(TRIP_REF, 'wrong-token')).rejects.toSatisfy(isAccessError);
    resetFetchMock();
  });

  it('reports an unreachable backend as network_error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    const error = await getTrip(TRIP_REF, TRIP_TOKEN).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(isUnreachable(error)).toBe(true);
    resetFetchMock();
  });

  it('surfaces a clear service_unavailable error when Wrangler restarts mid-request with plain text 503', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('Your worker restarted mid-request. Please try sending the request again.', {
            status: 503,
            headers: { 'content-type': 'text/plain' },
          }),
      ),
    );

    const error = await requestTrip({
      customer: { name: 'Sarah Miller', email: 'sarah@example.com' },
      text: '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000.',
      pax: 2,
      budgetUsd: asCents(400_000),
      channel: 'web',
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      code: 'service_unavailable',
      status: 503,
      message: expect.stringContaining('restarted'),
    });
    expect(isUnreachable(error)).toBe(true);
    resetFetchMock();
  });
});

describe('requestTrip', () => {
  it('returns the trip token that is the only credential for the trip', async () => {
    const response = buildTripRequestResponse();
    const mock = installFetchMock([
      {
        method: 'POST',
        path: '/api/trips/request',
        respond: () => ({ status: 201, json: response }),
      },
    ]);

    const result = await requestTrip({
      customer: { name: 'Sarah Miller', email: 'sarah@example.com' },
      text: '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000.',
      pax: 2,
      budgetUsd: asCents(400_000),
      channel: 'web',
    });

    expect(result.tripToken).toBe(TRIP_TOKEN);
    const [call] = mock.callsTo('/api/trips/request');
    // The budget travels as integer cents, not dollars.
    expect(call?.body).toMatchObject({ pax: 2, budgetUsd: 400_000 });
    resetFetchMock();
  });
});

describe('sendTripMessage', () => {
  it('posts the adjustment with the trip token', async () => {
    const mock = installFetchMock([
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/messages`,
        respond: () => ({ status: 202, json: { runId: 'run_1' } }),
      },
    ]);

    const result = await sendTripMessage(TRIP_REF, TRIP_TOKEN, 'cheaper hotel in Rubavu');

    expect(result.runId).toBe('run_1');
    const [call] = mock.callsTo('/messages');
    expect(call?.body).toEqual({ text: 'cheaper hotel in Rubavu' });
    expect(call?.headers['x-trip-token']).toBe(TRIP_TOKEN);
    resetFetchMock();
  });
});

describe('acceptQuote', () => {
  it('returns the full invoice total in cents', async () => {
    const response = buildAcceptQuoteResponse();
    installFetchMock([
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/quote/accept`,
        respond: () => ({ json: response }),
      },
    ]);

    const result = await acceptQuote(TRIP_REF, TRIP_TOKEN, {
      quoteRef: 'quo_01M3TC5HZ80000000000000001',
    });

    expect(result.depositUsd).toBe(asCents(588_938));
    resetFetchMock();
  });
});

describe('createPayment', () => {
  it('marks a simulator payment as simulated with no checkout URL', async () => {
    installFetchMock([
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/payments`,
        respond: () => ({ status: 201, json: buildCreatePaymentResponse() }),
      },
    ]);

    const result = await createPayment(TRIP_REF, TRIP_TOKEN, {
      method: 'momo',
      phone: '+250788000000',
    });

    expect(result.simulated).toBe(true);
    expect(result.status).toBe('pending');
    expect(result.checkoutUrl).toBeNull();
    resetFetchMock();
  });

  it('keeps the hosted checkout URL when the provider is real', async () => {
    installFetchMock([
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/payments`,
        respond: () => ({
          status: 201,
          json: buildCreatePaymentResponse({
            simulated: false,
            provider: 'saspay',
            checkoutUrl: 'https://pay.saspay.me/checkout/123',
          }),
        }),
      },
    ]);

    const result = await createPayment(TRIP_REF, TRIP_TOKEN, {
      method: 'card',
    });
    expect(result.checkoutUrl).toBe('https://pay.saspay.me/checkout/123');
    resetFetchMock();
  });
});

describe('getPaymentStatus', () => {
  it('sends the trip token and parses the server-verified payment state', async () => {
    const mock = installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}/payments/${PAYMENT_REF}`,
        respond: () => ({
          json: buildCreatePaymentResponse({
            status: 'pending',
            provider: 'saspay',
            simulated: false,
          }),
        }),
      },
    ]);

    const result = await getPaymentStatus(TRIP_REF, TRIP_TOKEN, PAYMENT_REF);

    expect(result.provider).toBe('saspay');
    expect(result.status).toBe('pending');
    expect(mock.callsTo(`/payments/${PAYMENT_REF}`)[0]?.headers['x-trip-token']).toBe(TRIP_TOKEN);
    resetFetchMock();
  });
});

describe('getToday and askAssistant', () => {
  it('parses today’s programme', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: `/api/trips/${TRIP_REF}/today`,
        respond: () => ({ json: buildTodayProgramme() }),
      },
    ]);

    const result = await getToday(TRIP_REF, TRIP_TOKEN);
    expect(result.dayNumber).toBe(2);
    expect(result.steps).toHaveLength(1);
    resetFetchMock();
  });

  it('parses an assistant answer', async () => {
    installFetchMock([
      {
        method: 'POST',
        path: `/api/trips/${TRIP_REF}/assistant`,
        respond: () => ({ json: buildAssistantAnswer() }),
      },
    ]);

    const result = await askAssistant(TRIP_REF, TRIP_TOKEN, 'What time is the pick-up?');
    expect(result.language).toBe('en');
    resetFetchMock();
  });
});

describe('listAgentLogs', () => {
  it('serialises the query and returns the next cursor', async () => {
    const mock = installFetchMock([
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);

    const result = await listAgentLogs({
      tripRef: TRIP_REF,
      since: '2026-11-17T08:00:00.000Z',
      limit: 50,
    });

    expect(result.logs).toHaveLength(1);
    const [call] = mock.callsTo('/api/agent-logs');
    expect(call?.search).toContain('tripRef=trp_');
    expect(call?.search).toContain('since=');
    resetFetchMock();
  });

  it('sends a stored account token as Authorization Bearer', async () => {
    saveAuthSession({
      token: 'jwt-test-token',
      user: buildAuthUser({ emailVerified: false }),
    });
    const mock = installFetchMock([
      {
        method: 'GET',
        path: '/api/agent-logs',
        respond: () => ({ json: buildAgentLogsResponse() }),
      },
    ]);

    await listAgentLogs({ limit: 50 });
    const [call] = mock.callsTo('/api/agent-logs');
    expect(call?.headers['authorization']).toBe('Bearer jwt-test-token');
    resetFetchMock();
  });
});
