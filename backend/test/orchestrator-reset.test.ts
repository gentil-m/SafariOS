/**
 * The demo reset must leave **no** orchestrator run behind (the A3 defect).
 *
 * `scripts/demo-reset.ts` reseeded the replica and stopped there. The orchestrator keeps its runs
 * in its own Durable Objects, one instance per trip, so a run left `running` kept its alarm and
 * fired its next step *after* the reset — against a trip the reset had just replaced. The demo
 * then showed a stale run finishing on someone else's trip.
 *
 * These tests use the real DOs through the public route the reset script calls
 * (`POST /api/orchestrator-reset`), and assert the one thing that matters: nothing is left
 * `running`, on any instance.
 */
import { env, runDurableObjectAlarm } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  api,
  apiJson,
  minimalTripRequest,
  orchestratorStub,
  resetReplica,
  syncHeaders,
  TEST_SYNC_TOKEN,
} from './helpers';

interface ResetOutcome {
  readonly instances: number;
  readonly runs: number;
  readonly running: number;
}

/** Starts an orchestrator run through the DO's own route (the same one the Worker uses). */
async function startRun(tripRef: string, eventId: string): Promise<string> {
  const response = await orchestratorStub(tripRef).fetch('https://do.internal/event', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      trigger: 'trip.requested',
      eventId,
      tripRef,
      payload: { text: minimalTripRequest.text },
    }),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { runId: string };
  return body.runId;
}

/** Every run of one orchestrator instance. */
async function runsOf(tripRef: string | null): Promise<{ runId: string; status: string }[]> {
  const response = await orchestratorStub(tripRef).fetch('https://do.internal/runs');
  const body = (await response.json()) as { runs: { runId: string; status: string }[] };
  return body.runs;
}

/** The route the demo reset calls. */
async function resetOrchestrator(): Promise<ResetOutcome> {
  const response = await apiJson<ResetOutcome>('/api/orchestrator-reset', {
    method: 'POST',
    headers: syncHeaders(),
    json: {},
  });
  expect(response.status).toBe(200);
  return response.body;
}

beforeEach(async () => {
  await resetReplica();
});

describe('POST /api/orchestrator-reset', () => {
  it('drops a run that was still running, and leaves the instance empty', async () => {
    // A trip of the live replica, so the reset can find its orchestrator instance.
    const created = await apiJson<{ tripRef: string; runId: string }>('/api/trips/request', {
      method: 'POST',
      json: minimalTripRequest,
    });
    expect(created.status).toBe(201);

    // One step in, so the run is genuinely mid-flight: `running`, with an alarm scheduled.
    const stub = orchestratorStub(created.body.tripRef);
    await runDurableObjectAlarm(stub);
    const before = await runsOf(created.body.tripRef);
    expect(before).toHaveLength(1);
    expect(before[0]?.status).toBe('running');

    const outcome = await resetOrchestrator();
    expect(outcome.instances).toBeGreaterThan(0);
    expect(outcome.running).toBe(0);
    expect(outcome.runs).toBe(0);
    expect(await runsOf(created.body.tripRef)).toEqual([]);
  });

  it('covers an instance whose trip the replica no longer holds', async () => {
    // A run on a trip that is not in the replica (the state a reseed leaves behind): the route
    // must still find it, because it resets the per-trip instances the reset itself names.
    const orphanTrip = 'trp_01M3TC5ZZZZ000000000000000';
    await startRun(orphanTrip, 'evt-orphan-1');
    expect((await runsOf(orphanTrip)).map((run) => run.status)).toEqual(['running']);

    const response = await apiJson<ResetOutcome>('/api/orchestrator-reset', {
      method: 'POST',
      headers: syncHeaders(),
      json: { tripRefs: [orphanTrip] },
    });
    expect(response.status).toBe(200);
    expect(response.body.running).toBe(0);
    expect(await runsOf(orphanTrip)).toEqual([]);
  });

  it('drops the operator instance’s runs too', async () => {
    const response = await orchestratorStub(null).fetch('https://do.internal/event', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        trigger: 'operator.command',
        eventId: 'evt-operator-reset',
        tripRef: null,
        payload: { text: 'who is free?' },
      }),
    });
    expect(response.status).toBe(200);
    expect((await runsOf(null)).length).toBeGreaterThan(0);

    const outcome = await resetOrchestrator();
    expect(outcome.running).toBe(0);
    expect(await runsOf(null)).toEqual([]);
  });

  it('cancels the alarm, so nothing fires after the reset', async () => {
    const created = await apiJson<{ tripRef: string }>('/api/trips/request', {
      method: 'POST',
      json: minimalTripRequest,
    });
    expect(created.status).toBe(201);
    const stub = orchestratorStub(created.body.tripRef);
    await runDurableObjectAlarm(stub);
    expect((await runsOf(created.body.tripRef))[0]?.status).toBe('running');

    await resetOrchestrator();

    // Running a due alarm after the reset must find nothing to do — no run, no step, no error.
    await runDurableObjectAlarm(stub);
    expect(await runsOf(created.body.tripRef)).toEqual([]);
  });

  it('requires the sync token when DEMO_MODE is off', async () => {
    // `DEMO_MODE` is on in the test bindings, which is the demo shortcut. A production-shaped
    // deployment has it off, and then the route must be Peg-only — the same rule as every other
    // simulator route, so a stranger cannot wipe an operator's runs.
    const mutable = env as unknown as Record<string, unknown>;
    const previous = mutable['DEMO_MODE'];
    mutable['DEMO_MODE'] = 'false';
    try {
      const anonymous = await api('/api/orchestrator-reset', { method: 'POST', json: {} });
      expect(anonymous.status).toBe(401);
      const wrong = await api('/api/orchestrator-reset', {
        method: 'POST',
        headers: { 'x-sync-token': `${TEST_SYNC_TOKEN}-wrong` },
        json: {},
      });
      expect(wrong.status).toBe(403);
      const allowed = await api('/api/orchestrator-reset', {
        method: 'POST',
        headers: syncHeaders(),
        json: {},
      });
      expect(allowed.status).toBe(200);
    } finally {
      mutable['DEMO_MODE'] = previous;
    }
  });
});
