/**
 * Network mock at the `fetch` boundary, plus fixtures built **from the shared zod schemas**.
 *
 * Why this shape: if `@safarios/shared` changes a response shape, `tripViewSchema.parse(...)` in
 * these fixtures throws and the test suite fails — which is exactly the alarm we want when the
 * contract drifts. A hand-written object literal would silently keep passing.
 *
 * Nothing here talks to a real backend: every request is answered by a handler registered per
 * test, so a missing mock fails loudly with the path that was called.
 */

import {
  acceptQuoteResponseSchema,
  agentLogsResponseSchema,
  asCents,
  assistantAnswerResponseSchema,
  type AuthUser,
  authUserSchema,
  createPaymentResponseSchema,
  type EventEnvelope,
  type QuoteView,
  type TripView,
  todayProgrammeSchema,
  tripRequestResponseSchema,
  tripViewSchema,
} from '@safarios/shared';
import { vi } from 'vitest';

/* ------------------------------------------------------------------------- */
/* Deterministic ids                                                         */
/* ------------------------------------------------------------------------- */

/** A real-looking ULID-shaped ref; the shared `refSchema` accepts it. */
export const TRIP_REF = 'trp_01M3TC5HZ80000000000000001';
export const QUOTE_REF = 'quo_01M3TC5HZ80000000000000001';
export const PAYMENT_REF = 'pay_01M3TC5HZ80000000000000001';
export const INVOICE_REF = 'inv_01M3TC5HZ80000000000000001';
export const INCIDENT_REF = 'inc_01M3TC5HZ80000000000000001';
/** 32+ chars, as `tripTokenSchema` requires. */
export const TRIP_TOKEN = 'tok_0123456789abcdef0123456789abcdef';
/** Bearer token used in tests that seed an account session. */
export const AUTH_TEST_TOKEN = 'jwt-test-token';

export function buildAuthUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return authUserSchema.parse({
    accountRef: 'cus_test',
    email: 'sarah@example.com',
    fullName: 'Sarah Miller',
    country: 'RW',
    city: 'Kigali',
    phone: null,
    preferredLanguage: 'en',
    emailVerified: true,
    avatarUrl: 'http://localhost/avatars/default-tourist.svg',
    onboardingStep: 'done',
    onboardingCompleted: true,
    companion: {
      petId: '001',
      mood: 'calm',
      customName: null,
      preferredAddress: null,
      displayName: 'Capo',
    },
    hasPaymentMethod: true,
    calendarConnected: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

/* ------------------------------------------------------------------------- */
/* Fixtures                                                                  */
/* ------------------------------------------------------------------------- */

/** A 2-pax, 2-day gorillas trip with a quote. Every field the page renders is present. */
export function buildTripView(overrides: Partial<TripView> = {}): TripView {
  const candidate: TripView = {
    tripRef: TRIP_REF,
    title: 'Gorillas + Lake Kivu (Sarah & Tom Miller)',
    status: 'quoted',
    pax: 2,
    startDate: '2026-12-05',
    endDate: '2026-12-06',
    budgetCents: asCents(400_000),
    itinerary: null,
    quote: buildQuoteView(),
    quoteUnavailableReason: null,
    unroutable: [],
    touristNotes: ['The Kigali → Musanze drive is long: bring water.'],
    steps: [
      {
        stepRef: 'stp_01M3TC5HZ80000000000000001',
        day: 1,
        seq: 1,
        kind: 'transfer',
        startAt: '2026-12-05T11:20:00.000Z',
        endAt: null,
        title: 'Kigali → Musanze',
        description: '150 min by 4x4',
        status: 'planned',
        touristNotes: ['Long drive: water, breaks, motion sickness.'],
      },
      {
        stepRef: 'stp_01M3TC5JYG0000000000000002',
        day: 1,
        seq: 2,
        kind: 'night',
        startAt: null,
        endAt: null,
        title: 'Volcano View Lodge (demo)',
        description: '1 room(s)',
        status: 'planned',
        touristNotes: [],
      },
      {
        stepRef: 'stp_01M3TC5NX0000000000000003',
        day: 2,
        seq: 1,
        kind: 'activity',
        startAt: '2026-12-06T05:00:00.000Z',
        endAt: '2026-12-06T10:00:00.000Z',
        title: 'Gorilla trekking (Volcanoes NP)',
        description: '07:00',
        status: 'planned',
        touristNotes: ['Bring your passport: the RDB permit is checked at the gate.'],
      },
    ],
    contacts: {
      operatorName: 'Safari OS',
      operatorPhone: '+250 788 000 000',
      operatorEmail: 'hello@safarios.example',
      driver: { name: 'Eric Habimana', phone: '+250 788 111 111' },
      guide: null,
    },
    bookings: [],
    incidents: [],
    updatedAt: '2026-11-17T09:00:00.000Z',
    ...overrides,
  };
  // Parsed, not cast: a shape change in `shared/` breaks this fixture on purpose.
  return tripViewSchema.parse(candidate);
}

export function buildQuoteView(overrides: Partial<QuoteView> = {}): QuoteView {
  return {
    quoteRef: QUOTE_REF,
    version: 1,
    status: 'sent',
    currency: 'USD',
    subtotalCents: asCents(500_000),
    marginCents: asCents(50_000),
    taxCents: asCents(38_938),
    totalCents: asCents(588_938),
    depositCents: asCents(176_681),
    lines: [
      {
        kind: 'transfer',
        label: 'Kigali → Musanze',
        partnerCostCents: asCents(12_000),
        detail: '1 vehicle',
        touristNotes: ['Long drive: water, breaks, motion sickness.'],
        day: 1,
      },
      {
        kind: 'permit',
        label: 'Gorilla permit × 2',
        partnerCostCents: asCents(300_000),
        detail: '2 permits',
        touristNotes: ['Passport required at the park gate.'],
        day: 2,
      },
    ],
    touristNotes: [
      'Long drive: water, breaks, motion sickness.',
      'Passport required at the park gate.',
    ],
    explanation: 'Two gorilla permits are the bulk of this trip.',
    ...overrides,
  };
}

export function buildTodayProgramme(
  overrides: Partial<Parameters<typeof todayProgrammeSchema.parse>[0]> = {},
) {
  return todayProgrammeSchema.parse({
    tripRef: TRIP_REF,
    date: '2026-12-06',
    dayNumber: 2,
    steps: buildTripView().steps.filter((step) => step.day === 2),
    alerts: [],
    contacts: buildTripView().contacts,
    ...overrides,
  });
}

export function buildTripRequestResponse() {
  return tripRequestResponseSchema.parse({
    tripRef: TRIP_REF,
    tripToken: TRIP_TOKEN,
    runId: 'run_01M3TC5HZ80000000000000001',
  });
}

export function buildAcceptQuoteResponse(depositCents = 176_681) {
  return acceptQuoteResponseSchema.parse({
    invoiceRef: INVOICE_REF,
    depositUsd: depositCents,
    amountUsd: depositCents,
  });
}

export function buildCreatePaymentResponse(overrides: Record<string, unknown> = {}) {
  return createPaymentResponseSchema.parse({
    paymentRef: PAYMENT_REF,
    status: 'pending',
    amountCents: 176_681,
    method: 'momo',
    provider: 'simulator',
    checkoutUrl: null,
    simulated: true,
    ...overrides,
  });
}

export function buildAgentLogsResponse() {
  return agentLogsResponseSchema.parse({
    logs: [
      {
        logRef: 'log_01M3TC5HZ80000000000000001',
        runId: 'run_01M3TC5HZ80000000000000001',
        agent: 'planner',
        tool: 'build_itinerary',
        status: 'ok',
        durationMs: 812,
        tripRef: TRIP_REF,
        ts: '2026-11-17T09:00:01.000Z',
      },
    ],
    nextSince: '2026-11-17T09:00:01.000Z',
  });
}

export function buildAssistantAnswer() {
  return assistantAnswerResponseSchema.parse({
    answer: 'Your pick-up is at 07:00 from the lodge lobby.',
    language: 'en',
    usedTools: ['get_today_schedule'],
  });
}

/** A `trip_updated` frame, as the hub would send it. */
export function buildIncidentOpenedEvent(summary: string): EventEnvelope {
  return {
    id: 'evt_01M3TC5HZ80000000000000009',
    type: 'incident_opened',
    ts: '2026-11-17T09:05:00.000Z',
    room: `trip:${TRIP_REF}`,
    data: {
      tripRef: TRIP_REF,
      incidentRef: INCIDENT_REF,
      type: 'flight_delay',
      status: 'open',
      summary,
    },
  };
}

/* ------------------------------------------------------------------------- */
/* fetch mock                                                                */
/* ------------------------------------------------------------------------- */

export interface MockRoute {
  /** `GET`/`POST`. */
  method: 'GET' | 'POST' | 'PATCH';
  /** Matched with `pathname.endsWith(path)`; the query string is ignored. */
  path: string;
  /** Body to answer with, or a function called per request. */
  respond: (
    body: unknown,
  ) => { status?: number; json: unknown } | Promise<{ status?: number; json: unknown }>;
}

interface RecordedCall {
  method: string;
  path: string;
  search: string;
  body: unknown;
  headers: Record<string, string>;
}

export interface FetchMock {
  /** Every request made since the mock was installed, in order. */
  calls: RecordedCall[];
  /** Requests to one path (suffix match). */
  callsTo(path: string): RecordedCall[];
}

/**
 * Installs a `fetch` mock answering `routes`. An unmatched request fails the test loudly: a page
 * calling an endpoint nobody mocked is a bug, not something to swallow.
 */
export function installFetchMock(routes: readonly MockRoute[]): FetchMock {
  const calls: RecordedCall[] = [];

  const spy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    const headerInit = init?.headers;
    if (headerInit !== undefined) {
      if (headerInit instanceof Headers) {
        headerInit.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
      } else if (Array.isArray(headerInit)) {
        for (const [key, value] of headerInit) headers[key.toLowerCase()] = value;
      } else {
        for (const [key, value] of Object.entries(headerInit)) {
          headers[key.toLowerCase()] = String(value);
        }
      }
    }
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: url.pathname, search: url.search, body, headers });

    const route = routes.find(
      (candidate) => candidate.method === method && url.pathname.endsWith(candidate.path),
    );
    if (route === undefined) {
      throw new Error(`Unmocked request: ${method} ${url.pathname}`);
    }
    const result = await route.respond(body);
    return new Response(JSON.stringify(result.json), {
      status: result.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  vi.stubGlobal('fetch', spy);

  return {
    calls,
    callsTo: (path) => calls.filter((call) => call.path.endsWith(path)),
  };
}

/** Restores the real `fetch` (vitest's stub teardown does this too, but tests read better). */
export function resetFetchMock(): void {
  vi.unstubAllGlobals();
}

/** A JSON error body in the contract's `{ error: { code, message } }` shape. */
export function apiErrorBody(
  code: string,
  message: string,
): { error: { code: string; message: string } } {
  return { error: { code, message } };
}
