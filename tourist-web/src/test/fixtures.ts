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
  type AuthUser,
  acceptQuoteResponseSchema,
  agentLogsResponseSchema,
  asCents,
  assistantAnswerResponseSchema,
  authUserSchema,
  createPaymentResponseSchema,
  discoverResponseSchema,
  type EventEnvelope,
  type InquiryFormView,
  type InquiryResponse,
  inquiryFormDetailSchema,
  inquiryFormsResponseSchema,
  inquiryFormViewSchema,
  inquiryResponseSchema,
  type QuoteView,
  type TouristSite,
  type TripDiscoveryStreamEvent,
  type TripView,
  todayProgrammeSchema,
  touristAssistantEngagementsResponseSchema,
  touristSiteSchema,
  touristSitesSearchResponseSchema,
  tripRequestResponseSchema,
  tripRequestsResponseSchema,
  tripViewSchema,
} from '@safarios/shared';
import { vi } from 'vitest';

/* ------------------------------------------------------------------------- */
/* Deterministic ids                                                         */
/* ------------------------------------------------------------------------- */

/** Catalogue/demo trip from `seed-data/data/trips.json` — must never become a tourist session. */
export const SEED_CATALOGUE_TRIP_REF = 'trp_01M3TC5HZ80000000000000001';
/** Default active tourist trip ref in tests (valid ULID body, not a catalogue seed). */
export const TRIP_REF = 'trp_01ZZZZZZZZZZ00000000000001';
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
    quoteVerificationStatus: 'verified',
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
    bookingConfirmations: [],
    travelDocuments: [],
    clarifications: [],
    plannedRoute: null,
    incidents: [],
    updatedAt: '2026-11-17T09:00:00.000Z',
    ...overrides,
  };
  // Parsed, not cast: a shape change in `shared/` breaks this fixture on purpose.
  return tripViewSchema.parse(candidate);
}

export function buildTripRequestsResponse(requests: readonly TripView[] = [buildTripView()]) {
  return tripRequestsResponseSchema.parse({ requests });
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
    depositCents: asCents(588_938),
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
    breakdown: null,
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

export function buildAcceptQuoteResponse(depositCents = 588_938) {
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
    amountCents: 588_938,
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

/* ------------------------------------------------------------------------- */
/* Inquiry forms                                                             */
/* ------------------------------------------------------------------------- */

export function buildInquiryFormView(overrides: Partial<InquiryFormView> = {}): InquiryFormView {
  return inquiryFormViewSchema.parse({
    formRef: 'frm_test0001',
    slug: 'gorilla-trek-a8k2zq',
    status: 'published',
    title: 'Gorilla trek — August 2027',
    description: 'Tell us who is travelling so we can size the permit and the lodge.',
    organizationName: 'Kigali Trails',
    destinationLabel: 'Volcanoes National Park',
    tripRef: null,
    tripLabel: null,
    contactEmail: 'sarah@example.com',
    contactPhone: null,
    thankYouMessage: 'Thank you — we reply within one working day.',
    publicUrl: 'http://localhost/f/gorilla-trek-a8k2zq',
    fields: [
      {
        fieldId: 'fld_pax',
        position: 0,
        label: 'How many travellers?',
        type: 'select',
        required: true,
        placeholder: null,
        helpText: null,
        options: ['1', '2', '3-4'],
      },
    ],
    responseCount: 0,
    lastResponseAt: null,
    createdAt: '2026-12-01T09:00:00.000Z',
    updatedAt: '2026-12-01T09:00:00.000Z',
    ...overrides,
  });
}

export function buildInquiryFormsResponse(
  forms: InquiryFormView[] = [buildInquiryFormView()],
  overrides: { email?: string; enabled?: boolean } = {},
) {
  return inquiryFormsResponseSchema.parse({
    forms,
    notify: {
      email: overrides.email ?? 'sarah@example.com',
      enabled: overrides.enabled ?? true,
    },
  });
}

export function buildInquiryFormDetail(
  form: InquiryFormView = buildInquiryFormView(),
  responses: InquiryResponse[] = [],
  notify: { email: string; enabled: boolean } = { email: form.contactEmail, enabled: true },
) {
  return inquiryFormDetailSchema.parse({ form, responses, notify });
}

export function buildInquiryResponse(overrides: Partial<InquiryResponse> = {}): InquiryResponse {
  return inquiryResponseSchema.parse({
    responseRef: 'rsp_test0001',
    respondentName: 'Aline Uwase',
    respondentEmail: 'aline@example.com',
    submittedAt: '2026-12-08T11:30:00.000Z',
    notifiedAt: '2026-12-08T11:30:00.000Z',
    answers: [
      {
        fieldId: 'fld_pax',
        label: 'How many travellers?',
        type: 'select',
        value: '2',
      },
    ],
    ...overrides,
  });
}

export function buildTouristSite(overrides: Partial<TouristSite> = {}): TouristSite {
  return touristSiteSchema.parse({
    id: 'geoapify-site-1',
    name: 'Kigali Genocide Memorial',
    category: 'tourism · attraction',
    coordinates: { lat: -1.9403, lon: 30.0606 },
    country: 'Rwanda',
    countryCode: 'RW',
    location: 'Kigali, Rwanda',
    description: 'A memorial and educational centre.',
    websiteUrl: 'https://example.org/memorial',
    contact: {
      phone: null,
      email: null,
      sourceName: 'Geoapify / OpenStreetMap',
      sourceUrl: 'https://www.openstreetmap.org/?mlat=-1.9403&mlon=30.0606#map=17/-1.9403/30.0606',
    },
    sourceUrl: 'https://www.openstreetmap.org/?mlat=-1.9403&mlon=30.0606',
    image: null,
    ...overrides,
  });
}

export function buildTouristSitesSearchResponse(
  overrides: Partial<Parameters<typeof touristSitesSearchResponseSchema.parse>[0]> = {},
) {
  const timestamp = '2026-12-09T10:00:00.000Z';
  return touristSitesSearchResponseSchema.parse({
    query: 'Kigali',
    searchScope: 'area',
    results: [],
    maxResults: 20,
    provider: 'Geoapify',
    dataSource: 'OpenStreetMap',
    travelContext: {
      news: {
        status: 'no_results',
        provider: 'GDELT',
        destination: 'Rwanda',
        focus: 'travel_and_geopolitical_keywords',
        searchedAt: timestamp,
        articles: [],
      },
      officialAdvice: {
        status: 'not_found',
        authority: 'France Diplomatie',
        originCountryCode: 'FR',
        authorityCountryCode: 'FR',
        match: 'directory',
        destinationCountryCode: 'RW',
        title: 'Informations par pays — France Diplomatie',
        url: 'https://www.diplomatie.gouv.fr/fr/information-par-pays',
        updatedAt: null,
        checkedAt: timestamp,
      },
      countryComparison: {
        status: 'available',
        originCountryCode: 'FR',
        originCountryName: 'France',
        destinationCountryCode: 'RW',
        destinationCountryName: 'Rwanda',
        sourceName: 'REST Countries',
        checkedAt: timestamp,
        items: [
          {
            id: 'languages',
            label: 'Languages',
            originValue: 'French',
            destinationValue: 'Kinyarwanda, English, French',
            originSourceUrl: 'https://restcountries.com/v3.1/alpha/fr',
            destinationSourceUrl: 'https://restcountries.com/v3.1/alpha/rw',
            caveat: null,
          },
          {
            id: 'currencies',
            label: 'Currencies',
            originValue: 'EUR · Euro',
            destinationValue: 'RWF · Rwandan franc',
            originSourceUrl: 'https://restcountries.com/v3.1/alpha/fr',
            destinationSourceUrl: 'https://restcountries.com/v3.1/alpha/rw',
            caveat: null,
          },
          {
            id: 'driving-side',
            label: 'Driving side',
            originValue: 'Right',
            destinationValue: 'Right',
            originSourceUrl: 'https://restcountries.com/v3.1/alpha/fr',
            destinationSourceUrl: 'https://restcountries.com/v3.1/alpha/rw',
            caveat: null,
          },
          {
            id: 'time-zones',
            label: 'Time zones',
            originValue: 'UTC+01:00',
            destinationValue: 'UTC+02:00',
            originSourceUrl: 'https://restcountries.com/v3.1/alpha/fr',
            destinationSourceUrl: 'https://restcountries.com/v3.1/alpha/rw',
            caveat: 'Country-level time-zone offsets are approximate.',
          },
          {
            id: 'electrical-outlets',
            label: 'Electrical outlets',
            originValue: 'Unknown',
            destinationValue: 'Unknown',
            originSourceUrl: null,
            destinationSourceUrl: null,
            caveat: 'No structured electrical-outlet source is available here.',
          },
          {
            id: 'local-customs',
            label: 'Local customs and laws',
            originValue: 'Unknown',
            destinationValue: 'Unknown',
            originSourceUrl: null,
            destinationSourceUrl: null,
            caveat: 'No neutral structured comparison is supplied.',
          },
          {
            id: 'climate',
            label: 'Local and seasonal climate',
            originValue: 'Unknown',
            destinationValue: 'Unknown',
            originSourceUrl: null,
            destinationSourceUrl: null,
            caveat: 'No forecast or seasonal data is supplied here.',
          },
          {
            id: 'travel-costs',
            label: 'Current tourist costs',
            originValue: 'Unknown',
            destinationValue: 'Unknown',
            originSourceUrl: null,
            destinationSourceUrl: null,
            caveat: 'No verified city/date price source is connected.',
          },
        ],
      },
    },
    ...overrides,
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
  /** HTTP verb of the mocked call. */
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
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

function tripDiscoveryStreamResponse(value: unknown): Response {
  const parsed = discoverResponseSchema.safeParse(value);
  if (!parsed.success) {
    return new Response(JSON.stringify(value), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  const events: TripDiscoveryStreamEvent[] = [{ type: 'status', stage: 'resolving' }];
  const { candidates, cards } = parsed.data;
  if (candidates !== undefined && candidates.length > 0) {
    events.push({ type: 'candidates', candidates });
  } else {
    for (const type of ['gallery', 'facts', 'map', 'speech'] as const) {
      const card = cards.find((candidate) => candidate.type === type);
      if (card === undefined) continue;
      if (card.type === 'gallery') events.push({ type: 'gallery', gallery: card });
      if (card.type === 'facts') events.push({ type: 'facts', facts: card });
      if (card.type === 'map') events.push({ type: 'route', route: card });
      if (card.type === 'speech') events.push({ type: 'speech', speech: card });
    }
  }
  events.push({ type: 'complete', reply: parsed.data.reply, language: parsed.data.language });
  const body = events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

/**
 * Installs a `fetch` mock answering `routes`. An unmatched request fails the test loudly: a page
 * calling an endpoint nobody mocked is a bug, not something to swallow.
 */
export function installFetchMock(routes: readonly MockRoute[]): FetchMock {
  const calls: RecordedCall[] = [];
  const touristSitesRouteIsMocked = routes.some(
    (route) => route.method === 'POST' && '/api/tourist-sites/search'.endsWith(route.path),
  );
  const assistantRequestsRouteIsMocked = routes.some(
    (route) => route.method === 'GET' && '/api/assistants/requests'.endsWith(route.path),
  );
  const testRoutes: readonly MockRoute[] = [
    ...routes,
    ...(touristSitesRouteIsMocked
      ? []
      : [
          {
            method: 'POST' as const,
            path: '/api/tourist-sites/search',
            respond: (body: unknown) => {
              const query =
                body !== null &&
                typeof body === 'object' &&
                'query' in body &&
                typeof body.query === 'string'
                  ? body.query
                  : 'Unknown';
              return { json: buildTouristSitesSearchResponse({ query }) };
            },
          },
        ]),
    ...(assistantRequestsRouteIsMocked
      ? []
      : [
          {
            method: 'GET' as const,
            path: '/api/assistants/requests',
            respond: () => ({
              json: touristAssistantEngagementsResponseSchema.parse({ requests: [] }),
            }),
          },
        ]),
  ];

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

    const isTripDiscoveryStream = url.pathname.endsWith('/api/trips/discover/stream');
    const handlerPath = isTripDiscoveryStream
      ? url.pathname.slice(0, -'/stream'.length)
      : url.pathname;
    const route = testRoutes.find(
      (candidate) => candidate.method === method && handlerPath.endsWith(candidate.path),
    );
    if (route === undefined) {
      throw new Error(`Unmocked request: ${method} ${url.pathname}`);
    }
    const result = await route.respond(body);
    if (isTripDiscoveryStream && (result.status ?? 200) < 400) {
      return tripDiscoveryStreamResponse(result.json);
    }
    return new Response(JSON.stringify(result.json), {
      status: result.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  vi.stubGlobal('fetch', spy);

  return {
    calls,
    callsTo: (path) =>
      calls.filter(
        (call) =>
          call.path.endsWith(path) ||
          (path.endsWith('/api/trips/discover') &&
            call.path.endsWith('/api/trips/discover/stream')),
      ),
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
