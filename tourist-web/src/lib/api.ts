/**
 * Typed API client for the tourist endpoints (prompt.md §11).
 *
 * Two rules make this file worth reading before changing it:
 *
 * 1. **Every response is parsed by its shared zod schema** (`@safarios/shared`). A backend change
 *    that drifts from the contract throws here, in one place, instead of producing `undefined`
 *    somewhere in a component. Never re-declare a response shape locally.
 *
 * 2. **Errors become `ApiError`** with a `code` the UI can branch on. The backend always answers
 *    `{ error: { code, message, details? } }` (§11); anything else (offline, HTML error page,
 *    schema drift) is normalised into the two client-only codes `network_error` and
 *    `invalid_response` so callers only ever handle `ApiError`.
 *
 * Money on the wire is integer US cents; this layer only parses, it never converts or formats.
 */
import {
  type AcceptQuoteBody,
  type AcceptQuoteResponse,
  type AgentLogsQuery,
  type AgentLogsResponse,
  type AnalyticsConsent,
  type ApiErrorCode,
  type ApproveSimulateTripResponse,
  type AssistantAnswerResponse,
  type AuthUser,
  acceptQuoteResponseSchema,
  addTripCalendarResponseSchema,
  agentLogsResponseSchema,
  analyticsConsentSchema,
  apiErrorSchema,
  approveSimulateTripResponseSchema,
  assistantAnswerResponseSchema,
  authUserSchema,
  type BookingAccommodationSearchRequest,
  type BookingAccommodationSearchResponse,
  bookingAccommodationSearchResponseSchema,
  type CommunityMessage,
  type CommunityMessageCreate,
  type CreateClarificationBody,
  type CreatePaymentBody,
  type CreatePaymentIntentBody,
  type CreatePaymentResponse,
  type CreatePayoutBody,
  type CreateTravelerReportBody,
  type CreateWalletTopUpBody,
  communityMessageCreatedSchema,
  communityMessagesResponseSchema,
  createPaymentResponseSchema,
  type DiscoverRequest,
  type DiscoverResponse,
  discoverResponseSchema,
  type EmailTripDocumentsBody,
  type EmailTripDocumentsResponse,
  emailTripDocumentsResponseSchema,
  type GenerateTripDocumentsBody,
  type MarkNotificationReadResponse,
  markNotificationReadResponseSchema,
  type NotificationsResponse,
  notificationsResponseSchema,
  type OffersOverviewResponse,
  type OfferTier,
  offersOverviewResponseSchema,
  type PaymentIntentResponse,
  type PayoutListResponse,
  type PayoutStatusResponse,
  type ProposalQuotesRequest,
  type ProposalQuotesResponse,
  paymentIntentResponseSchema,
  payoutListResponseSchema,
  payoutStatusResponseSchema,
  proposalQuotesResponseSchema,
  type SpendWalletCreditBody,
  type TodayProgramme,
  type TouristSitesSearchRequest,
  type TouristSitesSearchResponse,
  type TranslateAudioRequest,
  type TranslateSpeechRequest,
  type TranslateSpeechResponse,
  type TravelerReportView,
  type TravelReadinessRequest,
  type TravelReadinessResponse,
  type TripClarification,
  type TripDocumentsResponse,
  type TripMessageResponse,
  type TripRequestBody,
  type TripRequestResponse,
  type TripRequestsResponse,
  type TripView,
  type TripWorkflowStatus,
  todayProgrammeSchema,
  touristSitesSearchResponseSchema,
  translateSpeechResponseSchema,
  travelerReportViewSchema,
  travelReadinessResponseSchema,
  tripClarificationSchema,
  tripDocumentsResponseSchema,
  tripMessageResponseSchema,
  tripRequestResponseSchema,
  tripRequestsResponseSchema,
  tripViewSchema,
  tripWorkflowStatusSchema,
  type UpdateAnalyticsConsentBody,
  type VoiceLanguage,
  type VoiceSessionResponse,
  type VoiceStatusResponse,
  voiceSessionResponseSchema,
  voiceStatusResponseSchema,
  type WalletSummaryResponse,
  walletSummaryResponseSchema,
} from '@safarios/shared';
import { z } from 'zod';
import { loadAuthToken } from './auth-session';
import { API_BASE_URL } from './config';
import { markReachable, markUnreachable } from './connection';

/* ------------------------------------------------------------------------- */
/* Errors                                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Failure codes the UI branches on: the contract's own codes, plus two that only exist between
 * the browser and the network.
 *  - `network_error`: no response at all (backend down, CORS, offline).
 *  - `invalid_response`: a response arrived but did not match its schema (contract drift).
 */
export type ClientErrorCode = ApiErrorCode | 'network_error' | 'invalid_response';

export class ApiError extends Error {
  readonly code: ClientErrorCode;
  /** HTTP status, or `null` when no response was received. */
  readonly status: number | null;
  /** Machine-readable context from the backend (`details`), or zod issues on drift. */
  readonly details: unknown;

  constructor(
    code: ClientErrorCode,
    message: string,
    options: { status?: number | null; details?: unknown; cause?: unknown } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ApiError';
    this.code = code;
    this.status = options.status ?? null;
    this.details = options.details;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

/**
 * True when the trip token is missing, wrong or the trip is gone. This is the "this link is not
 * valid" case (§B of the brief): there is no auth, the token *is* the access.
 */
export function isAccessError(error: unknown): boolean {
  return (
    isApiError(error) &&
    (error.code === 'forbidden' || error.code === 'unauthorized' || error.code === 'not_found')
  );
}

/** True when we could not reach the backend at all — the "keep the previous data" case. */
export function isUnreachable(error: unknown): boolean {
  return (
    isApiError(error) &&
    (error.code === 'network_error' ||
      error.code === 'internal_error' ||
      error.code === 'service_unavailable')
  );
}

/* ------------------------------------------------------------------------- */
/* Request plumbing                                                          */
/* ------------------------------------------------------------------------- */

interface RequestOptions {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  path: string;
  /** Per-trip call: adds `x-trip-token`, the only credential for that trip (§11). */
  tripToken?: string;
  /** Override the account JWT (OAuth callback before storage is hydrated). */
  bearerToken?: string;
  body?: unknown;
  signal?: AbortSignal;
  cache?: RequestCache;
  idempotencyKey?: string;
}

function buildUrl(path: string): string {
  return `${API_BASE_URL}${path}`;
}

/**
 * Turns a response body into an `ApiError`. The body is trusted only as far as the error
 * envelope: an HTML page from a proxy becomes a plain message, never a parse crash.
 */
async function toApiError(response: Response): Promise<ApiError> {
  let rawText = '';
  let payload: unknown = null;
  try {
    if (typeof response.text === 'function') {
      rawText = await response.text();
      payload = rawText === '' ? null : (JSON.parse(rawText) as unknown);
    } else {
      payload = await response.json();
    }
  } catch {
    payload = null;
  }
  const parsed = apiErrorSchema.safeParse(payload);
  if (parsed.success) {
    return new ApiError(parsed.data.error.code, parsed.data.error.message, {
      status: response.status,
      details: parsed.data.error.details,
    });
  }
  if (response.status === 503) {
    const restarted = /restarted mid-request/i.test(rawText);
    return new ApiError(
      'service_unavailable',
      restarted
        ? 'The backend server restarted while processing your request (HTTP 503). Wait a moment and try again.'
        : 'The server is temporarily unavailable (HTTP 503). Please try again.',
      { status: response.status, details: payload ?? (rawText === '' ? null : rawText) },
    );
  }
  return new ApiError(
    response.status >= 500 ? 'internal_error' : 'invalid_response',
    `Unexpected response from the server (HTTP ${String(response.status)}).`,
    { status: response.status, details: payload },
  );
}

/**
 * One request, one schema. `T` is always inferred from the schema, so a caller cannot ask for a
 * type the contract does not define.
 */
export async function request<T>(
  options: RequestOptions,
  schema: { parse: (value: unknown) => T },
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.tripToken !== undefined) headers['x-trip-token'] = options.tripToken;
  if (options.idempotencyKey !== undefined) {
    headers['idempotency-key'] = options.idempotencyKey;
  }
  const authToken = options.bearerToken ?? loadAuthToken();
  if (authToken !== null && authToken !== '') {
    headers['authorization'] = `Bearer ${authToken}`;
  }

  let response: Response;
  try {
    response = await fetch(buildUrl(options.path), {
      method: options.method,
      headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.cache === undefined ? {} : { cache: options.cache }),
    });
  } catch (cause) {
    // AbortError is a caller decision (unmount, new request), not a network failure.
    if (cause instanceof DOMException && cause.name === 'AbortError') throw cause;
    markUnreachable();
    throw new ApiError('network_error', 'Could not reach the Safari OS server.', { cause });
  }

  // Any HTTP answer — even an error — proves the backend is up.
  markReachable();

  if (!response.ok) throw await toApiError(response);

  let payload: unknown;
  try {
    payload = await response.json();
  } catch (cause) {
    throw new ApiError('invalid_response', 'The server sent a body that is not JSON.', {
      status: response.status,
      cause,
    });
  }

  try {
    return schema.parse(payload);
  } catch (cause) {
    // Loud on purpose: a schema mismatch is a contract bug, not a user-facing situation.
    if (import.meta.env.DEV) {
      console.error('[api] response did not match the shared contract', options.path, cause);
    }
    throw new ApiError(
      'invalid_response',
      'The server answered in a shape this app does not understand.',
      { status: response.status, details: cause, cause },
    );
  }
}

/* ------------------------------------------------------------------------- */
/* Endpoints (one function per route of prompt.md §11)                        */
/* ------------------------------------------------------------------------- */

/** `POST /api/discover` → map, photos, facts and a spoken reply. No trip is created. */
export function discoverPlace(
  body: DiscoverRequest,
  signal?: AbortSignal,
): Promise<DiscoverResponse> {
  return request(
    { method: 'POST', path: '/api/discover', body, ...(signal === undefined ? {} : { signal }) },
    discoverResponseSchema,
  );
}

/** `POST /api/travel-readiness` → search-only flight offers plus official Rwanda visa checks. */
export function searchTravelReadiness(
  body: TravelReadinessRequest,
  signal?: AbortSignal,
): Promise<TravelReadinessResponse> {
  return request(
    {
      method: 'POST',
      path: '/api/travel-readiness',
      body,
      ...(signal === undefined ? {} : { signal }),
    },
    travelReadinessResponseSchema,
  );
}

/** `POST /api/trips/proposal-quotes` → AI 3-tier quotes (+10% contingency), Free/Premium totals, and highlights. */
export function fetchProposalQuotes(
  body: ProposalQuotesRequest,
  signal?: AbortSignal,
): Promise<ProposalQuotesResponse> {
  return request(
    {
      method: 'POST',
      path: '/api/trips/proposal-quotes',
      body,
      ...(signal === undefined ? {} : { signal }),
    },
    proposalQuotesResponseSchema,
  );
}

/** `POST /api/trips/discover` → Bedrock-led place resolution and sourced Commons photos. */
export function discoverTripPlace(
  body: DiscoverRequest,
  signal?: AbortSignal,
): Promise<DiscoverResponse> {
  return request(
    {
      method: 'POST',
      path: '/api/trips/discover',
      body,
      ...(signal === undefined ? {} : { signal }),
    },
    discoverResponseSchema,
  );
}

/** `POST /api/tourist-sites/search` → Geoapify site results and sourced travel context. */
export function searchTouristSites(
  body: TouristSitesSearchRequest,
  signal?: AbortSignal,
): Promise<TouristSitesSearchResponse> {
  return request(
    {
      method: 'POST',
      path: '/api/tourist-sites/search',
      body,
      ...(signal === undefined ? {} : { signal }),
    },
    touristSitesSearchResponseSchema,
  );
}

/** `POST /api/accommodations/search` → fresh Booking.com rates; redirects only, no booking. */
export function searchBookingAccommodations(
  body: BookingAccommodationSearchRequest,
  signal?: AbortSignal,
): Promise<BookingAccommodationSearchResponse> {
  return request(
    {
      method: 'POST',
      path: '/api/accommodations/search',
      body,
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    },
    bookingAccommodationSearchResponseSchema,
  );
}

/** `GET /api/voice/status` → whether a configured Nova Sonic gateway can accept a call. */
export function getVoiceStatus(signal?: AbortSignal): Promise<VoiceStatusResponse> {
  return request(
    {
      method: 'GET',
      path: '/api/voice/status',
      ...(signal === undefined ? {} : { signal }),
    },
    voiceStatusResponseSchema,
  );
}

/** `POST /api/voice/session` → a short-lived, signed gateway URL for one call. */
export function createVoiceSession(language: VoiceLanguage): Promise<VoiceSessionResponse> {
  return request(
    { method: 'POST', path: '/api/voice/session', body: { language } },
    voiceSessionResponseSchema,
  );
}

/** `POST /api/trips/:ref/calendar` → writes the request into the connected Google calendar. */
export function addTripToCalendar(tripRef: string, endDate: string): Promise<{ added: true }> {
  return request(
    {
      method: 'POST',
      path: `/api/trips/${encodeURIComponent(tripRef)}/calendar`,
      body: { endDate },
    },
    addTripCalendarResponseSchema,
  );
}

/** `POST /api/trips/request` → the trip ref and the token that unlocks it. */
export function requestTrip(body: TripRequestBody): Promise<TripRequestResponse> {
  return request({ method: 'POST', path: '/api/trips/request', body }, tripRequestResponseSchema);
}

/** `GET /api/trips/requests` → this authenticated tourist's requests and live statuses. */
export function getTripRequests(signal?: AbortSignal): Promise<TripRequestsResponse> {
  return request(
    { method: 'GET', path: '/api/trips/requests', ...(signal === undefined ? {} : { signal }) },
    tripRequestsResponseSchema,
  );
}

/** `GET /api/trips/:ref/documents` → AI-simulated hotels, taxi, business card and vouchers. */
export function getTripDocuments(
  tripRef: string,
  tripToken?: string,
  signal?: AbortSignal,
): Promise<TripDocumentsResponse> {
  return request(
    {
      method: 'GET',
      path: `/api/trips/${encodeURIComponent(tripRef)}/documents`,
      ...(tripToken === undefined ? {} : { tripToken }),
      ...(signal === undefined ? {} : { signal }),
      cache: 'no-store',
    },
    tripDocumentsResponseSchema,
  );
}

/** `POST /api/trips/:ref/documents/generate` → generate/refresh AI-simulated travel documents. */
export function generateTripDocuments(
  tripRef: string,
  body: GenerateTripDocumentsBody = {},
  tripToken?: string,
): Promise<TripDocumentsResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/trips/${encodeURIComponent(tripRef)}/documents/generate`,
      body,
      ...(tripToken === undefined ? {} : { tripToken }),
      cache: 'no-store',
    },
    tripDocumentsResponseSchema,
  );
}

/** `POST /api/trips/:ref/documents/email` → email the travel documents pack to the traveller. */
export function emailTripDocuments(
  tripRef: string,
  body: EmailTripDocumentsBody = {},
  tripToken?: string,
): Promise<EmailTripDocumentsResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/trips/${encodeURIComponent(tripRef)}/documents/email`,
      body,
      ...(tripToken === undefined ? {} : { tripToken }),
      cache: 'no-store',
    },
    emailTripDocumentsResponseSchema,
  );
}

/** `POST /api/trips/:ref/approve-simulate` → simulated approval of a trip request in demo/dev mode. */
export function approveSimulateTrip(tripRef: string): Promise<ApproveSimulateTripResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/trips/${encodeURIComponent(tripRef)}/approve-simulate`,
      cache: 'no-store',
    },
    approveSimulateTripResponseSchema,
  );
}

/** `GET /api/auth/notifications` → this authenticated account's durable notification history. */
export function getNotifications(signal?: AbortSignal): Promise<NotificationsResponse> {
  return request(
    {
      method: 'GET',
      path: '/api/auth/notifications',
      ...(signal === undefined ? {} : { signal }),
    },
    notificationsResponseSchema,
  );
}

/** `POST /api/auth/notifications/:id/read` → marks one of this account's items read. */
export function markNotificationRead(id: string): Promise<MarkNotificationReadResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/auth/notifications/${encodeURIComponent(id)}/read`,
    },
    markNotificationReadResponseSchema,
  );
}

/** `GET /api/trips/:ref` → the whole trip view the Quote and MyTrip pages render. */
export function getTrip(
  tripRef: string,
  tripToken: string,
  signal?: AbortSignal,
): Promise<TripView> {
  return request(
    {
      method: 'GET',
      path: `/api/trips/${encodeURIComponent(tripRef)}`,
      tripToken,
      ...(signal === undefined ? {} : { signal }),
    },
    tripViewSchema,
  );
}

/** `POST /api/trips/:ref/messages` → a new agent run started for the adjustment. */
export function sendTripMessage(
  tripRef: string,
  tripToken: string,
  text: string,
): Promise<TripMessageResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/trips/${encodeURIComponent(tripRef)}/messages`,
      tripToken,
      body: { text },
    },
    tripMessageResponseSchema,
  );
}

/**
 * `POST /api/trips/:ref/quote/accept` → the deposit invoice.
 * The response's `depositUsd` / `amountUsd` are **integer cents** despite the field names
 * (money rule, prompt.md §7): render them with `formatUsd`, never as dollars.
 */
export function acceptQuote(
  tripRef: string,
  tripToken: string,
  body: AcceptQuoteBody,
): Promise<AcceptQuoteResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/trips/${encodeURIComponent(tripRef)}/quote/accept`,
      tripToken,
      body,
    },
    acceptQuoteResponseSchema,
  );
}

/** `POST /api/trips/:ref/payments` → a pending payment (simulator or Flutterwave checkout). */
export function createPayment(
  tripRef: string,
  tripToken: string,
  body: CreatePaymentBody,
): Promise<CreatePaymentResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/trips/${encodeURIComponent(tripRef)}/payments`,
      tripToken,
      body,
    },
    createPaymentResponseSchema,
  );
}

/** `GET /api/trips/:ref/payments/:paymentRef` → server-verified payment state. */
export function getPaymentStatus(
  tripRef: string,
  tripToken: string,
  paymentRef: string,
  signal?: AbortSignal,
): Promise<CreatePaymentResponse> {
  return request(
    {
      method: 'GET',
      path: `/api/trips/${encodeURIComponent(tripRef)}/payments/${encodeURIComponent(paymentRef)}`,
      tripToken,
      ...(signal === undefined ? {} : { signal }),
    },
    createPaymentResponseSchema,
  );
}

/** `POST /api/payments` → account-owned standalone hosted pay-in. */
export function createPaymentIntent(
  body: CreatePaymentIntentBody,
  idempotencyKey: string,
): Promise<PaymentIntentResponse> {
  return request(
    { method: 'POST', path: '/api/payments', body, idempotencyKey, cache: 'no-store' },
    paymentIntentResponseSchema,
  );
}

/** `GET /api/payments/:ref` → server-verified standalone payment state. */
export function getPaymentIntentStatus(
  paymentRef: string,
  signal?: AbortSignal,
): Promise<PaymentIntentResponse> {
  return request(
    {
      method: 'GET',
      path: `/api/payments/${encodeURIComponent(paymentRef)}`,
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    },
    paymentIntentResponseSchema,
  );
}

/* ------------------------------------------------------------------------- */
/* Payouts (money OUT)                                                       */
/* ------------------------------------------------------------------------- */

/** `GET /api/payouts` → this account's payouts plus whether the gateway is enabled here. */
export function listPayouts(signal?: AbortSignal): Promise<PayoutListResponse> {
  return request(
    {
      method: 'GET',
      path: '/api/payouts',
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    },
    payoutListResponseSchema,
  );
}

/**
 * `POST /api/payouts` → records a payout, or executes it directly against SasPay when
 * `execute: true`.
 */
export function createPayout(body: CreatePayoutBody): Promise<PayoutStatusResponse> {
  return request(
    { method: 'POST', path: '/api/payouts', body, cache: 'no-store' },
    payoutStatusResponseSchema,
  );
}

export function getPayout(payoutRef: string, signal?: AbortSignal): Promise<PayoutStatusResponse> {
  return request(
    {
      method: 'GET',
      path: `/api/payouts/${encodeURIComponent(payoutRef)}`,
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    },
    payoutStatusResponseSchema,
  );
}

export function approvePayout(payoutRef: string, note?: string): Promise<PayoutStatusResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/payouts/${encodeURIComponent(payoutRef)}/approve`,
      body: note === undefined ? {} : { note },
      cache: 'no-store',
    },
    payoutStatusResponseSchema,
  );
}

/** Hands an approved payout to SasPay. The server reuses its persisted idempotency key. */
export function sendPayout(payoutRef: string, note?: string): Promise<PayoutStatusResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/payouts/${encodeURIComponent(payoutRef)}/send`,
      body: note === undefined ? {} : { note },
      cache: 'no-store',
    },
    payoutStatusResponseSchema,
  );
}

export function cancelPayout(payoutRef: string, note?: string): Promise<PayoutStatusResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/payouts/${encodeURIComponent(payoutRef)}/cancel`,
      body: note === undefined ? {} : { note },
      cache: 'no-store',
    },
    payoutStatusResponseSchema,
  );
}

/** `GET /api/trips/:ref/today` → today's programme, alerts and contacts. */
export function getToday(
  tripRef: string,
  tripToken: string,
  signal?: AbortSignal,
): Promise<TodayProgramme> {
  return request(
    {
      method: 'GET',
      path: `/api/trips/${encodeURIComponent(tripRef)}/today`,
      tripToken,
      ...(signal === undefined ? {} : { signal }),
    },
    todayProgrammeSchema,
  );
}

/** `POST /api/trips/:ref/assistant` → the Travel Assistant's answer. */
export function askAssistant(
  tripRef: string,
  tripToken: string,
  question: string,
): Promise<AssistantAnswerResponse> {
  return request(
    {
      method: 'POST',
      path: `/api/trips/${encodeURIComponent(tripRef)}/assistant`,
      tripToken,
      body: { question },
    },
    assistantAnswerResponseSchema,
  );
}

/**
 * `GET /api/agent-logs?since=&tripRef=` → the live agent log.
 * Passes `x-trip-token` when polling on behalf of a trip session.
 */
export function listAgentLogs(
  query: AgentLogsQuery,
  signal?: AbortSignal,
  tripToken?: string,
): Promise<AgentLogsResponse> {
  const params = new URLSearchParams();
  if (query.since !== undefined) params.set('since', query.since);
  if (query.tripRef !== undefined) params.set('tripRef', query.tripRef);
  if (query.runId !== undefined) params.set('runId', query.runId);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const suffix = params.size === 0 ? '' : `?${params.toString()}`;
  return request(
    {
      method: 'GET',
      path: `/api/agent-logs${suffix}`,
      ...(tripToken === undefined ? {} : { tripToken }),
      ...(signal === undefined ? {} : { signal }),
    },
    agentLogsResponseSchema,
  );
}

/* ------------------------------------------------------------------------- */
/* Offers, Clarifications, Wallet, Reports, and Consent (Phases 1–6)         */
/* ------------------------------------------------------------------------- */

export function getOffersOverview(signal?: AbortSignal): Promise<OffersOverviewResponse> {
  return request(
    {
      method: 'GET',
      path: '/api/economics/offers',
      ...(signal === undefined ? {} : { signal }),
    },
    offersOverviewResponseSchema,
  );
}

export function updateOfferTier(offerTier: OfferTier): Promise<AuthUser> {
  return request(
    {
      method: 'PUT',
      path: '/api/auth/offer-tier',
      body: { offerTier },
    },
    authUserSchema,
  );
}

export function getDataConsent(signal?: AbortSignal): Promise<AnalyticsConsent> {
  return request(
    {
      method: 'GET',
      path: '/api/auth/consent',
      ...(signal === undefined ? {} : { signal }),
    },
    analyticsConsentSchema,
  );
}

export function updateDataConsent(body: UpdateAnalyticsConsentBody): Promise<AnalyticsConsent> {
  return request(
    {
      method: 'PUT',
      path: '/api/auth/consent',
      body,
    },
    analyticsConsentSchema,
  );
}

export function addTripClarification(
  tripRef: string,
  tripToken: string,
  body: CreateClarificationBody,
): Promise<{ clarification: TripClarification; workflowStatus: TripWorkflowStatus }> {
  return request(
    {
      method: 'POST',
      path: `/api/trips/${encodeURIComponent(tripRef)}/clarifications`,
      tripToken,
      body,
    },
    z.object({
      clarification: tripClarificationSchema,
      workflowStatus: tripWorkflowStatusSchema,
    }),
  );
}

export function getWalletSummary(signal?: AbortSignal): Promise<WalletSummaryResponse> {
  return request(
    {
      method: 'GET',
      path: '/api/wallet',
      ...(signal === undefined ? {} : { signal }),
    },
    walletSummaryResponseSchema,
  );
}

/** `POST /api/wallet/top-ups` → a hosted, account-owned USD card top-up. */
export function createWalletTopUp(
  body: CreateWalletTopUpBody,
  idempotencyKey: string,
): Promise<PaymentIntentResponse> {
  return request(
    {
      method: 'POST',
      path: '/api/wallet/top-ups',
      body,
      idempotencyKey,
      cache: 'no-store',
    },
    paymentIntentResponseSchema,
  );
}

export function spendWalletCredit(body: SpendWalletCreditBody) {
  return request(
    {
      method: 'POST',
      path: '/api/wallet/spend',
      body,
    },
    z.object({
      entry: z.unknown(),
      summary: walletSummaryResponseSchema,
    }),
  );
}

export async function listTravelerReports(
  tripRef?: string,
  signal?: AbortSignal,
): Promise<TravelerReportView[]> {
  const query = tripRef ? `?tripRef=${encodeURIComponent(tripRef)}` : '';
  const res = await request(
    {
      method: 'GET',
      path: `/api/reports${query}`,
      ...(signal === undefined ? {} : { signal }),
    },
    z.object({ reports: z.array(travelerReportViewSchema) }),
  );
  return res.reports;
}

export function submitTravelerReport(body: CreateTravelerReportBody): Promise<TravelerReportView> {
  return request(
    {
      method: 'POST',
      path: '/api/reports',
      body,
    },
    travelerReportViewSchema,
  );
}

export function listCommunityMessages(
  signal?: AbortSignal,
): Promise<{ messages: CommunityMessage[] }> {
  return request(
    {
      method: 'GET',
      path: '/api/public/community/messages',
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    },
    communityMessagesResponseSchema,
  );
}

export async function postCommunityMessage(
  body: CommunityMessageCreate,
): Promise<CommunityMessage> {
  const created = await request(
    {
      method: 'POST',
      path: '/api/public/community/messages',
      body,
    },
    communityMessageCreatedSchema,
  );
  return created.message;
}

/** `POST /api/translator/translate` → Bedrock AI text translation (FR ↔ EN) with optional speech audio. */
export function translateSpeech(
  body: TranslateSpeechRequest,
  signal?: AbortSignal,
): Promise<TranslateSpeechResponse> {
  return request(
    {
      method: 'POST',
      path: '/api/translator/translate',
      body,
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    },
    translateSpeechResponseSchema,
  );
}

/** `POST /api/translator/translate-audio` → Bedrock Voxtral transcription + Bedrock translation (FR ↔ EN). */
export function translateAudio(
  body: TranslateAudioRequest,
  signal?: AbortSignal,
): Promise<TranslateSpeechResponse> {
  return request(
    {
      method: 'POST',
      path: '/api/translator/translate-audio',
      body,
      cache: 'no-store',
      ...(signal === undefined ? {} : { signal }),
    },
    translateSpeechResponseSchema,
  );
}
