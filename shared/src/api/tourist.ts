/**
 * Tourist API contracts (prompt.md section 11, "Tourist API").
 *
 * Public, rate-limited, and authorised by an unguessable `tripToken` returned at creation.
 * camelCase on the wire; money in integer US cents with a `Cents` suffix (money rule).
 *
 * The response shapes describe what the tourist app renders: the trip view, the day
 * programme, the quote and the payment. They are projections built by the backend from the
 * tables — not table rows.
 */
import { z } from 'zod';
import { itinerarySchema } from '../itinerary';
import { centsSchema, percentSchema } from '../money';
import { isoDateSchema, isoDateTimeSchema } from '../schema/common';
import {
  bookingStatusSchema,
  CHANNELS,
  INCIDENT_STATUSES,
  INCIDENT_TYPES,
  PAYMENT_METHODS,
  PAYMENT_STATUSES,
  QUOTE_STATUSES,
  STEP_KINDS,
  TRIP_STATUSES,
} from '../schema/tables';
import { PROPOSAL_HIGHLIGHT_CATEGORIES, PROPOSAL_HIGHLIGHT_PRIORITIES } from '../trip-highlights';
import { offerTierSchema } from './auth';
import { tripTokenSchema } from './common';
import { discoverMapCardSchema } from './discover';
import {
  bookingConfirmationRecordSchema,
  quoteBreakdownViewSchema,
  quoteVerificationStatusSchema,
  tripClarificationSchema,
  tripWorkflowStatusSchema,
} from './economics';
import { cardPaymentDetailsSchema } from './payment-card';
import {
  travelDocumentContextSchema,
  travelDocumentEmailStatusSchema,
  tripTravelDocumentSchema,
} from './travel-documents';

export {
  type CardPaymentDetails,
  cardPaymentDetailsSchema,
  type PaymentBillingAddress,
  paymentBillingAddressSchema,
} from './payment-card';

/* ------------------------------------------------------------------------- */
/* POST /api/trips/request                                                   */
/* ------------------------------------------------------------------------- */

export const tripRequestCustomerSchema = z.object({
  name: z.string().min(1),
  email: z.email(),
  phone: z.string().min(3).optional(),
  country: z.string().min(2).optional(),
});
export type TripRequestCustomer = z.infer<typeof tripRequestCustomerSchema>;

export const QUOTE_TIERS = ['economy', 'comfort', 'prestige'] as const;
export const quoteTierSchema = z.enum(QUOTE_TIERS);
export type QuoteTier = z.infer<typeof quoteTierSchema>;

export const selectedQuoteSummarySchema = z.object({
  tier: quoteTierSchema,
  baseSubtotalCents: centsSchema,
  contingencyCents: centsSchema,
  freeTotalCents: centsSchema,
  premiumTotalCents: centsSchema,
});
export type SelectedQuoteSummary = z.infer<typeof selectedQuoteSummarySchema>;

export const tripRequestBodySchema = z.object({
  customer: tripRequestCustomerSchema,
  /** Offer selected for this trip; selecting Premium is not proof of payment. */
  offerTier: offerTierSchema.default('premium'),
  /** Selected 3-tier devis level from /trip overlay when provided. */
  quoteTier: quoteTierSchema.optional(),
  /** Computed tier summary (subtotal + 10% contingency + Free/Premium totals) from /trip. */
  selectedQuoteSummary: selectedQuoteSummarySchema.optional(),
  /** The tourist's own words. */
  text: z.string().min(1).max(4000),
  pax: z.number().int().min(1).max(30).optional(),
  /** Budget in US cents (money rule). */
  budgetUsd: z.number().int().min(0).optional(),
  startDate: isoDateSchema.optional(),
  /** Where the request came from; defaults to `web`. */
  channel: z.enum(CHANNELS).default('web'),
  /**
   * Route resolved on the planning screen (origin, destination, coordinates, geometry).
   * Stored with the trip so Current Travel can plot the same map later.
   */
  plannedRoute: discoverMapCardSchema.optional(),
  /** Optional discovery context captured on `/trip` for AI-simulated travel documents. */
  travelDocContext: travelDocumentContextSchema.optional(),
});
/** Input keeps the defaulted offer optional for internal callers; HTTP validation supplies it. */
export type TripRequestBody = z.input<typeof tripRequestBodySchema>;

export const tripRequestResponseSchema = z.object({
  tripRef: z.string().min(1),
  tripToken: tripTokenSchema,
  runId: z.string().min(1),
  travelDocuments: z.array(tripTravelDocumentSchema).default([]),
  documentsEmailStatus: travelDocumentEmailStatusSchema.optional(),
});
export type TripRequestResponse = z.infer<typeof tripRequestResponseSchema>;

/** `POST /api/trips/:ref/calendar` — add the saved request to the connected Google calendar. */
export const addTripCalendarBodySchema = z.object({
  /** Inclusive last day of the stay. Google receives the following day as the exclusive end. */
  endDate: isoDateSchema,
});
export type AddTripCalendarBody = z.infer<typeof addTripCalendarBodySchema>;

export const addTripCalendarResponseSchema = z.object({
  added: z.literal(true),
});
export type AddTripCalendarResponse = z.infer<typeof addTripCalendarResponseSchema>;

/* ------------------------------------------------------------------------- */
/* GET /api/trips/:ref  → TripView                                          */
/* ------------------------------------------------------------------------- */

/**
 * Why a trip has no quote. `pending` is the normal transient state while an agent run is in
 * flight; `route_not_offered` is the R8 refusal and must be shown to the tourist verbatim
 * ("this route is not offered yet, contact the operator") — never as a generic error.
 */
export const QUOTE_UNAVAILABLE_REASONS = [
  'pending',
  'route_not_offered',
  'over_budget',
  'no_template',
  'failed',
] as const;
export const quoteUnavailableReasonSchema = z.enum(QUOTE_UNAVAILABLE_REASONS);
export type QuoteUnavailableReason = z.infer<typeof quoteUnavailableReasonSchema>;

/** A route the operator does not sell, as the tourist app must display it. */
export const unroutableRouteSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  /** `missing`: no `trajets` row at all; `inactive`: exists but switched off; `on_quote`: level 3. */
  why: z.enum(['missing', 'inactive', 'on_quote']),
  day: z.number().int().min(1).nullable().default(null),
});
export type UnroutableRoute = z.infer<typeof unroutableRouteSchema>;

export const tripStepViewSchema = z.object({
  stepRef: z.string().min(1),
  day: z.number().int().min(1),
  seq: z.number().int().min(1),
  kind: z.enum(STEP_KINDS),
  startAt: isoDateTimeSchema.nullable(),
  endAt: isoDateTimeSchema.nullable(),
  title: z.string().min(1),
  description: z.string().nullable(),
  status: z.string().min(1),
  /** Tourist notes attached to the step's route (never invented by the UI). */
  touristNotes: z.array(z.string()).default([]),
});
export type TripStepView = z.infer<typeof tripStepViewSchema>;

export const quoteLineViewSchema = z.object({
  kind: z.enum(['transfer', 'night', 'activity', 'permit', 'guide', 'park_entry']),
  label: z.string().min(1),
  partnerCostCents: centsSchema,
  detail: z.string(),
  touristNotes: z.array(z.string()).default([]),
  day: z.number().int().optional(),
  supplierName: z.string().optional(),
  commissionPct: z.number().min(0).max(100).optional(),
  commissionCents: centsSchema.optional(),
});
export type QuoteLineView = z.infer<typeof quoteLineViewSchema>;

export const quoteViewSchema = z.object({
  quoteRef: z.string().min(1),
  version: z.number().int().min(1),
  status: z.enum(QUOTE_STATUSES),
  currency: z.literal('USD'),
  subtotalCents: centsSchema,
  marginCents: centsSchema,
  taxCents: centsSchema,
  totalCents: centsSchema,
  depositCents: centsSchema,
  lines: z.array(quoteLineViewSchema),
  touristNotes: z.array(z.string()).default([]),
  explanation: z.string().nullable(),
  breakdown: quoteBreakdownViewSchema.nullable().default(null),
});
export type QuoteView = z.infer<typeof quoteViewSchema>;

export const contactsViewSchema = z.object({
  operatorName: z.string().min(1),
  operatorPhone: z.string().nullable(),
  operatorEmail: z.string().nullable(),
  driver: z
    .object({ name: z.string().min(1), phone: z.string().min(1) })
    .nullable()
    .default(null),
  guide: z
    .object({ name: z.string().min(1), phone: z.string().min(1) })
    .nullable()
    .default(null),
});
export type ContactsView = z.infer<typeof contactsViewSchema>;

export const tripIncidentViewSchema = z.object({
  incidentRef: z.string().min(1),
  type: z.enum(INCIDENT_TYPES),
  status: z.enum(INCIDENT_STATUSES),
  summary: z.string(),
  openedAt: isoDateTimeSchema,
});
export type TripIncidentView = z.infer<typeof tripIncidentViewSchema>;

export const tripBookingViewSchema = z.object({
  bookingRef: z.string().min(1),
  kind: z.enum(['room', 'permit', 'vehicle', 'driver', 'guide']),
  label: z.string().min(1),
  status: bookingStatusSchema,
  dateFrom: isoDateSchema,
  dateTo: isoDateSchema,
});
export type TripBookingView = z.infer<typeof tripBookingViewSchema>;

export const tripViewSchema = z.object({
  tripRef: z.string().min(1),
  title: z.string().min(1),
  status: z.enum(TRIP_STATUSES),
  workflowStatus: tripWorkflowStatusSchema.optional(),
  quoteVerificationStatus: quoteVerificationStatusSchema.default('not_ready'),
  pax: z.number().int().min(1),
  startDate: isoDateSchema.nullable(),
  endDate: isoDateSchema.nullable(),
  budgetCents: centsSchema.nullable(),
  itinerary: itinerarySchema.nullable(),
  quote: quoteViewSchema.nullable(),
  /**
   * Why there is no quote yet, when `quote` is null. Without this the tourist app cannot tell
   * "the agents are still working" from "we do not sell this route", and the refusal rule of
   * R8 ("a route missing from `trajets` is not proposed: say so and invite the tourist to
   * contact the operator") has nowhere to surface.
   */
  quoteUnavailableReason: quoteUnavailableReasonSchema.nullable().default(null),
  /** The routes that could not be priced, when the reason is `route_not_offered`. */
  unroutable: z.array(unroutableRouteSchema).default([]),
  touristNotes: z.array(z.string()).default([]),
  steps: z.array(tripStepViewSchema),
  contacts: contactsViewSchema,
  bookings: z.array(tripBookingViewSchema).default([]),
  bookingConfirmations: z.array(bookingConfirmationRecordSchema).default([]),
  /** AI-simulated travel documents persisted per trip (hotels, taxi, business card, vouchers). */
  travelDocuments: z.array(tripTravelDocumentSchema).default([]),
  clarifications: z.array(tripClarificationSchema).default([]),
  incidents: z.array(tripIncidentViewSchema).default([]),
  /**
   * Route saved when the trip was requested. `null` when planning had no resolved map
   * (older trips, or a request that never identified a place).
   */
  plannedRoute: discoverMapCardSchema.nullable().default(null),
  /** Last update of the trip row, for cheap change detection. */
  updatedAt: isoDateTimeSchema,
});
export type TripView = z.infer<typeof tripViewSchema>;

/** `GET /api/trips/requests` — requests belonging to the authenticated tourist account. */
export const tripRequestsResponseSchema = z.object({
  requests: z.array(tripViewSchema).max(100),
});
export type TripRequestsResponse = z.infer<typeof tripRequestsResponseSchema>;

/* ------------------------------------------------------------------------- */
/* POST /api/trips/:ref/approve-simulate                                     */
/* ------------------------------------------------------------------------- */

export const approveSimulateTripResponseSchema = z.object({
  trip: tripViewSchema,
  simulated: z.literal(true),
});
export type ApproveSimulateTripResponse = z.infer<typeof approveSimulateTripResponseSchema>;

/* ------------------------------------------------------------------------- */
/* POST /api/trips/:ref/messages                                             */
/* ------------------------------------------------------------------------- */

export const tripMessageBodySchema = z.object({
  text: z.string().min(1).max(4000),
});
export type TripMessageBody = z.infer<typeof tripMessageBodySchema>;

export const tripMessageResponseSchema = z.object({
  runId: z.string().min(1),
});
export type TripMessageResponse = z.infer<typeof tripMessageResponseSchema>;

/* ------------------------------------------------------------------------- */
/* POST /api/trips/:ref/quote/accept                                         */
/* ------------------------------------------------------------------------- */

export const acceptQuoteBodySchema = z.object({
  quoteRef: z.string().min(1),
});
export type AcceptQuoteBody = z.infer<typeof acceptQuoteBodySchema>;

export const acceptQuoteResponseSchema = z.object({
  invoiceRef: z.string().min(1),
  /** Amount due now, in cents. */
  depositUsd: centsSchema,
  /** Full invoice amount, in cents (deposit or full total, depending on policy). */
  amountUsd: centsSchema,
});
export type AcceptQuoteResponse = z.infer<typeof acceptQuoteResponseSchema>;

/* ------------------------------------------------------------------------- */
/* POST /api/trips/:ref/payments                                             */
/* ------------------------------------------------------------------------- */

export const createPaymentBodySchema = z
  .object({
    method: z.enum(PAYMENT_METHODS),
    /** Required for `momo`: the number that will receive the prompt. */
    phone: z.string().min(6).optional(),
    /** Legacy non-sensitive metadata accepted for older clients; hosted checkout ignores it. */
    card: cardPaymentDetailsSchema.optional(),
  })
  .refine((body) => body.method !== 'momo' || body.phone !== undefined, {
    message: 'phone is required for momo payments',
    path: ['phone'],
  });
export type CreatePaymentBody = z.infer<typeof createPaymentBodySchema>;

export const createPaymentResponseSchema = z.object({
  paymentRef: z.string().min(1),
  status: z.enum(PAYMENT_STATUSES),
  amountCents: centsSchema,
  method: z.enum(PAYMENT_METHODS),
  provider: z.enum(['simulator', 'flutterwave', 'saspay', 'manual']),
  checkoutUrl: z.url().nullable(),
  simulated: z.boolean(),
});
export type CreatePaymentResponse = z.infer<typeof createPaymentResponseSchema>;

/* ------------------------------------------------------------------------- */
/* GET /api/trips/:ref/today                                                 */
/* ------------------------------------------------------------------------- */

export const todayProgrammeSchema = z.object({
  tripRef: z.string().min(1),
  /** `YYYY-MM-DD` in Africa/Kigali. */
  date: isoDateSchema,
  dayNumber: z.number().int().min(1).nullable(),
  steps: z.array(tripStepViewSchema),
  /** Alerts pushed by the Trip Monitor for today. */
  alerts: z.array(z.string()).default([]),
  contacts: contactsViewSchema,
});
export type TodayProgramme = z.infer<typeof todayProgrammeSchema>;

/* ------------------------------------------------------------------------- */
/* POST /api/trips/:ref/assistant                                            */
/* ------------------------------------------------------------------------- */

export const assistantQuestionBodySchema = z.object({
  question: z.string().min(1).max(1000),
});
export type AssistantQuestionBody = z.infer<typeof assistantQuestionBodySchema>;

export const assistantAnswerResponseSchema = z.object({
  answer: z.string().min(1),
  /** Language the answer was written in (the Travel Assistant replies in the tourist's). */
  language: z.string().min(2).max(10),
  /** Tools the assistant used, for transparency (never secrets). */
  usedTools: z.array(z.string()).default([]),
});
export type AssistantAnswerResponse = z.infer<typeof assistantAnswerResponseSchema>;

/* ------------------------------------------------------------------------- */
/* POST /api/webhooks/flutterwave                                            */
/* ------------------------------------------------------------------------- */

/**
 * Flutterwave webhook payload. Only the fields we consume are declared; the rest is
 * preserved in `raw` for the audit log. The signature header is verified before parsing, and
 * the transaction is re-verified server-side (section 6.6).
 *
 * // VERIFY(flutterwave): exact webhook body shape and signature header name per the current
 * Flutterwave docs. We keep the standard `verif-hash` header and the `data.tx_ref` /
 * `data.status` fields documented at the time of writing. See VERIFY.md V8.
 */
export const flutterwaveWebhookSchema = z.object({
  event: z.string().min(1),
  data: z.object({
    id: z.union([z.number(), z.string()]),
    tx_ref: z.string().min(1),
    flw_ref: z.string().optional(),
    amount: z.number(),
    currency: z.string().min(3).max(3),
    status: z.string().min(1),
  }),
  raw: z.unknown().optional(),
});
export type FlutterwaveWebhook = z.infer<typeof flutterwaveWebhookSchema>;

export const webhookAckSchema = z.object({ status: z.literal('ok') });
export type WebhookAck = z.infer<typeof webhookAckSchema>;

/* ------------------------------------------------------------------------- */
/* POST /api/trips/proposal-quotes                                           */
/* ------------------------------------------------------------------------- */

export const PROPOSAL_QUOTE_LINE_CATEGORIES = [
  'transport',
  'accommodation',
  'meals',
  'activities',
  'permits_or_fees',
  'guide',
] as const;
export const proposalQuoteLineCategorySchema = z.enum(PROPOSAL_QUOTE_LINE_CATEGORIES);
export type ProposalQuoteLineCategory = z.infer<typeof proposalQuoteLineCategorySchema>;

export const PROPOSAL_PRICING_SOURCES = ['catalog_verified', 'hybrid', 'ai_estimate'] as const;
export const proposalPricingSourceSchema = z.enum(PROPOSAL_PRICING_SOURCES);
export type ProposalPricingSource = z.infer<typeof proposalPricingSourceSchema>;

export const proposalQuoteLineSchema = z.object({
  category: proposalQuoteLineCategorySchema,
  label: z.string().min(1).max(120),
  detail: z.string().min(1).max(240),
  amountCents: centsSchema,
  source: z.enum(['catalog', 'ai_estimate']),
});
export type ProposalQuoteLine = z.infer<typeof proposalQuoteLineSchema>;

export const proposalTierQuoteSchema = z.object({
  tier: quoteTierSchema,
  label: z.string().min(1).max(60),
  tagline: z.string().min(1).max(180),
  pricingSource: proposalPricingSourceSchema,
  lines: z.array(proposalQuoteLineSchema).min(1).max(12),
  baseSubtotalCents: centsSchema,
  contingencyCents: centsSchema,
  contingencyPct: z.literal(10),
  freeTotalCents: centsSchema,
  premiumServiceFeeCents: centsSchema,
  premiumTaxOnServiceFeeCents: centsSchema,
  premiumTaxOnSuppliersCents: centsSchema,
  premiumTaxCents: centsSchema,
  premiumTotalCents: centsSchema,
  includedHighlights: z.array(z.string().min(1).max(120)).max(6).default([]),
});
export type ProposalTierQuote = z.infer<typeof proposalTierQuoteSchema>;

export const proposalHighlightSchema = z.object({
  id: z.string().min(1).max(80),
  category: z.enum(PROPOSAL_HIGHLIGHT_CATEGORIES),
  priority: z.enum(PROPOSAL_HIGHLIGHT_PRIORITIES),
  title: z.string().min(1).max(120),
  detail: z.string().min(1).max(400),
  sourceLabel: z.string().max(120).nullable(),
  sourceUrl: z.string().url().nullable(),
});

export const proposalQuotesRequestSchema = z.object({
  destination: z.string().trim().min(1).max(120),
  country: z.string().trim().max(80).nullable().optional(),
  countryCode: z.string().trim().max(2).nullable().optional(),
  originText: z.string().trim().max(120).nullable().optional(),
  originCountryCode: z.string().trim().max(2).nullable().optional(),
  departureDate: isoDateSchema,
  returnDate: isoDateSchema,
  durationDays: z.number().int().min(1).max(30),
  pax: z.number().int().min(1).max(30).default(2),
  vehicleType: z.enum(['4x4', 'minibus', 'any']).optional(),
  routeKind: z.enum(['driving', 'straight', 'none']).nullable().optional(),
  distanceKm: z.number().nonnegative().nullable().optional(),
  durationMin: z.number().nonnegative().nullable().optional(),
  weather: z
    .object({
      tempC: z.number(),
      label: z.string().max(60),
    })
    .nullable()
    .optional(),
  sites: z
    .array(
      z.object({
        name: z.string().min(1).max(120),
        category: z.string().min(1).max(60),
      }),
    )
    .max(8)
    .default([]),
  officialAdvice: z
    .object({
      title: z.string().max(200).nullable(),
      authority: z.string().max(120).nullable(),
      url: z.string().url().nullable(),
    })
    .nullable()
    .optional(),
  locale: z.enum(['fr', 'en']).default('fr'),
});
export type ProposalQuotesRequest = z.input<typeof proposalQuotesRequestSchema>;

export const proposalQuotesResponseSchema = z.object({
  currency: z.literal('USD'),
  generatedAt: isoDateTimeSchema,
  contingencyPct: z.literal(10),
  economicRules: z.object({
    premiumServiceFeeCents: centsSchema,
    premiumServiceFeeIsHypothesis: z.boolean(),
    taxOnServiceFeePct: percentSchema,
    taxOnSuppliersPct: percentSchema,
  }),
  quotes: z.array(proposalTierQuoteSchema).length(3),
  highlights: z.array(proposalHighlightSchema).min(1).max(10),
  disclaimer: z.string().min(1).max(400),
});
export type ProposalQuotesResponse = z.infer<typeof proposalQuotesResponseSchema>;
