/**
 * Tourist flow: request → view → message → quote → accept → pay → today → assistant.
 *
 * This is the demo path of prompt.md §16, exercised through the public API only. The catalogue is
 * pushed through `/sync/snapshot` (the Peg's own path), and the quote is written like the Finance
 * agent will write it, so the assertions are about the backend's behaviour rather than about
 * fixtures.
 */

import { newRawRef, usdToCents } from '@safarios/shared';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCatalogue,
  type Catalogue,
  catalogueCounts,
  catalogueTables,
  pushCatalogue,
} from './fixtures';
import {
  api,
  apiJson,
  minimalTripRequest,
  replicaRows,
  resetReplica,
  syncHeaders,
  tableCount,
  testEnv,
} from './helpers';
import { ensureAuthDbSchema } from './support/auth-db';

let catalogue: Catalogue;

beforeAll(async () => {
  await ensureAuthDbSchema(testEnv.AUTH_DB);
});

beforeEach(async () => {
  await resetReplica();
  await testEnv.AUTH_DB.batch([
    testEnv.AUTH_DB.prepare('DELETE FROM quote_verifications'),
    testEnv.AUTH_DB.prepare('DELETE FROM trip_operational_state'),
    testEnv.AUTH_DB.prepare('DELETE FROM trip_planned_routes'),
    testEnv.AUTH_DB.prepare('DELETE FROM quote_breakdowns'),
  ]);
  catalogue = buildCatalogue();
  await pushCatalogue(catalogue);
});

/** Creates a trip and returns its ref + token. */
async function requestTrip(
  body: Record<string, unknown> = minimalTripRequest,
): Promise<{ tripRef: string; tripToken: string; runId: string }> {
  const response = await apiJson<{ tripRef: string; tripToken: string; runId: string }>(
    '/api/trips/request',
    { method: 'POST', json: body },
  );
  expect(response.status).toBe(201);
  return response.body;
}

/** Writes a quote row the way the Finance agent will: money in integer cents. */
async function writeQuote(
  tripRef: string,
  options: { totalCents?: number; verified?: boolean } = {},
): Promise<string> {
  const totalCents = options.totalCents ?? usdToCents(4000);
  const depositCents = totalCents;
  const quoteRef = newRawRef('quo');
  const lines = [
    {
      kind: 'transfer',
      label: 'Kigali → Musanze',
      partnerCostCents: 12000,
      detail: '150 min, 4x4, 1 vehicle',
      touristNotes: [],
      day: 1,
      resourceRef: null,
    },
  ];
  const response = await apiJson<{ ok: boolean }>('/sync/delta', {
    method: 'POST',
    headers: syncHeaders(),
    json: {
      table: 'quotes',
      op: 'upsert',
      row: {
        ref: quoteRef,
        created_at: '2026-11-17T09:00:00.000Z',
        updated_at: '2026-11-17T09:00:00.000Z',
        source: 'agent',
        trip_ref: tripRef,
        version: 1,
        lines_json: JSON.stringify(lines),
        subtotal_usd: totalCents - 100000,
        margin_usd: 60000,
        tax_usd: 40000,
        total_usd: totalCents,
        deposit_usd: depositCents,
        tourist_notes_json: JSON.stringify(['Long drive: water, breaks, motion sickness.']),
        explanation: 'Two people, six days, gorillas and Lake Kivu.',
        status: 'sent',
      },
    },
  });
  expect(response.status).toBe(200);
  if (options.verified !== false) {
    const now = new Date().toISOString();
    await testEnv.AUTH_DB.prepare(
      `INSERT INTO quote_verifications (
        quote_ref, trip_ref, verification_status, evidence_json,
        verified_by, verified_at, created_at
      ) VALUES (?, ?, 'verified', ?, 'test_operator', ?, ?)`,
    )
      .bind(
        quoteRef,
        tripRef,
        JSON.stringify([
          {
            lineIndex: 0,
            priceEvidenceUrl: 'https://supplier.example/price',
            availabilityEvidenceUrl: 'https://supplier.example/availability',
          },
        ]),
        now,
        now,
      )
      .run();
  }
  return quoteRef;
}

describe('POST /api/trips/request', () => {
  it('creates the trip, the customer and the web inbox row, and returns a token', async () => {
    // The demo seed already holds its own customers and Inbox rows, so the baseline is read from
    // the replica first: the assertion is about what this request added, not about a total.
    const messagesBefore = await tableCount('channel_messages');
    const customersBefore = await tableCount('customers');
    const bookingsBefore = await tableCount('bookings');
    const invoicesBefore = await tableCount('invoices');
    const paymentsBefore = await tableCount('payments');

    const created = await requestTrip();
    expect(created.tripRef).toMatch(/^trp_/);
    expect(created.tripToken.length).toBeGreaterThanOrEqual(32);
    expect(created.runId).toMatch(/^run_/);

    const view = await apiJson<{
      tripRef: string;
      status: string;
      pax: number;
      title: string;
      contacts: { operatorName: string };
      quote: unknown;
      bookings: unknown[];
      plannedRoute: unknown;
    }>(`/api/trips/${created.tripRef}`, { headers: { 'x-trip-token': created.tripToken } });

    expect(view.body.status).toBe('draft');
    expect(view.body.pax).toBe(2);
    expect(view.body.title).toContain('6 days in Rwanda');
    expect(view.body.contacts.operatorName).toBe('Safari OS');
    expect(view.body.quote).toBeNull();
    expect(view.body.bookings).toEqual([]);
    expect(view.body).toMatchObject({ plannedRoute: null });
    expect(await tableCount('bookings')).toBe(bookingsBefore);
    expect(await tableCount('invoices')).toBe(invoicesBefore);
    expect(await tableCount('payments')).toBe(paymentsBefore);

    // Section 11: the request is also a `channel_messages` row with `channel: "web"`.
    const messages = await replicaRows('channel_messages');
    const forThisTrip = messages.filter((message) => message['trip_ref'] === created.tripRef);
    expect(forThisTrip).toHaveLength(1);
    expect(forThisTrip[0]?.['channel']).toBe('web');
    expect(forThisTrip[0]?.['body']).toBe(minimalTripRequest.text);
    expect(messages).toHaveLength(messagesBefore + 1);
    expect(await tableCount('customers')).toBe(customersBefore + 1);
  });

  it('stores the planning route and returns it on the trip view', async () => {
    const plannedRoute = {
      type: 'map' as const,
      origin: { lat: -1.95, lon: 30.06, label: 'Kigali' },
      destination: { lat: -1.5, lon: 29.63, label: 'Nyungwe' },
      distanceKm: 220,
      durationMin: 300,
      route: 'driving' as const,
      geometry: [
        [30.06, -1.95],
        [29.63, -1.5],
      ] as [number, number][],
    };
    const created = await requestTrip({ ...minimalTripRequest, plannedRoute });
    const view = await apiJson<{ plannedRoute: typeof plannedRoute | null }>(
      `/api/trips/${created.tripRef}`,
      { headers: { 'x-trip-token': created.tripToken } },
    );
    expect(view.body.plannedRoute).toEqual(plannedRoute);
  });

  it('derives the title from the tourist own words (never invents content)', async () => {
    const created = await requestTrip({
      ...minimalTripRequest,
      text: 'Cheaper hotel in Rubavu please',
    });
    const view = await apiJson<{ title: string }>(`/api/trips/${created.tripRef}`, {
      headers: { 'x-trip-token': created.tripToken },
    });
    expect(view.body.title).toBe('Cheaper hotel in Rubavu please');
  });

  it('reuses the customer file for a returning email', async () => {
    const before = await tableCount('customers');
    const first = await requestTrip();
    await requestTrip();

    // Two requests, one new customer file: the second request found the row by email.
    expect(await tableCount('customers')).toBe(before + 1);

    const messages = await replicaRows('channel_messages');
    const tripRefs = new Set(
      messages
        .filter((message) => message['sender'] === minimalTripRequest.customer.email)
        .map((message) => message['trip_ref']),
    );
    expect(tripRefs.size).toBe(2);
    expect(tripRefs.has(first.tripRef)).toBe(true);
  });

  it('keeps the budget in integer cents', async () => {
    const created = await requestTrip({ ...minimalTripRequest, budgetUsd: usdToCents(4000) });
    const view = await apiJson<{ budgetCents: number | null }>(`/api/trips/${created.tripRef}`, {
      headers: { 'x-trip-token': created.tripToken },
    });
    expect(view.body.budgetCents).toBe(400000);
    expect(Number.isInteger(view.body.budgetCents)).toBe(true);
  });

  it('honours a start date and pax', async () => {
    const created = await requestTrip({
      ...minimalTripRequest,
      pax: 4,
      startDate: '2026-12-11',
    });
    const view = await apiJson<{ pax: number; startDate: string | null }>(
      `/api/trips/${created.tripRef}`,
      { headers: { 'x-trip-token': created.tripToken } },
    );
    expect(view.body.pax).toBe(4);
    expect(view.body.startDate).toBe('2026-12-11');
  });
});

describe('GET /api/trips/:ref', () => {
  it('projects the quote, the notes and the contacts', async () => {
    const created = await requestTrip();
    await writeQuote(created.tripRef);

    const view = await apiJson<{
      quote: {
        quoteRef: string;
        totalCents: number;
        depositCents: number;
        currency: string;
        lines: { kind: string; label: string; partnerCostCents: number }[];
        touristNotes: string[];
      } | null;
      touristNotes: string[];
      steps: unknown[];
      bookings: unknown[];
      incidents: unknown[];
    }>(`/api/trips/${created.tripRef}`, { headers: { 'x-trip-token': created.tripToken } });

    expect(view.body.quote).not.toBeNull();
    expect(view.body.quote?.currency).toBe('USD');
    expect(view.body.quote?.totalCents).toBe(400000);
    expect(view.body.quote?.depositCents).toBe(400000);
    expect(view.body.quote?.lines[0]?.partnerCostCents).toBe(12000);
    expect(view.body.touristNotes).toContain('Long drive: water, breaks, motion sickness.');
    expect(view.body.steps).toEqual([]);
    expect(view.body.bookings).toEqual([]);
    expect(view.body.incidents).toEqual([]);
  });

  it('hides an unverified estimate and refuses to accept it', async () => {
    const invoiceCountBefore = await tableCount('invoices');
    const created = await requestTrip();
    const quoteRef = await writeQuote(created.tripRef, { verified: false });
    const view = await apiJson<{
      quote: unknown;
      quoteVerificationStatus: string;
      workflowStatus: string | null;
    }>(`/api/trips/${created.tripRef}`, { headers: { 'x-trip-token': created.tripToken } });

    expect(view.body.quote).toBeNull();
    expect(view.body.quoteVerificationStatus).toBe('awaiting_operator_review');
    expect(view.body.workflowStatus).toBe('awaiting_operator_review');

    const assistant = await apiJson<{ answer: string }>(`/api/trips/${created.tripRef}/assistant`, {
      method: 'POST',
      headers: { 'x-trip-token': created.tripToken },
      json: { question: 'How much does it cost?' },
    });
    expect(assistant.body.answer).toContain('still being prepared');
    expect(assistant.body.answer).not.toContain('$4,000.00');

    const accepted = await api(`/api/trips/${created.tripRef}/quote/accept`, {
      method: 'POST',
      headers: { 'x-trip-token': created.tripToken },
      json: { quoteRef },
    });
    expect(accepted.status).toBe(409);
    expect(await tableCount('invoices')).toBe(invoiceCountBefore);
  });

  it('degrades to nulls and empty lists when nothing is written yet', async () => {
    const created = await requestTrip();
    const view = await apiJson<{
      itinerary: unknown;
      quote: unknown;
      touristNotes: string[];
      steps: unknown[];
    }>(`/api/trips/${created.tripRef}`, { headers: { 'x-trip-token': created.tripToken } });
    expect(view.body.itinerary).toBeNull();
    expect(view.body.quote).toBeNull();
    expect(view.body.touristNotes).toEqual([]);
    expect(view.body.steps).toEqual([]);
  });

  it('survives a corrupt quote payload instead of failing the view', async () => {
    const created = await requestTrip();
    const quoteRef = newRawRef('quo');
    await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'quotes',
        op: 'upsert',
        row: {
          ref: quoteRef,
          created_at: '2026-11-17T09:00:00.000Z',
          updated_at: '2026-11-17T09:00:00.000Z',
          source: 'agent',
          trip_ref: created.tripRef,
          version: 1,
          lines_json: '{not json',
          subtotal_usd: 1000,
          margin_usd: 100,
          tax_usd: 100,
          total_usd: 1200,
          deposit_usd: 360,
          tourist_notes_json: null,
          explanation: null,
          status: 'sent',
        },
      },
    });
    const now = new Date().toISOString();
    await testEnv.AUTH_DB.prepare(
      `INSERT INTO quote_verifications (
        quote_ref, trip_ref, verification_status, evidence_json,
        verified_by, verified_at, created_at
      ) VALUES (?, ?, 'verified', '[]', 'test_operator', ?, ?)`,
    )
      .bind(quoteRef, created.tripRef, now, now)
      .run();

    const view = await apiJson<{ quote: { lines: unknown[]; touristNotes: string[] } | null }>(
      `/api/trips/${created.tripRef}`,
      { headers: { 'x-trip-token': created.tripToken } },
    );
    expect(view.status).toBe(200);
    expect(view.body.quote?.lines).toEqual([]);
    expect(view.body.quote?.touristNotes).toEqual([]);
  });

  it('shows the itinerary once it is stored on the trip', async () => {
    const created = await requestTrip();
    const itinerary = {
      templateRef: null,
      templateName: 'Gorillas + Lake Kivu',
      startDate: '2026-12-11',
      endDate: '2026-12-12',
      pax: 2,
      days: [
        { day: 1, date: '2026-12-11', steps: [] },
        { day: 2, date: '2026-12-12', steps: [] },
      ],
    };
    await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'trips',
        op: 'upsert',
        row: {
          ref: created.tripRef,
          created_at: '2026-11-17T09:00:00.000Z',
          updated_at: '2026-11-17T09:00:00.000Z',
          source: 'agent',
          customer_ref:
            (await apiJson<{ tables: { table: string; rows: number }[] }>('/health')).body.tables
              .length > 0
              ? 'cus_01JBH7ZZZZZZZZZZZZZZZZZZZZ'
              : 'cus_01JBH7ZZZZZZZZZZZZZZZZZZZZ',
          title: 'Gorillas + Lake Kivu',
          status: 'quoted',
          start_date: '2026-12-11',
          end_date: '2026-12-12',
          pax: 2,
          budget_usd: 400000,
          channel: 'web',
          request_text: 'Gorillas',
          itinerary_json: JSON.stringify(itinerary),
          current_quote_ref: null,
          flight_number: null,
          arrival_at: null,
        },
      },
    });

    const view = await apiJson<{
      itinerary: { templateName: string | null; days: unknown[] } | null;
      status: string;
    }>(`/api/trips/${created.tripRef}`, { headers: { 'x-trip-token': created.tripToken } });
    expect(view.body.itinerary?.templateName).toBe('Gorillas + Lake Kivu');
    expect(view.body.itinerary?.days).toHaveLength(2);
    expect(view.body.status).toBe('quoted');
  });
});

describe('POST /api/trips/:ref/messages', () => {
  it('accepts an adjustment and returns a run id', async () => {
    const created = await requestTrip();
    const response = await apiJson<{ runId: string }>(`/api/trips/${created.tripRef}/messages`, {
      method: 'POST',
      headers: { 'x-trip-token': created.tripToken },
      json: { text: 'Cheaper hotel in Rubavu' },
    });
    expect(response.status).toBe(202);
    expect(response.body.runId).toMatch(/^run_/);
  });

  it('rejects an empty message', async () => {
    const created = await requestTrip();
    const response = await api(`/api/trips/${created.tripRef}/messages`, {
      method: 'POST',
      headers: { 'x-trip-token': created.tripToken },
      json: { text: '' },
    });
    expect(response.status).toBe(422);
  });

  it('refuses a message on someone else trip', async () => {
    const mine = await requestTrip();
    const other = await requestTrip({
      customer: { name: 'Other', email: 'other@example.com' },
      text: 'Akagera',
    });
    const response = await api(`/api/trips/${other.tripRef}/messages`, {
      method: 'POST',
      headers: { 'x-trip-token': mine.tripToken },
      json: { text: 'hello' },
    });
    expect(response.status).toBe(403);
  });
});

describe('POST /api/trips/:ref/quote/accept', () => {
  it('issues a full-total invoice and accepts the verified quote', async () => {
    const created = await requestTrip();
    const quoteRef = await writeQuote(created.tripRef);

    const accepted = await apiJson<{ invoiceRef: string; depositUsd: number; amountUsd: number }>(
      `/api/trips/${created.tripRef}/quote/accept`,
      {
        method: 'POST',
        headers: { 'x-trip-token': created.tripToken },
        json: { quoteRef },
      },
    );
    expect(accepted.status).toBe(200);
    expect(accepted.body.invoiceRef).toMatch(/^inv_/);
    expect(accepted.body.depositUsd).toBe(400000);
    expect(accepted.body.amountUsd).toBe(400000);

    const view = await apiJson<{
      status: string;
      quote: { status: string } | null;
    }>(`/api/trips/${created.tripRef}`, { headers: { 'x-trip-token': created.tripToken } });
    expect(view.body.status).toBe('accepted');
    expect(view.body.quote?.status).toBe('accepted');
  });

  it('404s an unknown quote', async () => {
    const created = await requestTrip();
    const response = await api(`/api/trips/${created.tripRef}/quote/accept`, {
      method: 'POST',
      headers: { 'x-trip-token': created.tripToken },
      json: { quoteRef: 'quo_01JBH7ZZZZZZZZZZZZZZZZZZZZ' },
    });
    expect(response.status).toBe(404);
  });

  it('refuses a quote belonging to another trip', async () => {
    const first = await requestTrip();
    const second = await requestTrip({
      customer: { name: 'Second', email: 'second@example.com' },
      text: 'Nyungwe',
    });
    const quoteRef = await writeQuote(second.tripRef);

    const response = await api(`/api/trips/${first.tripRef}/quote/accept`, {
      method: 'POST',
      headers: { 'x-trip-token': first.tripToken },
      json: { quoteRef },
    });
    expect(response.status).toBe(403);
  });

  it('refuses a superseded quote', async () => {
    const created = await requestTrip();
    const quoteRef = await writeQuote(created.tripRef);
    await api('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'quotes',
        op: 'upsert',
        row: {
          ref: quoteRef,
          created_at: '2026-11-17T09:00:00.000Z',
          updated_at: '2026-11-17T09:05:00.000Z',
          source: 'agent',
          trip_ref: created.tripRef,
          version: 1,
          lines_json: '[]',
          subtotal_usd: 100,
          margin_usd: 10,
          tax_usd: 10,
          total_usd: 120,
          deposit_usd: 36,
          tourist_notes_json: null,
          explanation: null,
          status: 'superseded',
        },
      },
    });

    const response = await api(`/api/trips/${created.tripRef}/quote/accept`, {
      method: 'POST',
      headers: { 'x-trip-token': created.tripToken },
      json: { quoteRef },
    });
    expect(response.status).toBe(409);
  });
});

describe('POST /api/trips/:ref/payments', () => {
  it('creates a pending simulated payment for the full-trip invoice', async () => {
    const created = await requestTrip();
    const quoteRef = await writeQuote(created.tripRef);
    await api(`/api/trips/${created.tripRef}/quote/accept`, {
      method: 'POST',
      headers: { 'x-trip-token': created.tripToken },
      json: { quoteRef },
    });

    const payment = await apiJson<{
      paymentRef: string;
      status: string;
      amountCents: number;
      method: string;
      provider: string;
      checkoutUrl: string | null;
      simulated: boolean;
    }>(`/api/trips/${created.tripRef}/payments`, {
      method: 'POST',
      headers: { 'x-trip-token': created.tripToken },
      json: { method: 'momo', phone: '+250788123456' },
    });

    expect(payment.status).toBe(201);
    expect(payment.body.paymentRef).toMatch(/^pay_/);
    expect(payment.body.status).toBe('pending');
    expect(payment.body.amountCents).toBe(400000);
    expect(payment.body.provider).toBe('simulator');
    expect(payment.body.simulated).toBe(true);
    expect(payment.body.checkoutUrl).toBeNull();
  });

  it('refuses a payment when no invoice is open', async () => {
    const created = await requestTrip();
    const response = await apiJson<{ error: { code: string } }>(
      `/api/trips/${created.tripRef}/payments`,
      {
        method: 'POST',
        headers: { 'x-trip-token': created.tripToken },
        json: { method: 'card' },
      },
    );
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('conflict');
  });
});

describe('GET /api/trips/:ref/today', () => {
  it('returns the programme of today with contacts', async () => {
    const created = await requestTrip();
    const response = await apiJson<{
      tripRef: string;
      date: string;
      dayNumber: number | null;
      steps: unknown[];
      alerts: string[];
      contacts: { operatorName: string };
    }>(`/api/trips/${created.tripRef}/today`, {
      headers: { 'x-trip-token': created.tripToken },
    });
    expect(response.status).toBe(200);
    expect(response.body.tripRef).toBe(created.tripRef);
    expect(response.body.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(response.body.contacts.operatorName).toBe('Safari OS');
    expect(Array.isArray(response.body.alerts)).toBe(true);
  });

  it('reports day 1 on the trip start date', async () => {
    const today = new Date(Date.now() + 2 * 3_600_000).toISOString().slice(0, 10);
    const created = await requestTrip({ ...minimalTripRequest, startDate: today });
    const response = await apiJson<{ dayNumber: number | null }>(
      `/api/trips/${created.tripRef}/today`,
      { headers: { 'x-trip-token': created.tripToken } },
    );
    expect(response.body.dayNumber).toBe(1);
  });

  it('reports no day when the trip has not started', async () => {
    const later = new Date(Date.now() + 30 * 86_400_000 + 2 * 3_600_000).toISOString().slice(0, 10);
    const created = await requestTrip({ ...minimalTripRequest, startDate: later });
    const response = await apiJson<{ dayNumber: number | null }>(
      `/api/trips/${created.tripRef}/today`,
      { headers: { 'x-trip-token': created.tripToken } },
    );
    expect(response.body.dayNumber).toBeNull();
  });
});

describe('POST /api/trips/:ref/assistant', () => {
  it('answers a price question from the quote, not from an invented number', async () => {
    const created = await requestTrip();
    await writeQuote(created.tripRef);

    const answer = await apiJson<{ answer: string; language: string; usedTools: string[] }>(
      `/api/trips/${created.tripRef}/assistant`,
      {
        method: 'POST',
        headers: { 'x-trip-token': created.tripToken },
        json: { question: 'How much does it cost?' },
      },
    );
    expect(answer.status).toBe(200);
    expect(answer.body.answer).toContain('$4,000.00');
    expect(answer.body.answer).toContain('full amount is due');
    expect(answer.body.language).toBe('en');
    expect(answer.body.usedTools).toContain('get_trip');
  });

  it('answers in French when asked in French', async () => {
    const created = await requestTrip();
    await writeQuote(created.tripRef);
    const answer = await apiJson<{ language: string }>(`/api/trips/${created.tripRef}/assistant`, {
      method: 'POST',
      headers: { 'x-trip-token': created.tripToken },
      json: { question: 'Combien coûte le voyage ?' },
    });
    expect(answer.body.language).toBe('fr');
  });

  it('gives the contacts when asked for the driver', async () => {
    const created = await requestTrip();
    const answer = await apiJson<{ answer: string; usedTools: string[] }>(
      `/api/trips/${created.tripRef}/assistant`,
      {
        method: 'POST',
        headers: { 'x-trip-token': created.tripToken },
        json: { question: 'What is my driver phone number?' },
      },
    );
    expect(answer.body.usedTools).toContain('get_contacts');
    expect(answer.body.answer).toContain('Safari OS');
  });

  it('says it does not know rather than inventing an answer', async () => {
    const created = await requestTrip();
    const answer = await apiJson<{ answer: string; usedTools: string[] }>(
      `/api/trips/${created.tripRef}/assistant`,
      {
        method: 'POST',
        headers: { 'x-trip-token': created.tripToken },
        json: { question: 'Do you sell bicycles?' },
      },
    );
    expect(answer.body.usedTools).toEqual([]);
    expect(answer.body.answer).toContain('Safari OS');
  });
});

describe('the catalogue is untouched by a trip flow', () => {
  it('keeps every catalogue row after a full flow', async () => {
    const before = await catalogueCounts();

    const created = await requestTrip();
    const quoteRef = await writeQuote(created.tripRef);
    await api(`/api/trips/${created.tripRef}/quote/accept`, {
      method: 'POST',
      headers: { 'x-trip-token': created.tripToken },
      json: { quoteRef },
    });

    const after = await catalogueCounts();
    // Every catalogue table, not three spot checks: a full per-alias map compares the count
    // the trip flow left behind with the one `pushCatalogue` installed.
    const expected: Record<string, number> = {};
    for (const [table, rows] of catalogueTables(catalogue)) expected[table] = rows.length;
    const observed: Record<string, number> = {};
    for (const table of Object.keys(expected)) observed[table] = after[table] ?? -1;
    expect(observed).toEqual(expected);
    // And the flow itself did not go quiet: it wrote its own trip row.
    expect(before['trips']).toBeDefined();
    expect(after['trips']).toBe((before['trips'] ?? 0) + 1);
  });
});
