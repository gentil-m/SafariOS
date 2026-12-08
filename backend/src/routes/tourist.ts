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
  assistantQuestionBodySchema,
  type CreatePaymentResponse,
  createPaymentBodySchema,
  discoverRequestSchema,
  discoverResponseSchema,
  flutterwaveWebhookSchema,
  type TripRequestBody,
  todayProgrammeSchema,
  tripMessageBodySchema,
  tripMessageResponseSchema,
  tripRequestBodySchema,
  tripRequestResponseSchema,
  tripViewSchema,
  webhookAckSchema,
} from '@safarios/shared';
import { Hono } from 'hono';
import type { AppEnv } from '../app-env';
import { ApiError, toApiError } from '../lib/errors';
import { readTripToken } from '../middleware/auth';
import { answerQuestion } from '../services/trips/assistant';
import { validationHook } from './validation';

export const touristRoutes = new Hono<AppEnv>();

const discoverHits = new Map<string, number[]>();

function allowDiscover(ip: string): boolean {
  const now = Date.now();
  const recent = (discoverHits.get(ip) ?? []).filter((at) => now - at < 60_000);
  if (recent.length >= 10) {
    discoverHits.set(ip, recent);
    return false;
  }
  recent.push(now);
  discoverHits.set(ip, recent);
  return true;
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
    const outcome = await c.var.services.discover.discover(body);
    return c.json(discoverResponseSchema.parse(outcome));
  },
);

/* ------------------------------------------------------------------------- */
/* POST /api/trips/request                                                   */
/* ------------------------------------------------------------------------- */

touristRoutes.post(
  '/trips/request',
  zValidator('json', tripRequestBodySchema, validationHook),
  async (c) => {
    const body = c.req.valid('json') as TripRequestBody;
    const services = c.var.services;
    await services.replica.ensureSeed();
    const outcome = await services.trips.requestTrip(body);
    return c.json(tripRequestResponseSchema.parse(outcome), 201);
  },
);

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

    const cardholder =
      body.card === undefined ? undefined : body.card.cardholderName.trim();
    const payment = await services.payments.createPayment({
      trip,
      invoice,
      method: body.method,
      phone: body.phone,
      customer: {
        name: cardholder !== undefined && cardholder !== '' ? cardholder : name,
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
