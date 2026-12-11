/**
 * Tourist routes (prompt.md §11, "Tourist API").
 *
 * Public, and authorised per trip by the `tripToken` handed out at creation. Handlers only
 * validate, delegate to `TripService`/`PaymentService`, and shape the response — no business
 * logic lives here (§18).
 */

import { zValidator } from '@hono/zod-validator';
import {
  type AssistantAnswerResponse,
  acceptQuoteBodySchema,
  acceptQuoteResponseSchema,
  addTripCalendarBodySchema,
  addTripCalendarResponseSchema,
  approveSimulateTripResponseSchema,
  assistantQuestionBodySchema,
  type CreatePaymentResponse,
  createClarificationBodySchema,
  createPaymentBodySchema,
  createPaymentIntentBodySchema,
  createPaymentResponseSchema,
  createPayoutBodySchema,
  type DiscoverRequest,
  discoverRequestSchema,
  discoverResponseSchema,
  emailTripDocumentsBodySchema,
  emailTripDocumentsResponseSchema,
  flutterwaveWebhookSchema,
  generateTripDocumentsBodySchema,
  paymentIntentResponseSchema,
  payoutActionBodySchema,
  payoutListResponseSchema,
  payoutStatusResponseSchema,
  proposalQuotesRequestSchema,
  proposalQuotesResponseSchema,
  type TripDiscoveryStreamEvent,
  type TripRequestBody,
  todayProgrammeSchema,
  touristSitesSearchRequestSchema,
  touristSitesSearchResponseSchema,
  travelReadinessRequestSchema,
  travelReadinessResponseSchema,
  tripClarificationSchema,
  tripDiscoveryStreamEventSchema,
  tripDocumentsResponseSchema,
  tripMessageBodySchema,
  tripMessageResponseSchema,
  tripRequestBodySchema,
  tripRequestResponseSchema,
  tripRequestsResponseSchema,
  tripViewSchema,
  webhookAckSchema,
} from '@safarios/shared';
import { Hono } from 'hono';
import type { AppEnv, AppServices } from '../app-env';
import { ApiError, toApiError } from '../lib/errors';
import { readTripToken } from '../middleware/auth';
import { answerQuestion } from '../services/trips/assistant';
import { validationHook } from './validation';

export const touristRoutes = new Hono<AppEnv>();

const discoverHits = new Map<string, number[]>();
const proposalQuoteHits = new Map<string, number[]>();
const TRIP_STREAM_MAX_EVENTS = 32;
const TRIP_STREAM_MAX_EVENT_BYTES = 32 * 1024;
const TRIP_STREAM_MAX_TOTAL_BYTES = 256 * 1024;
const TRIP_STREAM_TIMEOUT_MS = 40_000;
const tripStreamEncoder = new TextEncoder();

function tripStreamFrame(event: TripDiscoveryStreamEvent): Uint8Array {
  const parsed = tripDiscoveryStreamEventSchema.parse(event);
  const frame = `event: ${parsed.type}\ndata: ${JSON.stringify(parsed)}\n\n`;
  const encoded = tripStreamEncoder.encode(frame);
  if (encoded.byteLength > TRIP_STREAM_MAX_EVENT_BYTES) {
    throw new Error('Trip discovery stream event exceeded its size limit.');
  }
  return encoded;
}

function safeTripStreamError(error: unknown): TripDiscoveryStreamEvent {
  const apiError = toApiError(error);
  const rawDetails = apiError.details;
  const details =
    typeof rawDetails === 'object' &&
    rawDetails !== null &&
    !Array.isArray(rawDetails) &&
    'provider' in rawDetails &&
    (rawDetails.provider === 'bedrock' || rawDetails.provider === 'geocoder')
      ? rawDetails
      : undefined;
  return {
    type: 'error',
    status: apiError.status,
    error: {
      code: apiError.code,
      message: apiError.message.slice(0, 800),
      ...(details === undefined ? {} : { details }),
    },
  };
}

function allowInWindow(bucket: Map<string, number[]>, ip: string, limit: number): boolean {
  const now = Date.now();
  const recent = (bucket.get(ip) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= limit) {
    bucket.set(ip, recent);
    return false;
  }
  recent.push(now);
  bucket.set(ip, recent);
  return true;
}

function allowDiscover(ip: string): boolean {
  return allowInWindow(discoverHits, ip, 10);
}

/** Quote math is separate from place lookup so a destination search cannot exhaust it. */
function allowProposalQuotes(ip: string): boolean {
  return allowInWindow(proposalQuoteHits, ip, 8);
}

/* ------------------------------------------------------------------------- */
/* POST /api/discover                                                        */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/discover',
  zValidator('json', discoverRequestSchema, validationHook),
  async (c) => {
    const ip = c.req.header('cf-connecting-ip') ?? 'local';
    if (!allowDiscover(ip)) throw ApiError.rateLimited('Too many place lookups. Wait a minute.');
    const body = c.req.valid('json');
    const outcome = await c.var.services.discover.discover(body, { requestId: c.var.requestId });
    return c.json(discoverResponseSchema.parse(outcome));
  },
);

/* ------------------------------------------------------------------------- */
/* POST /api/trips/discover — Bedrock is required, with no deterministic fallback */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/trips/discover',
  zValidator('json', discoverRequestSchema, validationHook),
  async (c) => {
    const ip = c.req.header('cf-connecting-ip') ?? 'local';
    if (!allowDiscover(ip)) throw ApiError.rateLimited('Too many place lookups. Wait a minute.');
    const body = c.req.valid('json');
    const outcome = await c.var.services.tripDiscover.discover(body, {
      requestId: c.var.requestId,
    });
    return c.json(discoverResponseSchema.parse(outcome));
  },
);

/* ------------------------------------------------------------------------- */
/* POST /api/trips/discover/stream — bounded SSE progress for the Trip UI     */
/* ------------------------------------------------------------------------- */

export function createTripDiscoveryStreamResponse(options: {
  readonly services: AppServices;
  readonly requestId: string;
  readonly body: DiscoverRequest;
  readonly requestSignal: AbortSignal;
  readonly timeoutMs?: number;
}): Response {
  const { services, requestId, body, requestSignal, timeoutMs = TRIP_STREAM_TIMEOUT_MS } = options;
  const abortController = new AbortController();
  const timeoutController = new AbortController();
  const discoverySignal = AbortSignal.any([abortController.signal, timeoutController.signal]);
  const abortFromRequest = (): void => abortController.abort(requestSignal.reason);
  if (requestSignal.aborted) abortFromRequest();
  else requestSignal.addEventListener('abort', abortFromRequest, { once: true });

  let cancelled = false;
  let timedOut = false;
  let streamTimer: ReturnType<typeof setTimeout> | undefined;
  const clearStreamTimer = (): void => {
    if (streamTimer !== undefined) {
      clearTimeout(streamTimer);
      streamTimer = undefined;
    }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let eventCount = 0;
      let totalBytes = 0;
      const send = (event: TripDiscoveryStreamEvent): void => {
        if (cancelled || abortController.signal.aborted) return;
        const limit = event.type === 'error' ? TRIP_STREAM_MAX_EVENTS : TRIP_STREAM_MAX_EVENTS - 1;
        if (eventCount >= limit) {
          throw new Error('Trip discovery stream exceeded its event limit.');
        }
        const frame = tripStreamFrame(event);
        if (totalBytes + frame.byteLength > TRIP_STREAM_MAX_TOTAL_BYTES) {
          throw new Error('Trip discovery stream exceeded its byte limit.');
        }
        eventCount += 1;
        totalBytes += frame.byteLength;
        controller.enqueue(frame);
      };

      streamTimer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort(
          new DOMException('Trip discovery stream timed out.', 'TimeoutError'),
        );
      }, timeoutMs);

      void (async () => {
        try {
          await services.tripDiscover.discover(body, {
            signal: discoverySignal,
            requestId,
            onEvent: send,
          });
        } catch (error) {
          if (!cancelled && !abortController.signal.aborted) {
            const streamError = timedOut
              ? new ApiError(
                  'upstream_error',
                  'Trip discovery exceeded its server time limit. Retry in a moment.',
                  { category: 'timeout' },
                )
              : error;
            try {
              send(safeTripStreamError(streamError));
            } catch {
              // The stream is intentionally bounded; a full or cancelled stream is not recoverable.
            }
          }
        } finally {
          clearStreamTimer();
          requestSignal.removeEventListener('abort', abortFromRequest);
          if (!cancelled) {
            try {
              controller.close();
            } catch {
              // A concurrent client cancellation already closed the readable side.
            }
          }
        }
      })();
    },
    cancel(reason) {
      cancelled = true;
      clearStreamTimer();
      abortController.abort(reason);
      requestSignal.removeEventListener('abort', abortFromRequest);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'cache-control': 'no-cache, no-transform',
      'content-type': 'text/event-stream; charset=utf-8',
      'x-content-type-options': 'nosniff',
    },
  });
}

touristRoutes.post(
  '/trips/discover/stream',
  zValidator('json', discoverRequestSchema, validationHook),
  async (c) => {
    const ip = c.req.header('cf-connecting-ip') ?? 'local';
    if (!allowDiscover(ip)) throw ApiError.rateLimited('Too many place lookups. Wait a minute.');
    return createTripDiscoveryStreamResponse({
      services: c.var.services,
      requestId: c.var.requestId,
      body: c.req.valid('json'),
      requestSignal: c.req.raw.signal,
    });
  },
);

/* ------------------------------------------------------------------------- */
/* POST /api/trips/proposal-quotes — 3-tier AI quotes + 10% contingency      */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/trips/proposal-quotes',
  zValidator('json', proposalQuotesRequestSchema, validationHook),
  async (c) => {
    const ip = c.req.header('cf-connecting-ip') ?? 'local';
    if (!allowProposalQuotes(ip)) {
      throw ApiError.rateLimited('Too many quote calculations. Wait a minute.');
    }
    const body = c.req.valid('json');
    const result = await c.var.services.proposalQuotes.generate(body, {
      requestId: c.var.requestId,
      signal: c.req.raw.signal,
    });
    c.header('cache-control', 'no-store');
    return c.json(proposalQuotesResponseSchema.parse(result));
  },
);

/* ------------------------------------------------------------------------- */
/* POST /api/trips/request                                                   */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/tourist-sites/search',
  zValidator('json', touristSitesSearchRequestSchema, validationHook),
  async (c) => {
    const ip = c.req.header('cf-connecting-ip') ?? 'local';
    if (!allowDiscover(ip)) {
      throw ApiError.rateLimited('Too many place lookups. Wait a minute.');
    }
    const result = await c.var.services.touristSites.search(c.req.valid('json'));
    c.header('cache-control', 'no-store');
    return c.json(touristSitesSearchResponseSchema.parse(result));
  },
);

touristRoutes.post(
  '/travel-readiness',
  zValidator('json', travelReadinessRequestSchema, validationHook),
  async (c) => {
    const accountRef = await c.var.services.auth.authenticate(c.req.raw);
    const result = await c.var.services.travelReadiness.search(accountRef, c.req.valid('json'));
    c.header('cache-control', 'no-store');
    return c.json(travelReadinessResponseSchema.parse(result));
  },
);

touristRoutes.post(
  '/trips/request',
  zValidator('json', tripRequestBodySchema, validationHook),
  async (c) => {
    const body = c.req.valid('json') as TripRequestBody;
    const services = c.var.services;
    const accountRef = await services.auth.tryAuthenticate(c.req.raw);
    const authContext = accountRef === null ? null : { accountRef };
    await services.replica.ensureSeed();
    const outcome = await services.trips.requestTrip(body, authContext);
    return c.json(tripRequestResponseSchema.parse(outcome), 201);
  },
);

/* ------------------------------------------------------------------------- */
/* GET /api/trips/requests — authenticated customer's own request queue       */
/* ------------------------------------------------------------------------- */

touristRoutes.get('/trips/requests', async (c) => {
  const services = c.var.services;
  const accountRef = await services.auth.authenticate(c.req.raw);
  const account = await services.auth.me(accountRef);
  await services.replica.ensureSeed();
  const requests = await services.trips.listRequestsForAccount(accountRef, account.email);
  c.header('cache-control', 'no-store');
  return c.json(tripRequestsResponseSchema.parse({ requests }));
});

/* ------------------------------------------------------------------------- */
/* POST /api/trips/:ref/calendar — confirm the request on Google Calendar    */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/trips/:ref/calendar',
  zValidator('json', addTripCalendarBodySchema, validationHook),
  async (c) => {
    const services = c.var.services;
    const accountRef = await services.auth.authenticate(c.req.raw);
    const account = await services.auth.me(accountRef);
    await services.replica.ensureSeed();
    const result = await services.trips.addRequestToCalendar(
      c.req.param('ref'),
      accountRef,
      account.email,
      c.req.valid('json').endDate,
    );
    c.header('cache-control', 'no-store');
    return c.json(addTripCalendarResponseSchema.parse(result));
  },
);

touristRoutes.post('/trips/:ref/approve-simulate', async (c) => {
  const services = c.var.services;
  if (!services.config.demoMode || services.config.isProduction) {
    throw ApiError.forbidden('Simulated trip approval is disabled in this environment.');
  }
  const accountRef = await services.auth.authenticate(c.req.raw);
  const account = await services.auth.me(accountRef);
  await services.replica.ensureSeed();
  const trip = await services.trips.approveSimulated(c.req.param('ref'), accountRef, account.email);
  c.header('cache-control', 'no-store');
  return c.json(approveSimulateTripResponseSchema.parse({ trip, simulated: true }));
});

/* ------------------------------------------------------------------------- */
/* GET /api/trips/:ref                                                       */
/* ------------------------------------------------------------------------- */

touristRoutes.get('/trips/:ref', async (c) => {
  const url = new URL(c.req.url);
  const services = c.var.services;
  await services.replica.ensureSeed();
  const view = await services.trips.getTripView(c.req.param('ref'), readTripToken(c.req.raw, url));
  return c.json(tripViewSchema.parse(view));
});

/* ------------------------------------------------------------------------- */
/* /api/trips/:ref/documents — AI-simulated vouchers, taxi & business card   */
/* ------------------------------------------------------------------------- */

async function resolveTripDocumentAuth(
  services: AppServices,
  rawRequest: Request,
  url: URL,
): Promise<{
  readonly tripToken: string | null;
  readonly accountRef: string | null;
  readonly accountEmail: string | null;
}> {
  const tripToken = readTripToken(rawRequest, url);
  const accountRef = await services.auth.tryAuthenticate(rawRequest);
  let accountEmail: string | null = null;
  if (accountRef !== null) {
    try {
      const account = await services.auth.me(accountRef);
      accountEmail = account.email;
    } catch {
      accountEmail = null;
    }
  }
  return { tripToken, accountRef, accountEmail };
}

touristRoutes.get('/trips/:ref/documents', async (c) => {
  const url = new URL(c.req.url);
  const services = c.var.services;
  await services.replica.ensureSeed();
  const auth = await resolveTripDocumentAuth(services, c.req.raw, url);
  const tripRef = c.req.param('ref');
  const documents = await services.trips.listTripDocuments(tripRef, auth);
  c.header('cache-control', 'no-store');
  return c.json(tripDocumentsResponseSchema.parse({ tripRef, documents }));
});

touristRoutes.post(
  '/trips/:ref/documents/generate',
  zValidator('json', generateTripDocumentsBodySchema, validationHook),
  async (c) => {
    const url = new URL(c.req.url);
    const services = c.var.services;
    await services.replica.ensureSeed();
    const auth = await resolveTripDocumentAuth(services, c.req.raw, url);
    const body = c.req.valid('json');
    const result = await services.trips.generateTripDocuments(c.req.param('ref'), auth, {
      ...(body.locale === undefined ? {} : { locale: body.locale }),
      ...(body.sendEmail === undefined ? {} : { sendEmail: body.sendEmail }),
      requestId: c.var.requestId,
    });
    c.header('cache-control', 'no-store');
    return c.json(tripDocumentsResponseSchema.parse(result));
  },
);

touristRoutes.post(
  '/trips/:ref/documents/email',
  zValidator('json', emailTripDocumentsBodySchema, validationHook),
  async (c) => {
    const url = new URL(c.req.url);
    const services = c.var.services;
    await services.replica.ensureSeed();
    const auth = await resolveTripDocumentAuth(services, c.req.raw, url);
    const body = c.req.valid('json');
    const result = await services.trips.emailTripDocuments(c.req.param('ref'), auth, {
      ...(body.locale === undefined ? {} : { locale: body.locale }),
      requestId: c.var.requestId,
    });
    c.header('cache-control', 'no-store');
    return c.json(emailTripDocumentsResponseSchema.parse(result));
  },
);

/* ------------------------------------------------------------------------- */
/* POST /api/trips/:ref/messages                                             */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/trips/:ref/messages',
  zValidator('json', tripMessageBodySchema, validationHook),
  async (c) => {
    const url = new URL(c.req.url);
    const services = c.var.services;
    await services.replica.ensureSeed();
    const result = await services.trips.addMessage(
      c.req.param('ref'),
      readTripToken(c.req.raw, url),
      c.req.valid('json').text,
    );
    return c.json(tripMessageResponseSchema.parse(result), 202);
  },
);

touristRoutes.post(
  '/trips/:ref/clarifications',
  zValidator('json', createClarificationBodySchema, validationHook),
  async (c) => {
    const url = new URL(c.req.url);
    const services = c.var.services;
    await services.replica.ensureSeed();
    const trip = await services.trips.requireTrip(
      c.req.param('ref'),
      readTripToken(c.req.raw, url),
    );
    const customer = await services.replica.getRow('customers', trip.customer_ref);
    const authorName = typeof customer?.['name'] === 'string' ? customer['name'] : 'Traveller';
    const result = await services.operations.addClarification({
      tripRef: trip.ref,
      authorType: 'client',
      authorRef: trip.customer_ref,
      authorName,
      body: c.req.valid('json'),
    });
    return c.json(
      {
        clarification: tripClarificationSchema.parse(result.clarification),
        workflowStatus: result.workflowStatus,
      },
      201,
    );
  },
);

/* ------------------------------------------------------------------------- */
/* POST /api/trips/:ref/quote/accept                                         */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/trips/:ref/quote/accept',
  zValidator('json', acceptQuoteBodySchema, validationHook),
  async (c) => {
    const url = new URL(c.req.url);
    const services = c.var.services;
    await services.replica.ensureSeed();
    const result = await services.trips.acceptQuote(
      c.req.param('ref'),
      readTripToken(c.req.raw, url),
      c.req.valid('json').quoteRef,
    );
    return c.json(acceptQuoteResponseSchema.parse(result));
  },
);

/* ------------------------------------------------------------------------- */
/* POST /api/trips/:ref/payments                                             */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/trips/:ref/payments',
  zValidator('json', createPaymentBodySchema, validationHook),
  async (c) => {
    const url = new URL(c.req.url);
    const services = c.var.services;
    await services.replica.ensureSeed();
    const tripRef = c.req.param('ref');
    const trip = await services.trips.requireTrip(tripRef, readTripToken(c.req.raw, url));
    const body = c.req.valid('json');

    const invoice = await services.trips.openInvoice(trip.ref);
    const customer = await services.replica.getRow('customers', trip.customer_ref);
    const name = typeof customer?.['name'] === 'string' ? customer['name'] : 'Traveller';
    const email =
      typeof customer?.['email'] === 'string' ? customer['email'] : 'traveller@example.com';

    const payment = await services.payments.createPayment({
      trip,
      invoice,
      method: body.method,
      phone: body.phone,
      customer: {
        name,
        email,
        ...(body.phone === undefined ? {} : { phone: body.phone }),
      },
    });

    // The simulator has nothing to verify remotely: schedule its confirmation on the same Worker
    // request, so the demo advances without an external service.
    if (payment.simulated) {
      c.executionCtx.waitUntil(
        (async () => {
          await new Promise((resolve) => setTimeout(resolve, services.payments.simulatedDelayMs));
          try {
            await services.payments.confirmPayment({
              paymentRef: payment.paymentRef,
              trusted: true,
            });
          } catch {
            // The tourist can retry from the payment page; a failure is visible in the log.
          }
        })(),
      );
    }

    const response: CreatePaymentResponse = {
      paymentRef: payment.paymentRef,
      status: payment.status,
      amountCents: payment.amountCents,
      method: payment.method,
      provider: payment.provider,
      checkoutUrl: payment.checkoutUrl,
      simulated: payment.simulated,
    };
    return c.json(response, 201);
  },
);

/* ------------------------------------------------------------------------- */
/* GET /api/trips/:ref/payments/:paymentRef                                  */
/* ------------------------------------------------------------------------- */

touristRoutes.get('/trips/:ref/payments/:paymentRef', async (c) => {
  const url = new URL(c.req.url);
  const services = c.var.services;
  await services.replica.ensureSeed();
  const trip = await services.trips.requireTrip(c.req.param('ref'), readTripToken(c.req.raw, url));
  const paymentRow = await services.replica.getRow('payments', c.req.param('paymentRef'));
  if (paymentRow === null || paymentRow['trip_ref'] !== trip.ref) {
    throw ApiError.notFound('Payment not found for this trip.');
  }
  const response = await services.payments.getPaymentStatus(c.req.param('paymentRef'));
  return c.json(createPaymentResponseSchema.parse(response));
});

/* ------------------------------------------------------------------------- */
/* POST /api/payments — standalone International Payin                       */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/payments',
  zValidator('json', createPaymentIntentBodySchema, validationHook),
  async (c) => {
    const services = c.var.services;
    const accountRef = await services.auth.authenticate(c.req.raw);
    const idempotencyKey = c.req.header('idempotency-key')?.trim() ?? '';
    if (!/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
      throw new ApiError(
        'validation_failed',
        'A valid Idempotency-Key header is required for a standalone payment.',
      );
    }
    const account = await services.auth.me(accountRef);
    const body = c.req.valid('json');
    const response = await services.payments.createPaymentIntent({
      accountRef,
      idempotencyKey,
      amountMinor: body.amountMinor,
      currency: body.currency,
      method: body.method,
      ...(body.phone === undefined ? {} : { phone: body.phone }),
      ...(body.reference === undefined ? {} : { reference: body.reference }),
      customer: { name: account.fullName, email: account.email },
    });
    await services.events.notifyOperator({
      level: 'info',
      title: 'New deposit payment',
      body: `${account.fullName} initiated ${body.currency} payment (${body.method})`,
    });
    c.header('cache-control', 'no-store');
    return c.json(paymentIntentResponseSchema.parse(response), 201);
  },
);

/* ------------------------------------------------------------------------- */
/* GET /api/payments/:ref — account-scoped, provider-verified status          */
/* ------------------------------------------------------------------------- */

touristRoutes.get('/payments/:ref', async (c) => {
  const accountRef = await c.var.services.auth.authenticate(c.req.raw);
  const response = await c.var.services.payments.getPaymentIntentStatus(
    accountRef,
    c.req.param('ref'),
  );
  c.header('cache-control', 'no-store');
  return c.json(paymentIntentResponseSchema.parse(response));
});

/* ------------------------------------------------------------------------- */
/* /api/payouts — money OUT to partners                                      */
/*                                                                           */
/* Authenticated exactly like the pay-in routes above (account JWT, scoped by */
/* `account_ref`), but a completely separate lifecycle: nothing here is       */
/* reachable from a tourist deposit, and a second approval step plus a        */
/* `PAYOUTS_ENABLED` switch gate the only call that moves money.              */
/* ------------------------------------------------------------------------- */

touristRoutes.get('/payouts', async (c) => {
  const accountRef = await c.var.services.auth.authenticate(c.req.raw);
  const result = await c.var.services.payouts.list(accountRef);
  c.header('cache-control', 'no-store');
  return c.json(payoutListResponseSchema.parse(result));
});

touristRoutes.post(
  '/payouts',
  zValidator('json', createPayoutBodySchema, validationHook),
  async (c) => {
    const accountRef = await c.var.services.auth.authenticate(c.req.raw);
    const body = c.req.valid('json');
    if (body.execute === true) {
      const result = await c.var.services.payouts.createAndSend({
        accountRef,
        actorRef: accountRef,
        body,
      });
      await c.var.services.events.notifyOperator({
        level: 'info',
        title: 'Partner payout created',
        body: `${result.payout.recipientName} (${result.payout.currency})`,
      });
      c.header('cache-control', 'no-store');
      return c.json(
        payoutStatusResponseSchema.parse({
          payout: result.payout,
          gateway: c.var.services.payouts.gatewayStatus(),
          redirectUrl: result.redirectUrl,
          providerProof: result.providerProof,
        }),
        201,
      );
    }
    const payout = await c.var.services.payouts.create({
      accountRef,
      actorRef: accountRef,
      body,
    });
    await c.var.services.events.notifyOperator({
      level: 'info',
      title: 'Partner payout created',
      body: `${payout.recipientName} (${payout.currency})`,
    });
    c.header('cache-control', 'no-store');
    return c.json(
      payoutStatusResponseSchema.parse({
        payout,
        gateway: c.var.services.payouts.gatewayStatus(),
      }),
      201,
    );
  },
);

touristRoutes.post(
  '/payouts/send',
  zValidator('json', createPayoutBodySchema, validationHook),
  async (c) => {
    const accountRef = await c.var.services.auth.authenticate(c.req.raw);
    const result = await c.var.services.payouts.createAndSend({
      accountRef,
      actorRef: accountRef,
      body: c.req.valid('json'),
    });
    c.header('cache-control', 'no-store');
    return c.json(
      payoutStatusResponseSchema.parse({
        payout: result.payout,
        gateway: c.var.services.payouts.gatewayStatus(),
        redirectUrl: result.redirectUrl,
        providerProof: result.providerProof,
      }),
      201,
    );
  },
);

touristRoutes.get('/payouts/:ref', async (c) => {
  const accountRef = await c.var.services.auth.authenticate(c.req.raw);
  const result = await c.var.services.payouts.detailWithProof(accountRef, c.req.param('ref'));
  c.header('cache-control', 'no-store');
  return c.json(
    payoutStatusResponseSchema.parse({
      payout: result.payout,
      gateway: c.var.services.payouts.gatewayStatus(),
      providerProof: result.providerProof,
    }),
  );
});

touristRoutes.post(
  '/payouts/:ref/approve',
  zValidator('json', payoutActionBodySchema, validationHook),
  async (c) => {
    const accountRef = await c.var.services.auth.authenticate(c.req.raw);
    const account = await c.var.services.auth.me(accountRef);
    const body = c.req.valid('json');
    const payout = await c.var.services.payouts.approve({
      accountRef,
      payoutRef: c.req.param('ref'),
      actorRef: accountRef,
      actorEmail: account.email,
      ...(body.note === undefined ? {} : { note: body.note }),
    });
    c.header('cache-control', 'no-store');
    return c.json(
      payoutStatusResponseSchema.parse({
        payout,
        gateway: c.var.services.payouts.gatewayStatus(),
      }),
    );
  },
);

touristRoutes.post(
  '/payouts/:ref/send',
  zValidator('json', payoutActionBodySchema, validationHook),
  async (c) => {
    const accountRef = await c.var.services.auth.authenticate(c.req.raw);
    const payout = await c.var.services.payouts.send({
      accountRef,
      payoutRef: c.req.param('ref'),
      actorRef: accountRef,
    });
    c.header('cache-control', 'no-store');
    return c.json(
      payoutStatusResponseSchema.parse({
        payout,
        gateway: c.var.services.payouts.gatewayStatus(),
      }),
    );
  },
);

touristRoutes.post(
  '/payouts/:ref/cancel',
  zValidator('json', payoutActionBodySchema, validationHook),
  async (c) => {
    const accountRef = await c.var.services.auth.authenticate(c.req.raw);
    const body = c.req.valid('json');
    const payout = await c.var.services.payouts.cancel({
      accountRef,
      payoutRef: c.req.param('ref'),
      actorRef: accountRef,
      ...(body.note === undefined ? {} : { note: body.note }),
    });
    c.header('cache-control', 'no-store');
    return c.json(
      payoutStatusResponseSchema.parse({
        payout,
        gateway: c.var.services.payouts.gatewayStatus(),
      }),
    );
  },
);

/* ------------------------------------------------------------------------- */
/* GET /api/trips/:ref/today                                                 */
/* ------------------------------------------------------------------------- */

touristRoutes.get('/trips/:ref/today', async (c) => {
  const url = new URL(c.req.url);
  const services = c.var.services;
  await services.replica.ensureSeed();
  const programme = await services.trips.todayProgramme(
    c.req.param('ref'),
    readTripToken(c.req.raw, url),
  );
  return c.json(todayProgrammeSchema.parse(programme));
});

/* ------------------------------------------------------------------------- */
/* POST /api/trips/:ref/assistant                                            */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/trips/:ref/assistant',
  zValidator('json', assistantQuestionBodySchema, validationHook),
  async (c) => {
    const url = new URL(c.req.url);
    const services = c.var.services;
    await services.replica.ensureSeed();
    const trip = await services.trips.requireTrip(
      c.req.param('ref'),
      readTripToken(c.req.raw, url),
    );
    const input = await services.trips.projectionInput(trip);
    const answer: AssistantAnswerResponse = answerQuestion(input, c.req.valid('json').question);
    return c.json(answer);
  },
);

/* ------------------------------------------------------------------------- */
/* POST /api/webhooks/flutterwave                                            */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/webhooks/flutterwave',
  zValidator('json', flutterwaveWebhookSchema, validationHook),
  async (c) => {
    const services = c.var.services;
    // 1. The `verif-hash` header must match the secret hash set in the Flutterwave dashboard.
    const signature = services.payments.verifyWebhookSignature(c.req.header('verif-hash') ?? null);
    if (!signature.ok) {
      throw new ApiError('unauthorized', signature.reason ?? 'Invalid webhook signature.');
    }
    // 2. The transaction is re-verified server-side before any state changes (§6.6).
    try {
      await services.payments.handleFlutterwaveWebhook(c.req.valid('json'));
    } catch (error) {
      // Flutterwave retries on a non-200 answer; a verification failure is acknowledged so the
      // retry storm does not hide a real error in our own logs.
      const apiError = toApiError(error);
      if (apiError.code === 'internal_error') throw error;
    }
    return c.json(webhookAckSchema.parse({ status: 'ok' }));
  },
);

/* ------------------------------------------------------------------------- */
/* POST /api/webhooks/saspay                                                 */
/* ------------------------------------------------------------------------- */

touristRoutes.post('/webhooks/saspay', async (c) => {
  const services = c.var.services;
  const rawBody = await c.req.text();
  const signature = await services.payments.verifySasPayWebhook({
    rawBody,
    signature: c.req.header('x-webhook-signature') ?? null,
    timestamp: c.req.header('x-webhook-timestamp') ?? null,
  });
  if (!signature.ok) {
    throw new ApiError('unauthorized', signature.reason ?? 'Invalid SasPay webhook signature.');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new ApiError('validation_failed', 'SasPay webhook payload must be valid JSON.');
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof (parsed as Record<string, unknown>)['event'] !== 'string' ||
    typeof (parsed as Record<string, unknown>)['data'] !== 'object' ||
    (parsed as Record<string, unknown>)['data'] === null ||
    Array.isArray((parsed as Record<string, unknown>)['data'])
  ) {
    throw new ApiError('validation_failed', 'SasPay webhook payload must include event and data.');
  }
  const body = parsed as { event: string; data: Record<string, unknown> };
  try {
    await services.payments.handleSasPayWebhook(body);
  } catch (error) {
    const apiError = toApiError(error);
    if (apiError.code === 'internal_error') throw error;
  }
  return c.json(webhookAckSchema.parse({ status: 'ok' }));
});
