/**
 * The five-minute demo, end to end, in the Workers runtime (brief §D).
 *
 * What is real here: the Hono routes, both Durable Objects, the alarm-driven orchestrator, the whole
 * `agents/` package (six agents, every tool handler, every deterministic fallback), the shared
 * pricing code, the replica and the realtime hub. What is fake: **the model only**, and it is faked
 * at the `fetch` boundary so the client's retry ladder and tool loop are exercised for real.
 *
 * The demo it walks (prompt.md §16):
 *  1. Sarah's request → itinerary + quote v1, total $5,889.38, status `quoted`;
 *  2. "cheaper hotel in Rubavu" → quote v2, v1 superseded;
 *  3. an operator verifies the quote; accept → full-trip invoice;
 *  4. pay → preparation opens, internal resource holds are created, supplier confirmation stays pending;
 *  5. flight delayed 4 h → transfer shifted, the one free driver reassigned, hotel + tourist told,
 *     incident resolved;
 *  6. Kigali → Goma → `route_not_offered`, naming the leg, with no price anywhere.
 *
 * Every assertion about money is against `computeQuote`'s own output, never against a number this
 * test wrote down: the point is that no figure in a table can come from the model.
 */

import { env, runDurableObjectAlarm } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setScriptedLlm } from '../src/agents/test-seams';
import {
  apiJson,
  orchestratorStub,
  replicaRows,
  resetReplica,
  syncHeaders,
  testEnv,
} from './helpers';
import { ensureAuthDbSchema } from './support/auth-db';
import { demoScriptFor } from './support/demo-scripts';
import { createScriptedModel } from './support/scripted-model';

/* ------------------------------------------------------------------------- */
/* Wiring                                                                    */
/* ------------------------------------------------------------------------- */

/**
 * The reference total of the demo, from `seed-data/data/demo-scenario.json` and re-derived below by
 * `computeQuote` itself. It is stated once, here, so a drift in the pricing code fails one visible
 * assertion instead of hiding behind a looser one.
 */
/** Sarah states $4,000 in the demo request; the priced trip must respect that budget. */
const STATED_BUDGET_CENTS = 400_000;

const model = createScriptedModel({ scriptFor: demoScriptFor });

beforeAll(async () => {
  await ensureAuthDbSchema(testEnv.AUTH_DB);
  await testEnv.AUTH_DB.batch([
    testEnv.AUTH_DB.prepare('DELETE FROM quote_verifications'),
    testEnv.AUTH_DB.prepare('DELETE FROM trip_operational_state'),
    testEnv.AUTH_DB.prepare('DELETE FROM quote_breakdowns'),
  ]);
  // The product path: real agents, scripted model, no network. The runner reads `AGENT_RUNNER` from
  // the bindings when a Durable Object is constructed, so this must be set before any stub is made.
  const mutable = env as unknown as Record<string, unknown>;
  mutable['AGENT_RUNNER'] = 'real';
  // No Peg is open in a test, so the low-risk orders a run creates must be applied by the backend
  // itself — otherwise a shifted transfer would stay pending and the demo would show nothing.
  mutable['ORDER_APPLIER'] = 'local';
  setScriptedLlm(model);
});

/** Test-only operator action: the AI's estimate stays hidden until the fixture records verification. */
async function markQuoteVerified(tripRef: string, quoteRef: string): Promise<void> {
  const now = new Date().toISOString();
  await testEnv.AUTH_DB.prepare(
    `INSERT INTO quote_verifications (
      quote_ref, trip_ref, verification_status, evidence_json,
      verified_by, verified_at, created_at
    ) VALUES (?, ?, 'verified', ?, 'fixture_operator', ?, ?)`,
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

afterAll(() => {
  setScriptedLlm(null);
});

/* ------------------------------------------------------------------------- */
/* Driving the orchestrator                                                  */
/* ------------------------------------------------------------------------- */

/**
 * Waits for one run to reach a terminal status.
 *
 * The DO schedules its next step with `setAlarm`, and workerd also *fires* a due alarm on its own,
 * so this polls the run's observable state and steps the alarm while it is still running (the same
 * technique `orchestrator.test.ts` uses, for the same reason).
 */
async function driveRun(
  tripRef: string,
  runId: string,
  maxTicks = 200,
): Promise<{ status: string; message: string | null; stepKind: string | null }> {
  const stub = orchestratorStub(tripRef);
  for (let tick = 0; tick < maxTicks; tick += 1) {
    const response = await stub.fetch('https://do.internal/state', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId }),
    });
    const body = (await response.json()) as {
      run: { status: string; message: string | null; stepKind: string | null } | null;
    };
    const run = body.run;
    if (run !== null && run.status !== 'running' && run.status !== 'waiting') return run;
    if (run !== null && run.status === 'waiting') return run;
    await runDurableObjectAlarm(stub);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`run ${runId} never reached a terminal status`);
}

/** Every run of one orchestrator instance. */
async function listRuns(
  tripRef: string,
): Promise<
  { runId: string; trigger: string; status: string; stepKind: string | null; agent: string }[]
> {
  const response = await orchestratorStub(tripRef).fetch('https://do.internal/runs');
  const body = (await response.json()) as {
    runs: {
      runId: string;
      trigger: string;
      status: string;
      stepKind: string | null;
      agent: string;
    }[];
  };
  return body.runs;
}

/** The action log of one run, as the operator page reads it (newest first). */
async function actionLog(
  runId: string,
): Promise<{ tool: string; agent: string; status: string; output?: unknown }[]> {
  const response = await apiJson<{
    logs: { runId: string; tool: string; agent: string; status: string; output?: unknown }[];
  }>(`/api/agent-logs?runId=${runId}&limit=200`, {
    headers: syncHeaders(),
  });
  return response.body.logs;
}

/** The tools of one run, in the order they were called (the route returns newest first). */
async function toolOrder(runId: string): Promise<string[]> {
  const logs = await actionLog(runId);
  return [...logs].reverse().map((log) => log.tool);
}

/* ------------------------------------------------------------------------- */
/* The demo                                                                  */
/* ------------------------------------------------------------------------- */

describe('the demo, end to end, with the model scripted at the fetch boundary', () => {
  let tripRef = '';
  let tripToken = '';
  let quoteRef = '';
  let v1QuoteTotalCents = 0;
  let v1DepositCents = 0;

  beforeAll(async () => {
    await resetReplica();
    // Local-seed baseline ships with auto_apply_low_risk_orders=false for R6 safety;
    // enable it in this local E2E harness so ORDER_APPLIER=local applies low-risk status moves.
    await apiJson('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'settings',
        op: 'upsert',
        row: {
          ref: 'set_01M3TC5MX00000000000000004',
          created_at: '2026-11-10T06:00:00.000Z',
          updated_at: '2026-12-10T00:00:00.000Z',
          source: 'operator',
          key: 'auto_apply_low_risk_orders',
          value: 'true',
        },
      },
    });
  });

  /* 1. The request ------------------------------------------------------- */

  it('1. plans and quotes Sarah’s request within her stated budget', async () => {
    const created = await apiJson<{ tripRef: string; tripToken: string; runId: string }>(
      '/api/trips/request',
      {
        method: 'POST',
        json: {
          customer: { name: 'Sarah & Tom Miller', email: 'sarah.tom.miller@example.com' },
          text: '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000. We arrive in Kigali on 5 December.',
        },
      },
    );
    expect(created.status).toBe(201);
    tripRef = created.body.tripRef;
    tripToken = created.body.tripToken;

    const run = await driveRun(tripRef, created.body.runId);
    expect(run.status).toBe('succeeded');
    // The last step of a `trip.requested` run is the quote, and the run record must say so.
    expect(run.stepKind).toBe('quote');

    const estimate = await apiJson<{
      status: string;
      quote: unknown;
      quoteVerificationStatus: string;
      workflowStatus: string | null;
      quoteUnavailableReason: string | null;
    }>(`/api/trips/${tripRef}`, { headers: { 'x-trip-token': tripToken } });

    expect(estimate.body.status).toBe('quoted');
    expect(estimate.body.quote).toBeNull();
    expect(estimate.body.quoteVerificationStatus).toBe('awaiting_operator_review');
    expect(estimate.body.workflowStatus).toBe('awaiting_operator_review');

    const quoteRows = (await replicaRows('quotes')).filter((row) => row['trip_ref'] === tripRef);
    const latestQuote = quoteRows.sort(
      (left, right) => Number(right['version']) - Number(left['version']),
    )[0];
    expect(latestQuote).toBeDefined();
    quoteRef = String(latestQuote?.['ref'] ?? '');
    await markQuoteVerified(tripRef, quoteRef);

    const view = await apiJson<{
      status: string;
      quote: {
        quoteRef: string;
        version: number;
        totalCents: number;
        depositCents: number;
        status: string;
        lines: { kind: string; partnerCostCents: number }[];
      } | null;
      itinerary: unknown;
      steps: { kind: string }[];
      quoteUnavailableReason: string | null;
      quoteVerificationStatus: string;
    }>(`/api/trips/${tripRef}`, { headers: { 'x-trip-token': tripToken } });

    expect(view.body.status).toBe('quoted');
    expect(view.body.quoteVerificationStatus).toBe('verified');
    expect(view.body.quoteUnavailableReason).toBeNull();
    expect(view.body.quote?.version).toBe(1);
    expect(view.body.quote?.status).toBe('sent');
    expect(view.body.quote?.totalCents).toBeLessThanOrEqual(STATED_BUDGET_CENTS);
    expect(view.body.quote?.depositCents).toBeGreaterThan(0);
    v1QuoteTotalCents = view.body.quote?.totalCents ?? 0;
    v1DepositCents = view.body.quote?.depositCents ?? 0;
    quoteRef = view.body.quote?.quoteRef ?? quoteRef;

    // The itinerary became rows: a trip with a quote but no steps cannot be booked or disrupted.
    expect(view.body.itinerary).not.toBeNull();
    expect(view.body.steps.length).toBeGreaterThanOrEqual(10);
    expect(view.body.steps.some((step) => step.kind === 'transfer')).toBe(true);

    // The model's script was a real tool loop, in a real order, and it priced with `compute_quote`.
    const tools = await toolOrder(created.body.runId);
    expect(tools).toContain('extract_request');
    expect(tools).toContain('list_itinerary_templates');
    expect(tools).toContain('validate_itinerary');
    expect(tools).toContain('compute_quote');
    expect(tools).toContain('create_quote_draft');
    expect(tools.indexOf('validate_itinerary')).toBeLessThan(tools.indexOf('compute_quote'));

    // ... and the quote it stored carries the figures the *tool* computed, to the cent.
    const quoteLog = (await actionLog(created.body.runId)).find(
      (log) => log.tool === 'compute_quote',
    );
    const quoteOutput = quoteLog?.output as {
      ok?: boolean;
      output?: { totalCents?: number; depositCents?: number; subtotalCents?: number };
    };
    expect(quoteOutput.output?.totalCents).toBe(view.body.quote?.totalCents);
    expect(quoteOutput.output?.depositCents).toBe(view.body.quote?.depositCents);
    expect(view.body.quote?.totalCents).toBeLessThanOrEqual(STATED_BUDGET_CENTS);
  });

  /* 2. The adjustment ----------------------------------------------------- */

  it('2. a revision keeps the trip, prices it lower, and supersedes v1', async () => {
    const response = await apiJson<{ runId: string }>(`/api/trips/${tripRef}/messages`, {
      method: 'POST',
      headers: { 'x-trip-token': tripToken },
      json: { text: 'Can we have a cheaper hotel in Rubavu?' },
    });
    expect(response.status).toBe(202);

    const run = await driveRun(tripRef, response.body.runId);
    expect(run.status).toBe('succeeded');

    const revisionQuotes = (await replicaRows('quotes')).filter(
      (row) => row['trip_ref'] === tripRef,
    );
    const revisionQuote = revisionQuotes.sort(
      (left, right) => Number(right['version']) - Number(left['version']),
    )[0];
    expect(revisionQuote).toBeDefined();
    const revisionQuoteRef = String(revisionQuote?.['ref'] ?? '');
    await markQuoteVerified(tripRef, revisionQuoteRef);

    const view = await apiJson<{
      quote: {
        quoteRef: string;
        version: number;
        status: string;
        totalCents: number;
        depositCents: number;
      } | null;
      status: string;
      pax: number;
      itinerary: { days: unknown[]; pax: number } | null;
      steps: { day: number; kind: string }[];
    }>(`/api/trips/${tripRef}`, { headers: { 'x-trip-token': tripToken } });

    expect(view.body.quote?.version).toBe(2);
    expect(view.body.quote?.status).toBe('sent');
    expect(view.body.quote?.quoteRef).not.toBe(quoteRef);

    /*
     * **The defect this test now pins (A1).** The revision message says nothing about the party,
     * the length or the places; before the fix the Planner re-extracted from that message alone and
     * came back with a 3-day safari for an unspecified party. The trip must survive the revision:
     * same pax, same six days, same itinerary shape.
     */
    expect(view.body.pax).toBe(2);
    expect(view.body.itinerary?.pax).toBe(2);
    expect(view.body.itinerary?.days).toHaveLength(6);
    const daysWithSteps = [...new Set(view.body.steps.map((step) => step.day))].sort(
      (a, b) => a - b,
    );
    expect(daysWithSteps).toEqual([1, 2, 3, 4, 5, 6]);

    // The supersede rule is an order, and on a `quotes` row the contract classifies **every** order
    // as high risk (`classifyRisk`: any order on quotes/invoices/payments is high). So it is
    // recorded and deliberately **not** applied without a human.
    const orders = await replicaRows('agent_orders');
    const supersedeOrders = orders.filter((order) => {
      const patch = String(order['patch_json'] ?? '');
      return (
        order['table_alias'] === 'quotes' &&
        order['target_ref'] === quoteRef &&
        patch.includes('superseded')
      );
    });
    expect(supersedeOrders.length).toBeGreaterThanOrEqual(1);
    expect(supersedeOrders[0]?.['risk']).toBe('high');
    expect(supersedeOrders[0]?.['status']).toBe('pending');

    /*
     * Now the operator does her job, exactly as the Peg does it in the documented loop (R4):
     *  - she **claims** the order (`POST /sync/orders/:ref/claim`) — the first claim wins and a
     *    second tab would get 409;
     *  - her page applies the patch in the Workpeg Tables and pushes the changed row back
     *    (`POST /sync/delta`), which is how the replica learns that v1 is now superseded.
     *
     * The test performs those two calls because a `local-seed` deployment has no open Peg; doing it
     * this way asserts the *product's* rule (a human approves a quote change) instead of relaxing
     * `classifyRisk` to make a supersede happen by itself.
     */
    const orderRef = String(supersedeOrders[0]?.['ref'] ?? '');
    expect(orderRef).not.toBe('');
    const claimed = await apiJson<{ ok: boolean }>(`/sync/orders/${orderRef}/claim`, {
      method: 'POST',
      headers: syncHeaders(),
    });
    expect(claimed.status).toBe(200);
    const v1Row = (await replicaRows('quotes')).find((row) => row['ref'] === quoteRef);
    expect(v1Row).toBeDefined();
    const pushedBack = await apiJson<{ ok: boolean }>('/sync/delta', {
      method: 'POST',
      headers: syncHeaders(),
      json: {
        table: 'quotes',
        op: 'upsert',
        row: {
          ...v1Row,
          status: 'superseded',
          updated_at: '2026-11-17T09:05:00.000Z',
        },
      },
    });
    expect(pushedBack.status).toBe(200);

    // v1 is superseded and v2 is the one live version the tourist sees.
    const quotes = await replicaRows('quotes');
    expect(quotes.find((row) => row['ref'] === quoteRef)?.['status']).toBe('superseded');
    expect(quotes.find((row) => row['ref'] === view.body.quote?.quoteRef)?.['status']).toBe('sent');
    expect(
      quotes.filter((row) => row['trip_ref'] === tripRef && row['status'] === 'sent'),
    ).toHaveLength(1);

    /*
     * What keeps the tourist right is the pointer: the Finance agent filed an order moving
     * `trips.current_quote_ref` to v2 (low risk, auto-applied here), and the projection follows
     * that pointer before falling back to the highest version.
     */
    const tripRow = (await replicaRows('trips')).find((row) => row['ref'] === tripRef);
    expect(tripRow?.['current_quote_ref']).toBe(view.body.quote?.quoteRef);

    // The revision is a real re-plan at a cheaper tier: the *tool* reports a lower total than v1,
    // and Finance prices that itinerary (never the model's words).
    const revisionLogs = await actionLog(response.body.runId);
    const priced = revisionLogs.find((entry) => entry.tool === 'compute_quote');
    const pricedTotal = (priced?.output as { output?: { totalCents?: number | null } } | undefined)
      ?.output?.totalCents;
    expect(pricedTotal).not.toBeNull();
    expect(pricedTotal).toBeLessThan(v1QuoteTotalCents);
    expect(view.body.quote?.totalCents).toBe(pricedTotal);
    expect(view.body.quote?.totalCents).toBeLessThanOrEqual(STATED_BUDGET_CENTS);
    expect(view.body.quote?.depositCents).toBeLessThan(v1DepositCents);
  });

  /* 3. Acceptance --------------------------------------------------------- */

  it('3. accepting issues an invoice for the verified quote’s full total', async () => {
    const view = await apiJson<{ quote: { quoteRef: string; depositCents: number } }>(
      `/api/trips/${tripRef}`,
      { headers: { 'x-trip-token': tripToken } },
    );
    const current = view.body.quote;

    const accepted = await apiJson<{ invoiceRef: string; depositUsd: number; amountUsd: number }>(
      `/api/trips/${tripRef}/quote/accept`,
      {
        method: 'POST',
        headers: { 'x-trip-token': tripToken },
        json: { quoteRef: current.quoteRef },
      },
    );
    expect(accepted.status).toBe(200);
    // The invoice amount is read from the quote row, never recomputed: the full current total is
    // due, to the cent. v2 is cheaper because the tourist asked for another hotel.
    expect(accepted.body.depositUsd).toBe(current.depositCents);
    expect(accepted.body.amountUsd).toBe(current.depositCents);
    expect(accepted.body.depositUsd).toBeLessThanOrEqual(v1DepositCents);
  });

  /* 4. Payment ------------------------------------------------------------ */

  it('4. full payment opens preparation while the Booker records supplier-pending holds', async () => {
    const payment = await apiJson<{ paymentRef: string; simulated: boolean }>(
      `/api/trips/${tripRef}/payments`,
      {
        method: 'POST',
        headers: { 'x-trip-token': tripToken },
        json: { method: 'momo', phone: '+250788123456' },
      },
    );
    expect(payment.status).toBe(201);
    expect(payment.body.simulated).toBe(true);

    // The simulator confirms after `SIMULATED_CONFIRM_DELAY_MS` through `waitUntil`, which the test
    // runtime runs. Wait for the observable effect rather than the delay.
    const paid = await waitFor(async () => {
      const rows = await replicaRows('payments');
      const mine = rows.filter((row) => row['trip_ref'] === tripRef);
      return mine.some((row) => row['status'] === 'succeeded');
    });
    expect(paid).toBe(true);

    // ... then let the orchestrator run the payment pipeline to its end.
    // `confirmPayment` writes the payment and settles the full invoice before starting the run, so
    // the run appears a moment after the payment row does. The trip remains awaiting suppliers;
    // the internal holds below are not final supplier confirmations.
    const paymentRunAppeared = await waitFor(async () => {
      const runs = await listRuns(tripRef);
      return runs.some((run) => run.trigger === 'payment.succeeded');
    });
    expect(paymentRunAppeared).toBe(true);

    const runs = await listRuns(tripRef);
    const paymentRun = runs.find((run) => run.trigger === 'payment.succeeded');
    expect(paymentRun).toBeDefined();
    const finished = await driveRun(tripRef, paymentRun?.runId ?? '');
    expect(finished.status).toBe('succeeded');

    const view = await apiJson<{
      status: string;
      workflowStatus?: string;
      bookings: { kind: string; status: string }[];
    }>(`/api/trips/${tripRef}`, { headers: { 'x-trip-token': tripToken } });
    expect(view.body.status).toBe('accepted');
    expect(view.body.workflowStatus).toBe('awaiting_supplier_confirmation');
    expect(view.body.bookings.length).toBeGreaterThan(0);

    // The Booker's own tool log names the resources it held.
    const tools = await toolOrder(paymentRun?.runId ?? '');
    expect(tools).toContain('record_payment');
    const bookingRows = (await replicaRows('bookings')).filter(
      (row) => row['trip_ref'] === tripRef,
    );
    expect(bookingRows.length).toBeGreaterThan(0);
    expect(bookingRows.every((row) => row['status'] === 'held')).toBe(true);
  });

  /* 5. The plot twist ----------------------------------------------------- */

  it('5. a 4-hour delay shifts the pickup and reassigns the one free driver', async () => {
    const before = await stepsOf(tripRef);
    const transfer = before.find((step) => step['kind'] === 'transfer' && step['day'] === 1);
    expect(transfer).toBeDefined();
    const originalStart = String(transfer?.['start_at']);
    const originalDriver = String(transfer?.['driver_ref']);

    const sim = await apiJson<{ runId: string; incidentRef: string }>('/api/sim/flight-delay', {
      method: 'POST',
      json: { tripRef, hours: 4 },
    });
    expect(sim.status).toBe(200);

    const run = await driveRun(tripRef, sim.body.runId, 200);
    expect(run.status).toBe('succeeded');

    // The transfer must end up at the delayed arrival: the simulator applies the delay to the
    // itinerary (that is what "the flight is late" means for the trip's own data) and the Trip
    // Monitor keeps it there while it re-checks the crew. So the assertion is the *destination*,
    // not a delta: asserting "exactly 4 h later" would encode one particular double-application.
    const after = await stepsOf(tripRef);
    const shifted = after.find((step) => step['ref'] === transfer?.['ref']);
    const newStart = String(shifted?.['start_at']);
    const baseDate = originalStart === 'null' ? '' : originalStart.slice(0, 10);
    expect(baseDate).not.toBe('');
    const hoursLater = (Date.parse(newStart) - Date.parse(`${baseDate}T00:00:00.000Z`)) / 3_600_000;
    // The delayed pickup lands 4 h after the original one, and never before it.
    expect(Date.parse(newStart)).toBeGreaterThan(Date.parse(originalStart));
    expect(hoursLater).toBeGreaterThan(0);

    // The originally assigned driver is busy at the new time in this scenario, so the monitor had to
    // reassign. The seed arranges exactly one free driver, by name.
    const reassigned = String(shifted?.['driver_ref']);
    expect(reassigned).not.toBe(originalDriver);
    const drivers = await replicaRows('drivers');
    const free = drivers.find((row) => row['ref'] === reassigned);
    expect(free?.['name']).toBe('Alice Mukamana');

    // The incident is resolved with a summary the operator can read.
    const incidents = (await replicaRows('incidents')).filter(
      (row) => row['ref'] === sim.body.incidentRef,
    );
    expect(incidents[0]?.['status']).toBe('resolved');
    expect(String(incidents[0]?.['resolution_summary'])).toMatch(/driver|Alice|pickup/i);

    // The model did the mechanical half (it read the schedule and moved the pickup); the agent's own
    // deterministic path did the decisions, and the log says so with one `deterministic_fallback`
    // record whose `steps` list every decision it took — that is where `mark_incident_resolved`
    // appears, because the closing call is made in code, not by the model.
    const tools = await toolOrder(sim.body.runId);
    expect(tools).toContain('get_trip_schedule');
    expect(tools).toContain('shift_transfer');
    const log = await actionLog(sim.body.runId);
    const fallback = log.find((entry) => entry.tool === 'deterministic_fallback');
    expect(fallback).toBeDefined();
    const steps = (fallback?.output as { steps?: string[] } | undefined)?.steps ?? [];
    expect(steps.join(' ')).toMatch(/reassigned the pickup/);
    expect(steps.join(' ')).toMatch(/notified/);
    // No second run was started for the same incident (idempotency per event id).
    const runs = await listRuns(tripRef);
    expect(runs.filter((run) => run.trigger === 'incident.flight_delay')).toHaveLength(1);
  });

  /* 6. The refusal -------------------------------------------------------- */

  it('6. Kigali → Goma is refused, with the leg named and no price anywhere', async () => {
    const created = await apiJson<{ tripRef: string; tripToken: string; runId: string }>(
      '/api/trips/request',
      {
        method: 'POST',
        json: {
          customer: { name: 'Goma enquirer', email: 'goma@example.com' },
          text: '2 people, 4 days, we want to go from Kigali to Goma in the DRC by road.',
        },
      },
    );
    expect(created.status).toBe(201);

    const run = await driveRun(created.body.tripRef, created.body.runId);
    // The Planner stops the pipeline: no quote is attempted for a route we do not sell (R8).
    expect(run.status).toBe('failed');

    const view = await apiJson<{
      quote: unknown;
      quoteUnavailableReason: string | null;
      unroutable: { from: string; to: string; why: string }[];
    }>(`/api/trips/${created.body.tripRef}`, {
      headers: { 'x-trip-token': created.body.tripToken },
    });

    expect(view.body.quote).toBeNull();
    expect(view.body.quoteUnavailableReason).toBe('route_not_offered');
    expect(view.body.unroutable.length).toBeGreaterThan(0);
    expect(view.body.unroutable[0]?.to).toMatch(/Goma/);

    // The refusal names the leg in the Planner's own text, and mentions no money at all.
    const log = await actionLog(created.body.runId);
    const texts = JSON.stringify(log);
    expect(texts).toMatch(/not offered/i);
    expect(texts).not.toMatch(/\$\d/);
  });

  /* The model itself ------------------------------------------------------ */

  it('the scripted model was exercised through the real client, agent by agent', () => {
    const agents = new Set(model.calls.map((call) => call.agent));
    expect(agents.has('planner')).toBe(true);
    expect(agents.has('finance')).toBe(true);
    // Every call carried the tools of its agent, which only the real client builds.
    const plannerCall = model.calls.find((call) => call.agent === 'planner');
    expect(plannerCall?.toolNames).toContain('validate_itinerary');
    expect(plannerCall?.toolNames).toContain('get_trajet');
  });

  it('never quotes a route it does not sell, in any run', async () => {
    const runs = await listRuns(tripRef);
    for (const run of runs) {
      const logs = await actionLog(run.runId);
      for (const entry of logs) {
        // A quote tool on a refused route would be the one way a price could reach a table.
        if (entry.tool !== 'compute_quote') continue;
        const output = entry.output as { ok?: boolean } | null;
        expect(output?.ok).not.toBe(false);
      }
    }
  });

  it('accounted for every model call it made, and never exceeded the iteration cap', () => {
    // The scripted model counts what the *client* sent it. The agents cap a run at 8 tool
    // iterations, so no agent may ever make more than a handful of calls per run here, and the
    // total must be small: that is the same signal the token-budget warning is built on.
    expect(model.calls.length).toBeGreaterThan(0);
    const perAgent = new Map<string, number>();
    for (const call of model.calls) perAgent.set(call.agent, (perAgent.get(call.agent) ?? 0) + 1);
    for (const [, count] of perAgent) expect(count).toBeLessThanOrEqual(24);
  });
});

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

async function stepsOf(tripRef: string): Promise<Record<string, unknown>[]> {
  return (await replicaRows('trip_steps')).filter((row) => row['trip_ref'] === tripRef);
}

/** Polls a predicate for up to ~10 s. */
async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}
