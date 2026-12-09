/**
 * Trip service — the tourist domain logic (prompt.md §11, "Tourist API").
 *
 * Route handlers validate input and delegate here. This layer owns the writes: creating a trip
 * (plus its customer, its web `channel_messages` row and its trip token), appending a tourist
 * message, accepting a quote (which issues the deposit invoice) and building the day programme.
 *
 * Every table row this service **originates** is written twice, deliberately:
 *  1. first into the replica with `sync_state = "pending"`, so the agents read their own writes
 *     immediately (prompt.md §4) and a tourist request never fails on a remote hiccup;
 *  2. then, in `workpeg` mode only, through the `WorkpegWriter` adapter, so the Peg's Tables stay
 *     the source of truth and the operator actually sees the trip.
 * In `local-seed` mode step 2 does not happen (there is no Peg) and the replica is authoritative.
 * A row the Peg already holds is never re-pushed: an inbound write may only ADD, so rewriting one
 * would duplicate it — those (`syncState: 'synced'`) stay replica-only by design.
 */

import type { Logger } from '@safarios/agents';
import {
  addDays as addDaysShared,
  type Cents,
  type ChannelMessageRow,
  type CustomerRow,
  type InvoiceRow,
  newCustomerRef,
  newInvoiceRef,
  newMessageRef,
  newPaymentRef,
  newRawRef,
  newStepRef,
  newTripRef,
  type PaymentMethod,
  type PaymentRow,
  type QuoteRow,
  readRuntimeSettings,
  type TripRequestBody,
  type TripRow,
  type TripStepRow,
} from '@safarios/shared';
import { logLevelFromEnv, StructuredLogger } from '../../agents/adapters/logger';
import { createOutboundWriter, type WorkpegWriterAdapter } from '../../agents/adapters/writer';
import { OrchestratorClient } from '../../do/orchestrator';
import { type Config, type Env, readInboundKeys } from '../../env';
import { randomToken } from '../../lib/crypto';
import { ApiError } from '../../lib/errors';
import { parseRow } from '../../lib/rows';
import { addDaysToDate, kigaliDateOf, nowIso } from '../../lib/time';
import type { OrchestratorEvent } from '../../orchestrator/port';
import type { GoogleCalendarSyncService } from '../calendar/google-sync';
import type { EventPublisher } from '../events';
import type { NotificationService } from '../notifications';
import type { ReplicaClient } from '../replica-client';
import {
  buildTripView,
  selectQuote,
  type TripProjectionInput,
  toQuoteView,
  toStepViews,
} from './projection';

/** Default operator contact block while `settings` has no operator keys. */
const DEFAULT_OPERATOR = {
  name: 'Safari OS',
  phone: null,
  email: null,
} as const;

export interface TripRequestOutcome {
  readonly tripRef: string;
  readonly tripToken: string;
  readonly runId: string;
}

export class TripService {
  private readonly replica: ReplicaClient;
  private readonly events: EventPublisher;
  private readonly config: Config;
  private readonly env: Env;
  /**
   * The outbound writer (`WorkpegWriter` adapter), or `null` when this deployment has no Peg at
   * all — i.e. in `local-seed` mode. `null` is the honest "there is nowhere to push to", which is
   * why a row write is complete there with the replica alone.
   */
  private readonly replicaWriter: WorkpegWriterAdapter | null;
  private readonly logger: Logger;
  private readonly calendar: GoogleCalendarSyncService | null;
  private readonly notifications: NotificationService | null;

  constructor(deps: {
    replica: ReplicaClient;
    events: EventPublisher;
    config: Config;
    env: Env;
    /** Injected by the tests and by `buildServices`; built from the bindings when absent. */
    writer?: WorkpegWriterAdapter | null;
    calendar?: GoogleCalendarSyncService | null;
    notifications?: NotificationService | null;
    logger?: Logger;
  }) {
    this.replica = deps.replica;
    this.events = deps.events;
    this.config = deps.config;
    this.env = deps.env;
    this.logger =
      deps.logger ?? new StructuredLogger({ level: logLevelFromEnv(deps.env.AGENT_LOG_LEVEL) });
    this.calendar = deps.calendar ?? null;
    this.notifications = deps.notifications ?? null;
    this.replicaWriter =
      deps.writer === undefined
        ? deps.config.dataMode === 'workpeg'
          ? createOutboundWriter({
              env: deps.env,
              config: deps.config,
              replica: deps.replica,
              inboundKeys: readInboundKeys(deps.env),
              logger: this.logger,
            })
          : null
        : deps.writer;
  }

  /* ----------------------------------------------------------------------- */
  /* Access                                                                  */
  /* ----------------------------------------------------------------------- */

  /** Loads a trip and checks its token. `401` when missing/wrong, `404` when unknown. */
  async requireTrip(tripRef: string, token: string | null): Promise<TripRow> {
    const row = await this.replica.getRow('trips', tripRef);
    if (row === null) throw ApiError.notFound('Trip not found.');
    if (token === null || token === '') {
      throw ApiError.unauthorized('Missing trip token.');
    }
    const valid = await this.replica.verifyTripToken(tripRef, token);
    if (!valid) throw ApiError.forbidden('This trip token is not valid.');
    return parseRow('trips', row);
  }

  /* ----------------------------------------------------------------------- */
  /* POST /api/trips/request                                                 */
  /* ----------------------------------------------------------------------- */

  /**
   * Creates the customer, the trip (status `draft`), the `channel_messages` row the operator
   * Inbox shows, and the trip token — then starts the Planner run.
   */
  async requestTrip(body: TripRequestBody): Promise<TripRequestOutcome> {
    const now = nowIso();
    const tripRef = newTripRef();

    const customer = await this.upsertCustomer(body, now);
    const trip = await this.createTrip(body, customer, tripRef, now);
    const token = randomToken();
    await this.replica.storeTripToken(tripRef, token);

    // Section 11: every web request also lands in the Inbox, so all channels look the same.
    const message = await this.appendRow<ChannelMessageRow>('channel_messages', {
      ref: newMessageRef(),
      created_at: now,
      updated_at: now,
      source: 'tourist',
      channel: body.channel,
      sender: body.customer.email,
      body: body.text,
      received_at: now,
      trip_ref: tripRef,
      processed: true,
    });

    const run = await this.startRun(
      {
        eventId: newRawRef('evt'),
        trigger: 'trip.requested',
        tripRef,
        payload: { text: body.text, pax: body.pax ?? 2 },
      },
      tripRef,
    );

    await this.events.emit({
      type: 'notification',
      room: 'operator',
      data: {
        level: 'info',
        title: 'New trip request',
        body: `${body.customer.name}: ${body.text.slice(0, 140)}`,
        audience: 'operator',
      },
    });
    await this.events.emitForTrip({
      type: 'trip_updated',
      tripRef,
      data: { tripRef, status: 'draft', changedFields: ['title', 'request_text', 'pax'] },
    });
    await this.notifications?.notify({
      dedupeKey: `trip:request-submitted:${tripRef}`,
      eventType: 'trip_request_submitted',
      emailTo: body.customer.email,
      emailPreference: 'trip',
      data: { name: body.customer.name, tripTitle: trip.title, tripRef },
    });
    void message;
    void trip;
    return { tripRef, tripToken: token, runId: run.runId };
  }

  /**
   * Adds a completed tourist account to the Peg CRM even when they have not requested a trip yet.
   * The CRM stores contact details only; payment methods and companion/onboarding data stay in D1.
   * Reusing the account ref and checking email make this safe to retry and avoid a second customer
   * row when a trip request already created the same person.
   */
  async syncTouristCustomer(user: {
    accountRef: string;
    email: string;
    fullName: string;
    country: string;
    phone: string | null;
    createdAt: string;
    onboardingCompleted: boolean;
  }): Promise<void> {
    if (!user.onboardingCompleted) return;

    try {
      await this.replica.ensureSeed();
      const existing = await this.replica.rows('customers', {
        filter: { email: user.email },
        limit: 1,
      });
      if (existing[0] !== undefined) return;

      const now = nowIso();
      await this.appendRow<CustomerRow>('customers', {
        ref: user.accountRef,
        created_at: user.createdAt,
        updated_at: now,
        source: 'tourist',
        name: user.fullName,
        email: user.email,
        phone: user.phone,
        country: user.country,
        preferences: null,
        notes: null,
        first_source: 'web',
      });
    } catch (error) {
      // CRM mirroring must not prevent a tourist from signing in or finishing onboarding.
      this.logger.log('warn', 'syncing tourist account to CRM failed', {
        accountRef: user.accountRef,
        message: error instanceof Error ? error.message : 'unknown error',
      });
    }
  }

  private async upsertCustomer(body: TripRequestBody, now: string): Promise<CustomerRow> {
    const existing = await this.replica.rows('customers', {
      filter: { email: body.customer.email },
      limit: 1,
    });
    const found = existing[0];
    if (found !== undefined) {
      return parseRow('customers', found);
    }
    const customer = await this.appendRow<CustomerRow>('customers', {
      ref: newCustomerRef(),
      created_at: now,
      updated_at: now,
      source: 'tourist',
      name: body.customer.name,
      email: body.customer.email,
      phone: body.customer.phone ?? null,
      country: body.customer.country ?? null,
      preferences: null,
      notes: null,
      first_source: body.channel,
    });
    return customer;
  }

  private async createTrip(
    body: TripRequestBody,
    customer: CustomerRow,
    tripRef: string,
    now: string,
  ): Promise<TripRow> {
    const startDate = body.startDate ?? kigaliDateOf();
    const title = deriveTitle(body.text);
    const trip = await this.appendRow<TripRow>('trips', {
      ref: tripRef,
      created_at: now,
      updated_at: now,
      source: 'tourist',
      customer_ref: customer.ref,
      title,
      status: 'draft',
      start_date: startDate,
      end_date: null,
      pax: body.pax ?? 2,
      budget_usd: body.budgetUsd ?? null,
      channel: body.channel,
      request_text: body.text,
      itinerary_json: null,
      current_quote_ref: null,
      flight_number: null,
      arrival_at: null,
    });
    return trip;
  }

  /* ----------------------------------------------------------------------- */
  /* GET /api/trips/:ref                                                     */
  /* ----------------------------------------------------------------------- */

  async getTripView(tripRef: string, token: string | null) {
    const trip = await this.requireTrip(tripRef, token);
    return buildTripView(await this.projectionInput(trip));
  }

  /**
   * Lists only trip files attached to the authenticated account's customer record. Older
   * requests may predate account/CRM linking, so match the verified account email as well.
   */
  async listRequestsForAccount(accountRef: string, email: string) {
    const normalisedEmail = email.trim().toLowerCase();
    const accountCustomer = await this.replica.getRow('customers', accountRef);
    const emailCustomers = await this.replica.rows('customers', { filter: { email } });
    const customerRefs = new Set<string>();

    for (const customer of [...emailCustomers, ...(accountCustomer === null ? [] : [accountCustomer])]) {
      if (
        typeof customer['ref'] === 'string' &&
        typeof customer['email'] === 'string' &&
        customer['email'].trim().toLowerCase() === normalisedEmail
      ) {
        customerRefs.add(customer['ref']);
      }
    }

    if (customerRefs.size === 0) return [];

    const tripRows = await Promise.all(
      [...customerRefs].map((customerRef) =>
        this.replica.rows('trips', {
          filter: { customer_ref: customerRef },
          orderBy: 'updated_at',
        }),
      ),
    );
    const uniqueTrips = new Map<string, Record<string, unknown>>();
    for (const row of tripRows.flat()) {
      if (typeof row['ref'] === 'string') uniqueTrips.set(row['ref'], row);
    }

    const newestFirst = [...uniqueTrips.values()]
      .sort((left, right) => String(right['updated_at']).localeCompare(String(left['updated_at'])))
      .slice(0, 100);
    return Promise.all(
      newestFirst.map(async (row) => buildTripView(await this.projectionInput(parseRow('trips', row)))),
    );
  }

  /** Gathers every row a projection needs, with one query per table. */
  async projectionInput(trip: TripRow): Promise<TripProjectionInput> {
    const [
      steps,
      quotes,
      bookings,
      incidents,
      trajets,
      activities,
      accommodations,
      drivers,
      guides,
      parks,
      locations,
      operator,
    ] = await Promise.all([
      this.replica.rows('trip_steps', { filter: { trip_ref: trip.ref } }),
      this.replica.rows('quotes', { filter: { trip_ref: trip.ref } }),
      this.replica.rows('bookings', { filter: { trip_ref: trip.ref } }),
      this.replica.rows('incidents', { filter: { trip_ref: trip.ref } }),
      this.replica.rows('trajets'),
      this.replica.rows('activities'),
      this.replica.rows('accommodations'),
      this.replica.rows('drivers'),
      this.replica.rows('guides'),
      this.replica.rows('parks'),
      this.replica.rows('locations'),
      this.replica.rows('settings'),
    ]);

    const settings = readRuntimeSettings(
      operator
        .filter(
          (row): row is { key: string; value: string } =>
            typeof row['key'] === 'string' && typeof row['value'] === 'string',
        )
        .map((row) => ({ key: row['key'], value: row['value'] })),
    );
    void settings;

    return {
      trip,
      steps: steps.map((row) => parseRow('trip_steps', row)),
      quotes: quotes.map((row) => parseRow('quotes', row)),
      bookings: bookings.map((row) => parseRow('bookings', row)),
      incidents: incidents.map((row) => parseRow('incidents', row)),
      trajets: trajets.map((row) => parseRow('trajets', row)),
      activities: activities.map((row) => parseRow('activities', row)),
      accommodations: accommodations.map((row) => parseRow('accommodations', row)),
      drivers: drivers.map((row) => parseRow('drivers', row)),
      guides: guides.map((row) => parseRow('guides', row)),
      parks: parks.map((row) => parseRow('parks', row)),
      // Only what a refusal needs to name a place; the whole row is not part of the projection.
      locations: locations.map((row) => ({
        ref: String(row['ref'] ?? ''),
        name: String(row['name'] ?? ''),
        kind: String(row['kind'] ?? ''),
        lat: typeof row['lat'] === 'number' ? row['lat'] : null,
        lng: typeof row['lng'] === 'number' ? row['lng'] : null,
      })),
      operator: operatorFromSettings(operator),
    };
  }

  /** Private-chat snapshot for Telegram's read-only status, itinerary, quote, and map commands. */
  async telegramSnapshot(tripRef: string): Promise<{
    view: ReturnType<typeof buildTripView>;
    invoices: readonly { status: string; amountCents: Cents; dueDate: string }[];
    payments: readonly { status: string; amountCents: Cents; method: string }[];
    mapPoints: readonly { name: string; lat: number | null; lng: number | null }[];
  } | null> {
    const row = await this.replica.getRow('trips', tripRef);
    if (row === null) return null;
    const trip = parseRow('trips', row);
    const input = await this.projectionInput(trip);
    const [invoiceRows, paymentRows] = await Promise.all([
      this.replica.rows('invoices', { filter: { trip_ref: tripRef } }),
      this.replica.rows('payments', { filter: { trip_ref: tripRef } }),
    ]);
    return {
      view: buildTripView(input),
      invoices: invoiceRows.map((item) => {
        const invoice = parseRow('invoices', item) as InvoiceRow;
        return {
          status: invoice.status,
          amountCents: invoice.amount_usd,
          dueDate: invoice.due_date,
        };
      }),
      payments: paymentRows.map((item) => {
        const payment = parseRow('payments', item) as PaymentRow;
        return {
          status: payment.status,
          amountCents: payment.amount_usd,
          method: payment.method,
        };
      }),
      mapPoints: telegramMapPoints(input),
    };
  }

  /* ----------------------------------------------------------------------- */
  /* POST /api/trips/:ref/messages                                           */
  /* ----------------------------------------------------------------------- */

  /** Appends the tourist's adjustment and starts a Planner revision run. */
  async addMessage(
    tripRef: string,
    token: string | null,
    text: string,
  ): Promise<{ runId: string }> {
    const trip = await this.requireTrip(tripRef, token);
    const now = nowIso();
    await this.appendRow<ChannelMessageRow>('channel_messages', {
      ref: newMessageRef(),
      created_at: now,
      updated_at: now,
      source: 'tourist',
      channel: 'web',
      sender: trip.customer_ref,
      body: text,
      received_at: now,
      trip_ref: trip.ref,
      processed: true,
    });

    const run = await this.startRun(
      {
        eventId: newRawRef('evt'),
        trigger: 'trip.message',
        tripRef: trip.ref,
        payload: { text },
      },
      trip.ref,
    );
    await this.events.emitForTrip({
      type: 'trip_updated',
      tripRef: trip.ref,
      data: { tripRef: trip.ref, status: trip.status, changedFields: ['request_text'] },
    });
    return { runId: run.runId };
  }

  /* ----------------------------------------------------------------------- */
  /* Telegram: one open draft per chat, then revisions on the same trip      */
  /* ----------------------------------------------------------------------- */

  /**
   * First ordinary sentence from a Telegram chat. Same rows as a web request: customer, draft
   * trip, inbox row. The run starts afterwards, once the chat row points at the trip.
   */
  async beginTelegramTrip(input: {
    name: string;
    sender: string;
    text: string;
    email?: string | null;
    phone?: string | null;
    country?: string | null;
    preferences?: string | null;
    notes?: string | null;
  }): Promise<{ tripRef: string; customerRef: string }> {
    const now = nowIso();
    const tripRef = newTripRef();
    const customer = await this.appendRow<CustomerRow>('customers', {
      ref: newCustomerRef(),
      created_at: now,
      updated_at: now,
      source: 'tourist',
      name: input.name,
      email: input.email ?? null,
      phone: input.phone ?? null,
      country: input.country ?? null,
      preferences: input.preferences ?? null,
      notes: input.notes ?? null,
      first_source: 'telegram',
    });
    await this.appendRow<TripRow>('trips', {
      ref: tripRef,
      created_at: now,
      updated_at: now,
      source: 'tourist',
      customer_ref: customer.ref,
      title: deriveTitle(input.text),
      status: 'draft',
      start_date: null,
      end_date: null,
      pax: 2,
      budget_usd: null,
      channel: 'telegram',
      request_text: input.text,
      itinerary_json: null,
      current_quote_ref: null,
      flight_number: null,
      arrival_at: null,
    });
    await this.appendRow<ChannelMessageRow>('channel_messages', {
      ref: newMessageRef(),
      created_at: now,
      updated_at: now,
      source: 'tourist',
      channel: 'telegram',
      sender: input.sender,
      body: input.text,
      received_at: now,
      trip_ref: tripRef,
      processed: true,
    });
    await this.events.emit({
      type: 'notification',
      room: 'operator',
      data: {
        level: 'info',
        title: 'New telegram message',
        body: `${input.name}: ${input.text.slice(0, 140)}`,
        audience: 'operator',
      },
    });
    return { tripRef, customerRef: customer.ref };
  }

  /** A later sentence on the same chat. The runner folds every inbox row of the trip. */
  async appendTelegramMessage(input: {
    tripRef: string;
    sender: string;
    text: string;
  }): Promise<void> {
    const row = await this.replica.getRow('trips', input.tripRef);
    if (row === null) throw ApiError.notFound('Trip not found.');
    const trip = parseRow('trips', row);
    const now = nowIso();
    await this.appendRow<ChannelMessageRow>('channel_messages', {
      ref: newMessageRef(),
      created_at: now,
      updated_at: now,
      source: 'tourist',
      channel: 'telegram',
      sender: input.sender,
      body: input.text,
      received_at: now,
      trip_ref: trip.ref,
      processed: true,
    });
    await this.events.emitForTrip({
      type: 'trip_updated',
      tripRef: trip.ref,
      data: { tripRef: trip.ref, status: trip.status, changedFields: ['request_text'] },
    });
  }

  /**
   * Starts the planner run for a Telegram update. Called only after the chat row points at the
   * trip, so the reply at the end of the run can find the chat.
   */
  async startTelegramRun(input: {
    tripRef: string;
    text: string;
    updateId: number;
    trigger: 'trip.requested' | 'trip.message';
  }): Promise<{ runId: string }> {
    const run = await this.startRun(
      {
        eventId: `telegram:${String(input.updateId)}`,
        trigger: input.trigger,
        tripRef: input.tripRef,
        payload:
          input.trigger === 'trip.requested' ? { text: input.text, pax: 2 } : { text: input.text },
      },
      input.tripRef,
    );
    return { runId: run.runId };
  }

  /* ----------------------------------------------------------------------- */
  /* POST /api/trips/:ref/quote/accept                                       */
  /* ----------------------------------------------------------------------- */

  /**
   * Accepts a quote: supersedes the other versions, issues the deposit invoice and moves the
   * trip to `accepted`. The amount is read from the quote row — never recomputed here — so the
   * tourist pays exactly what they were shown.
   */
  async acceptQuote(
    tripRef: string,
    token: string | null,
    quoteRef: string,
  ): Promise<{ invoiceRef: string; depositUsd: Cents; amountUsd: Cents }> {
    const trip = await this.requireTrip(tripRef, token);
    const quoteRow = await this.replica.getRow('quotes', quoteRef);
    if (quoteRow === null) throw ApiError.notFound('Quote not found.');
    const quote = parseRow('quotes', quoteRow);
    if (quote.trip_ref !== trip.ref) {
      throw ApiError.forbidden('This quote belongs to another trip.');
    }
    if (quote.status === 'superseded') {
      throw ApiError.conflict('This quote has been superseded by a newer version.', {
        quoteRef,
      });
    }

    const now = nowIso();
    const invoiceRef = newInvoiceRef();
    const invoice: InvoiceRow = await this.appendRow<InvoiceRow>('invoices', {
      ref: invoiceRef,
      created_at: now,
      updated_at: now,
      source: 'tourist',
      trip_ref: trip.ref,
      quote_ref: quote.ref,
      number: invoiceNumber(trip.ref),
      amount_usd: quote.deposit_usd,
      due_date: addDaysToDate(kigaliDateOf(), 7),
      status: 'issued',
    });

    // Accept this version, supersede the others (a quote is a versioned document).
    const otherQuotes = await this.replica.rows('quotes', { filter: { trip_ref: trip.ref } });
    for (const row of otherQuotes) {
      const parsed = parseRow('quotes', row);
      if (parsed.ref === quote.ref) continue;
      if (parsed.status === 'accepted' || parsed.status === 'superseded') continue;
      await this.appendRow<QuoteRow>(
        'quotes',
        { ...parsed, status: 'superseded', updated_at: now },
        { syncState: 'synced' },
      );
    }
    await this.appendRow<QuoteRow>(
      'quotes',
      { ...quote, status: 'accepted', updated_at: now },
      { syncState: 'synced' },
    );
    await this.appendRow<TripRow>(
      'trips',
      {
        ...trip,
        status: 'accepted',
        current_quote_ref: quote.ref,
        start_date: trip.start_date ?? kigaliDateOf(),
        updated_at: now,
      },
      { syncState: 'synced' },
    );

    await this.events.emitForTrip({
      type: 'trip_updated',
      tripRef: trip.ref,
      data: { tripRef: trip.ref, status: 'accepted', changedFields: ['status'] },
    });
    await this.events.emit({
      type: 'notification',
      room: 'operator',
      data: {
        level: 'info',
        title: 'Quote accepted',
        body: `${trip.title}: deposit invoice ${invoice.number} issued.`,
        audience: 'operator',
      },
    });

    await this.notifyQuoteAcceptance(trip, quote, invoice);

    return {
      invoiceRef: invoice.ref,
      depositUsd: quote.deposit_usd as Cents,
      amountUsd: invoice.amount_usd as Cents,
    };
  }

  private async notifyQuoteAcceptance(
    trip: TripRow,
    quote: QuoteRow,
    invoice: InvoiceRow,
  ): Promise<void> {
    if (this.notifications === null) return;
    try {
      const customer = await this.replica.getRow('customers', trip.customer_ref);
      const email = typeof customer?.['email'] === 'string' ? customer['email'] : '';
      if (email === '') return;
      await this.notifications.notify({
        dedupeKey: `trip:request-accepted:${trip.ref}:${quote.ref}`,
        eventType: 'trip_request_accepted',
        emailTo: email,
        emailPreference: 'quote',
        data: { tripTitle: trip.title, tripRef: trip.ref, invoiceNumber: invoice.number },
      });
    } catch {
      this.logger.log('warn', 'could not queue tourist quote acceptance notice', {
        tripRef: trip.ref,
      });
    }
  }

  /* ----------------------------------------------------------------------- */
  /* GET /api/trips/:ref/today                                               */
  /* ----------------------------------------------------------------------- */

  /** Today's programme in Africa/Kigali, with the day number and the open alerts. */
  async todayProgramme(tripRef: string, token: string | null) {
    const trip = await this.requireTrip(tripRef, token);
    const input = await this.projectionInput(trip);
    const today = kigaliDateOf();
    const itinerary = input.trip.itinerary_json === null ? null : input.steps;

    const dayNumber = dayNumberFor(trip, today);
    const steps = toStepViews(
      dayNumber === null ? [] : input.steps.filter((step) => step.day === dayNumber),
      input,
    );
    const alerts = input.incidents
      .filter((incident) => incident.status !== 'resolved')
      .map((incident) => incident.resolution_summary ?? 'An incident is being handled.');
    void itinerary;

    return {
      tripRef: trip.ref,
      date: today,
      dayNumber,
      steps,
      alerts,
      contacts: buildTripView(input).contacts,
    };
  }

  /* ----------------------------------------------------------------------- */
  /* Payments support                                                        */
  /* ----------------------------------------------------------------------- */

  /** The invoice a payment is for: the unpaid, issued invoice of the trip. */
  async openInvoice(tripRef: string, invoiceRef?: string): Promise<InvoiceRow> {
    if (invoiceRef !== undefined) {
      const row = await this.replica.getRow('invoices', invoiceRef);
      if (row === null) throw ApiError.notFound('Invoice not found.');
      return parseRow('invoices', row);
    }
    const rows = await this.replica.rows('invoices', { filter: { trip_ref: tripRef } });
    const open = rows
      .map((row) => parseRow('invoices', row))
      .filter((invoice) => invoice.status === 'issued' || invoice.status === 'partially_paid')
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
    const invoice = open[0];
    if (invoice === undefined) {
      throw ApiError.conflict('This trip has no invoice waiting for payment.', { tripRef });
    }
    return invoice;
  }

  /** Creates the pending `payments` row a provider charge will confirm. */
  async createPendingPayment(input: {
    tripRef: string;
    invoiceRef: string;
    amountCents: Cents;
    method: PaymentMethod;
    provider: 'simulator' | 'flutterwave' | 'saspay';
    providerTxRef: string | null;
    paymentRef?: string;
  }): Promise<{ ref: string }> {
    const now = nowIso();
    const ref = input.paymentRef ?? newPaymentRef();
    await this.appendRow('payments', {
      ref,
      created_at: now,
      updated_at: now,
      source: 'tourist',
      trip_ref: input.tripRef,
      invoice_ref: input.invoiceRef,
      amount_usd: input.amountCents,
      method: input.method,
      provider: input.provider,
      provider_tx_ref: input.providerTxRef,
      status: 'pending',
    });
    return { ref };
  }

  /* ----------------------------------------------------------------------- */
  /* Shared internals                                                        */
  /* ----------------------------------------------------------------------- */

  /**
   * Writes a row into the replica, then — in `workpeg` mode — pushes it to Workpeg through the
   * existing `WorkpegWriter` adapter (inbound key, `Idempotency-Key` = the row `ref`).
   *
   * The replica **leads**: a tourist request must not fail because a remote write is slow, rate
   * limited or rejected, and the agents must be able to read their own write immediately. So the
   * order is replica first, Peg second, and a Peg failure is logged and left `pending` for the sync
   * path to retry — never silently dropped and never thrown into the tourist's face.
   *
   * In `local-seed` mode there is no Peg and the replica *is* the store of record; the writer's
   * `pushRow` reports `local` and does nothing, which is why this path is correct in both modes.
   *
   * The push goes through `pushRow` rather than the adapter's `appendRecord` **on purpose**:
   * `appendRecord` checks the replica for the row `ref` first and returns `deduplicated: true` for
   * a row that is already there — which this one always is, because the replica write just
   * happened. It would therefore send nothing at all. `pushRow` is the same inbound write with the
   * same stable `Idempotency-Key`, minus the "do I already have it locally" question, which the
   * caller has already answered.
   *
   * A live deployment needs the owner-created Workpeg tables, an approved `agent_writes` grant,
   * and the registered permission callback. Workpeg delivers grant keys server-to-server; the
   * Worker confirms and encrypts them in KV. No demo rows or manually minted keys are used.
   */
  async appendRow<T>(
    table: Parameters<ReplicaClient['append']>[0],
    row: Record<string, unknown>,
    options: { syncState?: 'pending' | 'synced' } = {},
  ): Promise<T> {
    const stored = await this.replica.append(table, row, options);
    // Only rows this backend **originated** are pushed. A `synced` write is the replica confirming
    // a row the Peg already holds (see `acceptQuote`, which rewrites quote versions the Peg sent
    // us); the inbound path may only ADD rows, so pushing one would create a duplicate in the Peg.
    // Changing an existing Peg row is an `agent_orders` update, not an inbound write (R4).
    if ((options.syncState ?? 'pending') === 'pending') {
      await this.pushToWorkpeg(table, stored);
    }
    return stored as T;
  }

  /**
   * Pushes one already-stored row to Workpeg, if this deployment has a Peg.
   *
   * A failure is logged with its reason (`no_key`, `rate_limited`, `rejected`…) and the row stays
   * `pending` in the replica: that is the state the Peg's next snapshot/delta confirms, so nothing
   * is lost and no tourist request fails on a remote hiccup.
   */
  private async pushToWorkpeg(
    table: Parameters<ReplicaClient['append']>[0],
    row: Record<string, unknown>,
  ): Promise<void> {
    if (this.replicaWriter === null) return;
    try {
      const result = await this.replicaWriter.pushRow(table, row);
      if (result.status === 'failed') {
        this.logger.log('warn', 'a row was stored locally but not pushed to Workpeg', {
          table,
          ref: result.ref,
          reason: result.reason,
        });
      }
    } catch (error) {
      // The writer never throws on a business outcome; a throw here is a bug in the adapter and
      // must still not fail the request that already has its row.
      this.logger.log('error', 'pushing a row to Workpeg threw', {
        table,
        message: error instanceof Error ? error.message : 'unknown error',
      });
    }
  }

  /** Starts the orchestrator run for a trigger; a failure must not fail the tourist request. */
  async startRun(
    event: OrchestratorEvent,
    tripRef: string | null,
  ): Promise<{ runId: string; deduplicated: boolean }> {
    const client = new OrchestratorClient(this.env.ORCHESTRATOR);
    try {
      return await client.startRun({ ...event, tripRef });
    } catch {
      return { runId: newRawRef('run'), deduplicated: false };
    }
  }

  /** Quote view of a trip, for the assistant and the payment page. */
  async currentQuote(trip: TripRow): Promise<ReturnType<typeof toQuoteView> | null> {
    const rows = await this.replica.rows('quotes', { filter: { trip_ref: trip.ref } });
    const quotes = rows.map((row) => parseRow('quotes', row));
    const quote = selectQuote(trip, quotes);
    return quote === null ? null : toQuoteView(quote);
  }

  /** Creates a `trip_steps` row (used by the stub pipeline and the demo scenarios). */
  async createStep(step: Omit<TripStepRow, 'ref' | 'created_at' | 'updated_at' | 'source'>) {
    const now = nowIso();
    const row = await this.appendRow<TripStepRow>('trip_steps', {
      ref: newStepRef(),
      created_at: now,
      updated_at: now,
      source: 'system',
      ...step,
    });
    void this.syncCalendarForTrip(step.trip_ref);
    return row;
  }

  private async syncCalendarForTrip(tripRef: string): Promise<void> {
    if (this.calendar === null) return;
    const tripRow = await this.replica.getRow('trips', tripRef);
    if (tripRow === null) return;
    const trip = parseRow('trips', tripRow);
    const customer = await this.replica.getRow('customers', trip.customer_ref);
    const email =
      customer !== null && typeof customer['email'] === 'string' ? customer['email'] : null;
    try {
      await this.calendar.syncTripProgramme(tripRef, email);
    } catch {
      /* Calendar sync must not fail trip writes */
    }
  }

  /** Reads the settings rows as a plain map (pricing rates, sync token, operator contact). */
  async settings(): Promise<Record<string, string>> {
    const rows = await this.replica.rows('settings');
    const map: Record<string, string> = {};
    for (const row of rows) {
      if (typeof row['key'] === 'string' && typeof row['value'] === 'string') {
        map[row['key']] = row['value'];
      }
    }
    return map;
  }

  /** Exposes the data mode so a route can branch on it without reading the env. */
  get dataMode(): Config['dataMode'] {
    return this.config.dataMode;
  }

  /** Exposes a decoded config value (used by the payment service). */
  get runtime(): Config {
    return this.config;
  }
}

/* ------------------------------------------------------------------------- */
/* Pure helpers                                                              */
/* ------------------------------------------------------------------------- */

function telegramMapPoints(
  input: TripProjectionInput,
): { name: string; lat: number | null; lng: number | null }[] {
  const refsOrNames: string[] = [];
  const add = (value: string | null | undefined) => {
    const place = value?.trim() ?? '';
    if (place !== '' && !refsOrNames.includes(place)) refsOrNames.push(place);
  };
  for (const step of input.steps) {
    if (step.kind === 'transfer') {
      const route = input.trajets.find((item) => item.ref === step.trajet_ref);
      if (route !== undefined) {
        add(route.depart);
        add(route.arrivee);
      }
    } else if (step.kind === 'activity') {
      const activity = input.activities.find((item) => item.ref === step.activity_ref);
      const park = input.parks?.find((item) => item.ref === activity?.park_ref);
      add(activity?.location_ref ?? park?.location_ref);
    } else {
      add(input.accommodations.find((item) => item.ref === step.accommodation_ref)?.location_ref);
    }
  }
  const locations = input.locations;
  return refsOrNames.slice(0, 10).map((value) => {
    const location =
      locations.find((item) => item.ref === value) ??
      locations.find((item) => item.name.trim().toLowerCase() === value.trim().toLowerCase());
    return {
      name: location?.name ?? value,
      lat: location?.lat ?? null,
      lng: location?.lng ?? null,
    };
  });
}

/** A short, human title from the tourist's own words (never invented content). */
function deriveTitle(text: string): string {
  const firstLine = text.split('\n')[0]?.trim() ?? '';
  const normalised = firstLine === '' ? 'Trip request' : firstLine;
  return normalised.length > 80 ? `${normalised.slice(0, 77)}...` : normalised;
}

/** `INV-<year>-<4 random digits>`; unique enough for the demo and readable by the operator. */
function invoiceNumber(tripRef: string): string {
  const year = kigaliDateOf().slice(0, 4);
  const suffix = tripRef.slice(-4);
  return `INV-${year}-${suffix}`;
}

/** 1-based day number of `today` inside the trip, or `null` when outside it. */
function dayNumberFor(trip: TripRow, today: string): number | null {
  if (trip.start_date === null) return null;
  const start = Date.parse(`${trip.start_date}T00:00:00.000Z`);
  const current = Date.parse(`${today}T00:00:00.000Z`);
  if (!Number.isFinite(start) || !Number.isFinite(current)) return null;
  const day = Math.round((current - start) / 86_400_000) + 1;
  if (day < 1) return null;
  if (trip.end_date !== null) {
    const end = Date.parse(`${trip.end_date}T00:00:00.000Z`);
    if (Number.isFinite(end) && current > end) return null;
  }
  return day;
}

/** Operator contact block from `settings`, with a safe default. */
function operatorFromSettings(rows: readonly Record<string, unknown>[]): {
  name: string;
  phone: string | null;
  email: string | null;
} {
  const map = new Map<string, string>();
  for (const row of rows) {
    if (typeof row['key'] === 'string' && typeof row['value'] === 'string') {
      map.set(row['key'], row['value']);
    }
  }
  const read = (key: string): string | null => {
    const value = map.get(key)?.trim();
    return value === undefined || value === '' ? null : value;
  };
  return {
    name: read('operator_name') ?? DEFAULT_OPERATOR.name,
    phone: read('operator_phone') ?? DEFAULT_OPERATOR.phone,
    email: read('operator_email') ?? DEFAULT_OPERATOR.email,
  };
}

/** Re-exported for the tests: the shared date helper trip durations rely on. */
export { addDaysShared };
