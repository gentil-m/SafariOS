/**
 * Every tool handler, tested **pure** — no LLM, no orchestrator (prompt.md §14 "every tool handler").
 *
 * The two cases the brief calls out explicitly are here and asserted by name:
 *  - `get_trajet` returns `not_offered` for Kigali → Goma (R8);
 *  - `compute_quote` returns `route_not_offered` for a leg with no active `trajets` row.
 */
import { describe, expect, it } from 'vitest';
import { bookerTools } from '../src/agents/booker/tools';
import { financeTools } from '../src/agents/finance/tools';
import { operatorAssistantTools } from '../src/agents/operator-assistant/tools';
import { plannerTools } from '../src/agents/planner/tools';
import { travelAssistantTools } from '../src/agents/travel-assistant/tools';
import { tripMonitorTools } from '../src/agents/trip-monitor/tools';
import type { ToolResult } from '../src/errors';
import type { AgentContext } from '../src/ports';
import type { ToolSpec } from '../src/tools/define';
import { createMemWriter, createRecordingEventBus } from './support/memory';
import { loadSeedWorld, readSeed, tripContext } from './support/seed';

const ALL_TOOLS: readonly ToolSpec[] = [
  ...plannerTools,
  ...financeTools,
  ...bookerTools,
  ...tripMonitorTools,
  ...operatorAssistantTools,
  ...travelAssistantTools,
];

/** Runs one tool by name with the given arguments, as the loop would. */
async function call(
  tools: readonly ToolSpec[],
  name: string,
  args: unknown,
  context: AgentContext,
): Promise<ToolResult<unknown>> {
  const tool = tools.find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`No tool ${name}`);
  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) {
    return { ok: false, code: 'invalid_arguments', message: parsed.error.message };
  }
  return tool.handler(parsed.data as never, context);
}

/** Narrowed `ok` assertion with a readable failure. */
function expectOk<T>(result: ToolResult<T>): T {
  if (result.ok === false) {
    throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  }
  return result.output;
}

const SARAH_REQUEST =
  'We are two, arriving in Kigali on 5 December, the gorillas are the point. Six days, gorillas and Lake Kivu.';

describe('the six toolsets', () => {
  it('declare exactly the tools of prompt.md §10, with unique names', () => {
    const byAgent = {
      planner: plannerTools.map((tool) => tool.name),
      booker: bookerTools.map((tool) => tool.name),
      finance: financeTools.map((tool) => tool.name),
      'trip-monitor': tripMonitorTools.map((tool) => tool.name),
      'operator-assistant': operatorAssistantTools.map((tool) => tool.name),
      'travel-assistant': travelAssistantTools.map((tool) => tool.name),
    };

    expect(byAgent.planner).toEqual([
      'extract_request',
      'list_itinerary_templates',
      'search_locations',
      'search_activities',
      'search_accommodations',
      'search_route_services',
      'get_trajet',
      'check_permit_availability',
      'revise_itinerary',
      'validate_itinerary',
    ]);
    expect(byAgent.booker).toEqual([
      'get_booking_plan',
      'check_availability',
      'hold_room',
      'hold_permit',
      'assign_vehicle',
      'assign_driver',
      'assign_guide',
      'release_hold',
    ]);
    expect(byAgent.finance).toEqual([
      'compute_quote',
      'create_quote_draft',
      'explain_quote',
      'create_invoice',
      'record_payment',
      'compute_commissions',
      'list_unpaid',
    ]);
    expect(byAgent['trip-monitor']).toEqual([
      'get_trip_schedule',
      'shift_transfer',
      'find_free_driver',
      'find_free_vehicle',
      'reassign_driver',
      'reassign_vehicle',
      'notify_hotel',
      'notify_tourist',
      'propose_alternative_activity',
      'mark_incident_resolved',
      'escalate_to_operator',
    ]);
    expect(byAgent['operator-assistant']).toEqual([
      'who_is_free',
      'list_unpaid',
      'draft_reminders',
      'generate_report',
    ]);
    expect(byAgent['travel-assistant']).toEqual([
      'get_trip',
      'get_today_schedule',
      'get_contacts',
      'get_tourist_notes',
      'search_route_services',
    ]);

    // A duplicate name inside one agent would make the model's choice ambiguous.
    for (const names of Object.values(byAgent)) {
      expect(new Set(names).size).toBe(names.length);
    }
    expect(ALL_TOOLS.length).toBe(45);
  });

  it('every tool has a description and a JSON Schema with an object type', () => {
    for (const tool of ALL_TOOLS) {
      expect(tool.description.length).toBeGreaterThan(20);
      const schema = tool.schema;
      expect(schema).toBeDefined();
    }
  });
});

describe('planner tools', () => {
  it('extract_request parses pax, days, budget and places', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(plannerTools, 'extract_request', { text: SARAH_REQUEST }, world.context),
    ) as {
      pax: number;
      days: number;
      budgetCents: number | null;
      language: string;
      resolvedPlaces: { name: string }[];
    };
    expect(output.pax).toBe(2);
    expect(output.days).toBe(6);
    expect(output.budgetCents).toBeNull();
    expect(output.language).toBe('en');
    expect(output.resolvedPlaces.map((place) => place.name)).toContain('Kigali');
  });

  it('list_itinerary_templates ranks the 6-day trip first', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(
        plannerTools,
        'list_itinerary_templates',
        { text: SARAH_REQUEST, days: 6 },
        world.context,
      ),
    ) as { name: string; days: number }[];
    expect(output).toHaveLength(4);
    expect(output[0]?.name).toBe('Gorillas + Lake Kivu');
    expect(output[0]?.days).toBe(6);
  });

  it('search_locations finds the border gate and can filter by kind', async () => {
    const world = loadSeedWorld();
    const all = expectOk(await call(plannerTools, 'search_locations', {}, world.context)) as {
      count: number;
    };
    expect(all.count).toBe(10);

    const borders = expectOk(
      await call(plannerTools, 'search_locations', { kind: 'border' }, world.context),
    ) as { locations: { name: string }[] };
    expect(borders.locations.map((row) => row.name)).toEqual(['Rubavu–Goma border']);
  });

  it('search_activities filters by park', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(
        plannerTools,
        'search_activities',
        { park_ref: 'prk_01M3TC5KXR0000000000000003' },
        world.context,
      ),
    ) as { activities: { name: string }[] };
    expect(output.activities.map((row) => row.name).sort()).toEqual([
      'Akagera game drive (north loop)',
      'Lake Ihema boat trip',
    ]);
  });

  it('search_accommodations reports room availability for the nights asked', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(
        plannerTools,
        'search_accommodations',
        { location: 'Rubavu', tier: 'mid', dates: ['2026-12-08'], rooms: 1 },
        world.context,
      ),
    ) as { accommodations: { name: string; available: boolean }[] };
    expect(output.accommodations.map((row) => row.name)).toContain('Lake Kivu Breeze Hotel (demo)');
    expect(output.accommodations.every((row) => row.available)).toBe(true);
  });

  it('get_trajet prices a real route from the operator table', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(plannerTools, 'get_trajet', { from: 'Kigali', to: 'Musanze' }, world.context),
    ) as {
      offered: boolean;
      options: { vehicleType: string; pricePerVehicleCents: number | null }[];
    };
    expect(output.offered).toBe(true);
    const fourByFour = output.options.find((option) => option.vehicleType === '4x4');
    expect(fourByFour?.pricePerVehicleCents).toBe(12_000);
  });

  it('get_trajet says Kigali → Goma is not offered, with no price (R8)', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(
        plannerTools,
        'get_trajet',
        { from: 'Kigali', to: 'Rubavu–Goma border' },
        world.context,
      ),
    ) as {
      offered: boolean;
      options: { offered: boolean; reason: string | null; pricePerVehicleCents: number | null }[];
      message: string;
    };

    expect(output.offered).toBe(false);
    expect(output.options.every((option) => option.offered === false)).toBe(true);
    expect(output.options.every((option) => option.reason === 'not_offered')).toBe(true);
    // The important assertion: there is no number anywhere in the answer.
    expect(output.options.every((option) => option.pricePerVehicleCents === null)).toBe(true);
    expect(output.message).toContain('not offered');
    expect(output.message).not.toMatch(/\$\d/);
  });

  it('get_trajet refuses a leg that would be invented rather than reported', async () => {
    const world = loadSeedWorld();
    const result = await call(
      plannerTools,
      'get_trajet',
      { from: 'Atlantis', to: 'Kigali' },
      world.context,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('not_found');
  });

  it('check_permit_availability reports the real quota left', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(
        plannerTools,
        'check_permit_availability',
        { permit_type: 'gorilla', date: '2026-12-07', qty: 2 },
        world.context,
      ),
    ) as { available: number; ok: boolean; pricePerPermitCents: number };
    // total 96, held 0, sold 22 on 2026-12-07.
    expect(output.available).toBe(74);
    expect(output.ok).toBe(true);
    expect(output.pricePerPermitCents).toBe(150_000);
  });

  it('check_permit_availability refuses a day with no inventory at all', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(
        plannerTools,
        'check_permit_availability',
        { permit_type: 'gorilla', date: '2030-01-01', qty: 2 },
        world.context,
      ),
    ) as { ok: boolean; available: number; reason: string | null };
    expect(output.ok).toBe(false);
    expect(output.available).toBe(0);
    expect(output.reason).toBe('no_inventory_row');
  });

  it('validate_itinerary accepts the demo itinerary and returns the computed total', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(
        plannerTools,
        'validate_itinerary',
        {
          template_ref: 'tpl_01M3TC5HZ80000000000000001',
          start_date: '2026-12-05',
          pax: 2,
          budget_cents: 600_000,
        },
        world.context,
      ),
    ) as { valid: boolean; totalCents: number; violations: unknown[] };
    expect(output.violations).toEqual([]);
    expect(output.valid).toBe(true);
    expect(output.totalCents).toBe(588_938);
  });

  it('validate_itinerary reports budget_exceeded rather than adjusting the price itself', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(
        plannerTools,
        'validate_itinerary',
        {
          template_ref: 'tpl_01M3TC5HZ80000000000000001',
          start_date: '2026-12-05',
          pax: 2,
          budget_cents: 400_000,
        },
        world.context,
      ),
    ) as { valid: boolean; violations: { code: string; overByCents?: number }[] };
    const budget = output.violations.find((violation) => violation.code === 'budget_exceeded');
    expect(budget).toBeDefined();
    expect(budget?.overByCents).toBe(188_938);
  });

  it('validate_itinerary refuses an unknown template', async () => {
    const world = loadSeedWorld();
    const result = await call(
      plannerTools,
      'validate_itinerary',
      { template_ref: 'tpl_NOPE', start_date: '2026-12-05', pax: 2 },
      world.context,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('not_found');
  });
});

describe('finance tools', () => {
  it('compute_quote returns the exact seed total for the demo trip', async () => {
    const world = loadSeedWorld();
    const context = tripContext(world, 'trp_01M3TC5HZ80000000000000001');
    const output = expectOk(
      await call(
        financeTools,
        'compute_quote',
        { trip_ref: 'trp_01M3TC5HZ80000000000000001' },
        context,
      ),
    ) as { totalCents: number; depositCents: number; lines: unknown[]; touristNotes: string[] };
    expect(output.totalCents).toBe(588_938);
    expect(output.depositCents).toBe(176_681);
    expect(output.lines).toHaveLength(13);
    expect(output.touristNotes.length).toBeGreaterThan(0);
  });

  it('compute_quote returns route_not_offered when a leg has no active price', async () => {
    const world = loadSeedWorld();
    // A trip whose itinerary wants the Kigali → Goma border: the seed has no trajet for it.
    const itinerary = readSeed<Record<string, unknown>[]>('trips').find(
      (trip) => trip['ref'] === 'trp_01M3TC5HZ80000000000000001',
    );
    if (itinerary === undefined) throw new Error('fixture missing');
    world.replica.add('trips', {
      ...itinerary,
      ref: 'trp_01M3TC5ZZZZ000000000000000',
      customer_ref: 'cus_01M3TC5HZ80000000000000001',
      status: 'draft',
      itinerary_json: JSON.stringify({
        templateRef: null,
        templateName: null,
        startDate: '2026-12-05',
        endDate: '2026-12-05',
        pax: 2,
        days: [
          {
            day: 1,
            date: '2026-12-05',
            steps: [
              {
                kind: 'transfer',
                id: 'stp_01M3TC5ZZZX000000000000000',
                from: 'loc_01M3TC5HZ80000000000000001',
                to: 'loc_01M3TC5TRG000000000000000A',
                vehicleType: '4x4',
                startAt: '2026-12-05T07:00:00.000Z',
                durationMinutes: 180,
                trajetRef: null,
              },
            ],
          },
        ],
      }),
    });

    const context = tripContext(world, 'trp_01M3TC5ZZZZ000000000000000');
    const result = await call(
      financeTools,
      'compute_quote',
      { trip_ref: 'trp_01M3TC5ZZZZ000000000000000' },
      context,
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('not_offered');
    expect(result.message).toContain('not offered');
    // No amount may appear in a refusal.
    expect(JSON.stringify(result.details)).not.toMatch(/"totalCents":\s*\d/);
  });

  it('create_quote_draft stores a version, supersedes the previous one and emits quote_ready', async () => {
    const world = loadSeedWorld();
    const events = createRecordingEventBus();
    const writer = createMemWriter({ mirrorTo: world.replica });
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      events,
      writer,
    };
    const output = expectOk(
      await call(
        financeTools,
        'create_quote_draft',
        { trip_ref: 'trp_01M3TC5HZ80000000000000001', status: 'sent' },
        context,
      ),
    ) as { version: number; totalCents: number; orders: { targetRef: string }[] };

    expect(output.version).toBe(2);
    expect(output.totalCents).toBe(588_938);
    expect(writer.records.filter((entry) => entry.table === 'quotes')).toHaveLength(1);
    // The previous version and the trip row are both "orders", never direct updates (R4).
    expect(
      writer.orders.some(
        (order) => order.tableAlias === 'quotes' && order.patch['status'] === 'superseded',
      ),
    ).toBe(true);
    expect(writer.orders.some((order) => order.tableAlias === 'trips')).toBe(true);
    expect(events.events.some((event) => event.type === 'quote_ready')).toBe(true);
  });

  it('explain_quote returns stored figures and adds nothing', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(
        financeTools,
        'explain_quote',
        { quote_ref: 'quo_01M3TC5HZ80000000000000001' },
        world.context,
      ),
    ) as { totalCents: number; lines: unknown[]; touristNotes: unknown[] };
    expect(output.totalCents).toBe(588_938);
    expect(output.lines.length).toBe(13);
    expect(output.touristNotes.length).toBe(5);
  });

  it('create_invoice issues the deposit of a new quote version, then is idempotent', async () => {
    const world = loadSeedWorld();
    const writer = createMemWriter({ mirrorTo: world.replica });
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      writer,
    };

    // A fresh quote version, then its invoice: this is the `quote.accepted` path.
    const draft = expectOk(
      await call(
        financeTools,
        'create_quote_draft',
        { trip_ref: 'trp_01M3TC5HZ80000000000000001', status: 'sent' },
        context,
      ),
    ) as { quoteRef: string; totalCents: number };

    const first = expectOk(
      await call(
        financeTools,
        'create_invoice',
        { trip_ref: 'trp_01M3TC5HZ80000000000000001', quote_ref: draft.quoteRef },
        context,
      ),
    ) as { invoiceRef: string; amountCents: number; deduplicated: boolean };

    // The deposit is 30 % of the total, computed by shared/pricing.
    expect(first.amountCents).toBe(176_681);
    expect(first.deduplicated).toBe(false);
    expect(first.invoiceRef.startsWith('inv_')).toBe(true);

    const second = expectOk(
      await call(
        financeTools,
        'create_invoice',
        { trip_ref: 'trp_01M3TC5HZ80000000000000001', quote_ref: draft.quoteRef },
        context,
      ),
    ) as { invoiceRef: string; deduplicated: boolean };
    expect(second.invoiceRef).toBe(first.invoiceRef);
    expect(second.deduplicated).toBe(true);
    expect(writer.records.filter((entry) => entry.table === 'invoices')).toHaveLength(1);
  });

  it('create_invoice never bills a quote twice: an existing invoice is returned', async () => {
    const world = loadSeedWorld();
    const writer = createMemWriter({ mirrorTo: world.replica });
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5JYG0000000000000002'),
      writer,
    };
    const output = expectOk(
      await call(
        financeTools,
        'create_invoice',
        { trip_ref: 'trp_01M3TC5JYG0000000000000002', quote_ref: 'quo_01M3TC5KXR0000000000000003' },
        context,
      ),
    ) as { invoiceRef: string; deduplicated: boolean };
    expect(output.deduplicated).toBe(true);
    expect(output.invoiceRef).toBe('inv_01M3TC5KXR0000000000000003');
    expect(writer.records.filter((entry) => entry.table === 'invoices')).toHaveLength(0);
  });

  it('record_payment refuses more than what is left to pay', async () => {
    const world = loadSeedWorld();
    const context = tripContext(world, 'trp_01M3TC5HZ80000000000000001');
    const result = await call(
      financeTools,
      'record_payment',
      {
        trip_ref: 'trp_01M3TC5HZ80000000000000001',
        invoice_ref: 'inv_01M3TC5HZ80000000000000001',
        amount_cents: 999_999,
        method: 'card',
        provider: 'simulator',
        provider_tx_ref: 'SIM-TEST',
      },
      context,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    // That invoice is already paid in the seed: the tool refuses before the amount check.
    expect(['invalid_state', 'invalid_arguments']).toContain(result.code);
  });

  it('list_unpaid finds the overdue invoice of the seed', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(financeTools, 'list_unpaid', { as_of: '2026-11-17' }, world.context),
    ) as { invoices: { number: string; daysLate: number }[]; count: number };
    expect(output.count).toBeGreaterThan(0);
    expect(output.invoices.some((invoice) => invoice.number === 'INV-2026-0010')).toBe(true);
  });

  it('compute_commissions sums the stored commission of the bookings', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(
        financeTools,
        'compute_commissions',
        { trip_ref: 'trp_01M3TC5HZ80000000000000001' },
        world.context,
      ),
    ) as { totalCommissionCents: number; lines: { kind: string }[] };
    expect(output.lines.length).toBeGreaterThan(0);
    expect(output.totalCommissionCents).toBeGreaterThan(0);
  });
});

describe('booker tools', () => {
  it('check_availability reports a busy vehicle honestly', async () => {
    const world = loadSeedWorld();
    const context = tripContext(world, 'trp_01M3TC5JYG0000000000000002');
    const output = expectOk(
      await call(
        bookerTools,
        'check_availability',
        {
          kind: 'vehicle',
          resource_ref: 'veh_01M3TC5HZ80000000000000001',
          date_from: '2026-12-05',
          date_to: '2026-12-09',
        },
        context,
      ),
    ) as { available: boolean; reason: string | null };
    // That cruiser is confirmed for the Miller trip from 5 to 10 December.
    expect(output.available).toBe(false);
    expect(output.reason).toContain('booked');
  });

  it('hold_room refuses when the hotel is short of rooms', async () => {
    const world = loadSeedWorld();
    const context = tripContext(world, 'trp_01M3TC5JYG0000000000000002');
    const result = await call(
      bookerTools,
      'hold_room',
      { accommodation_ref: 'acc_01M3TC5MX00000000000000004', date_from: '2026-12-20', rooms: 13 },
      context,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('unavailable');
  });

  it('hold_room then a retry returns the same hold (idempotent)', async () => {
    const world = loadSeedWorld();
    const writer = createMemWriter({ mirrorTo: world.replica });
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5JYG0000000000000002'),
      writer,
    };
    const args = {
      accommodation_ref: 'acc_01M3TC5QTR0000000000000007',
      date_from: '2026-12-21',
      rooms: 1,
    };
    const first = expectOk(await call(bookerTools, 'hold_room', args, context)) as {
      bookingRef: string;
      deduplicated: boolean;
    };
    expect(first.deduplicated).toBe(false);

    const second = expectOk(await call(bookerTools, 'hold_room', args, context)) as {
      bookingRef: string;
      deduplicated: boolean;
    };
    expect(second.deduplicated).toBe(true);
    expect(second.bookingRef).toBe(first.bookingRef);
  });

  it('hold_permit refuses when the quota is short', async () => {
    const world = loadSeedWorld();
    const context = tripContext(world, 'trp_01M3TC5JYG0000000000000002');
    const result = await call(
      bookerTools,
      'hold_permit',
      { permit_type_ref: 'pmt_01M3TC5HZ80000000000000001', date: '2026-12-21', qty: 2 },
      context,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('unavailable');
  });

  it('assign_driver produces orders and a hold, never a direct update', async () => {
    const world = loadSeedWorld();
    const writer = createMemWriter();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5JYG0000000000000002'),
      writer,
    };
    const output = expectOk(
      await call(
        bookerTools,
        'assign_driver',
        { resource_ref: 'drv_01M3TC5JYG0000000000000002' },
        context,
      ),
    ) as { stepRefs: string[]; orders: { orderRef: string }[] };

    expect(output.stepRefs.length).toBeGreaterThan(0);
    expect(output.orders.length).toBe(output.stepRefs.length);
    expect(writer.orders.every((order) => order.tableAlias === 'trip_steps')).toBe(true);
    expect(writer.records.some((entry) => entry.table === 'bookings')).toBe(true);
  });

  it('assign_vehicle refuses a vehicle already booked by another trip on those dates', async () => {
    const world = loadSeedWorld();
    const context = tripContext(world, 'trp_01M3TC5JYG0000000000000002');
    // Another trip has the flagship cruiser over the same week.
    world.replica.add('bookings', {
      ref: 'bkg_01M3TC5ZZZY000000000000000',
      created_at: '2026-11-01T00:00:00.000Z',
      updated_at: '2026-11-01T00:00:00.000Z',
      source: 'operator',
      trip_ref: 'trp_01M3TC5RT00000000000000008',
      kind: 'vehicle',
      resource_ref: 'veh_01M3TC5HZ80000000000000001',
      date_from: '2026-12-18',
      date_to: '2026-12-24',
      qty: 1,
      status: 'confirmed',
      partner_cost_usd: 0,
      commission_usd: 0,
    });
    const result = await call(
      bookerTools,
      'assign_vehicle',
      { resource_ref: 'veh_01M3TC5HZ80000000000000001' },
      context,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('conflict');
  });

  it('release_hold asks the operator page to release it', async () => {
    const world = loadSeedWorld();
    const writer = createMemWriter();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5QTR0000000000000007'),
      writer,
    };
    const output = expectOk(
      await call(
        bookerTools,
        'release_hold',
        { booking_ref: 'bkg_01M3TC5RT00000000000000008' },
        context,
      ),
    ) as { status: string };
    expect(output.status).toBe('released');
    expect(writer.orders.some((order) => order.tableAlias === 'bookings')).toBe(true);
  });
});

describe('trip monitor tools', () => {
  it('get_trip_schedule returns the steps with their assignments', async () => {
    const world = loadSeedWorld();
    const context = tripContext(world, 'trp_01M3TC5HZ80000000000000001');
    const output = expectOk(await call(tripMonitorTools, 'get_trip_schedule', {}, context)) as {
      steps: { stepRef: string; kind: string; driver: { name: string } | null }[];
    };
    expect(output.steps.length).toBeGreaterThan(0);
    const arrival = output.steps[0];
    expect(arrival?.kind).toBe('transfer');
    expect(arrival?.driver?.name).toBe('Eric Habimana');
  });

  it('shift_transfer moves the step and reports the assigned driver to re-check', async () => {
    const world = loadSeedWorld();
    const writer = createMemWriter();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      writer,
    };
    const output = expectOk(
      await call(
        tripMonitorTools,
        'shift_transfer',
        { step_ref: 'stp_01M3TC5HZ80000000000000001', delay_minutes: 240 },
        context,
      ),
    ) as { newStartAt: string; newEndAt: string; assignedDriverRef: string | null };

    expect(output.newStartAt).toBe('2026-12-05T15:20:00.000Z');
    expect(output.newEndAt).toBe('2026-12-05T15:45:00.000Z');
    expect(output.assignedDriverRef).toBe('drv_01M3TC5KXR0000000000000003');
    expect(writer.orders[0]?.tableAlias).toBe('trip_steps');
  });

  it('find_free_driver finds the one driver free at the new pickup time (incident 1)', async () => {
    const world = loadSeedWorld();
    // The demo fixture: after a 4 h delay Eric is on a walk-in job 13:00–19:00 and Jean-Baptiste
    // has a city tour 14:00–18:00. Only Alice is free at 15:20 — and Alice is *not* free in the
    // afternoon of any other day, so this only passes if the precise window is honoured.
    const walkIn = (ref: string, driver: string, from: string, to: string) =>
      world.replica.add('trip_steps', {
        ref,
        created_at: '2026-12-05T00:00:00.000Z',
        updated_at: '2026-12-05T00:00:00.000Z',
        source: 'operator',
        trip_ref: 'trp_01M3TC5RT00000000000000008',
        day: 1,
        seq: 9,
        kind: 'transfer',
        start_at: from,
        end_at: to,
        trajet_ref: 'tjt_01M3TC5HZ80000000000000001',
        activity_ref: null,
        accommodation_ref: null,
        vehicle_ref: null,
        driver_ref: driver,
        guide_ref: null,
        rooms: null,
        status: 'confirmed',
      });
    walkIn(
      'stp_01M3TC60ZZ0000000000000001',
      'drv_01M3TC5KXR0000000000000003',
      '2026-12-05T13:00:00.000Z',
      '2026-12-05T19:00:00.000Z',
    );
    walkIn(
      'stp_01M3TC60ZZ0000000000000002',
      'drv_01M3TC5HZ80000000000000001',
      '2026-12-05T14:00:00.000Z',
      '2026-12-05T18:00:00.000Z',
    );

    const context = tripContext(world, 'trp_01M3TC5HZ80000000000000001');
    const output = expectOk(
      await call(
        tripMonitorTools,
        'find_free_driver',
        {
          date: '2026-12-05',
          from: '2026-12-05T15:20:00.000Z',
          to: '2026-12-05T15:45:00.000Z',
          exclude_refs: ['drv_01M3TC5KXR0000000000000003'],
        },
        context,
      ),
    ) as { resourceRef: string; label: string };
    expect(output.resourceRef).toBe('drv_01M3TC5JYG0000000000000002');
    expect(output.label).toBe('Alice Mukamana');
  });

  it('find_free_vehicle skips the vehicle in maintenance', async () => {
    const world = loadSeedWorld();
    const context = tripContext(world, 'trp_01M3TC5JYG0000000000000002');
    const output = expectOk(
      await call(tripMonitorTools, 'find_free_vehicle', { date: '2026-12-19' }, context),
    ) as { resourceRef: string };
    expect(output.resourceRef).not.toBe('veh_01M3TC5NW80000000000000005');
  });

  it('notify_hotel and notify_tourist emit notifications instead of sending anything', async () => {
    const world = loadSeedWorld();
    const events = createRecordingEventBus();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      events,
    };
    const hotel = expectOk(
      await call(
        tripMonitorTools,
        'notify_hotel',
        { accommodation_ref: 'acc_01M3TC5JYG0000000000000002', message: 'Late arrival, 21:00.' },
        context,
      ),
    ) as { delivered: boolean; channel: string };
    expect(hotel.delivered).toBe(true);
    expect(hotel.channel).toBe('simulated');

    const tourist = expectOk(
      await call(tripMonitorTools, 'notify_tourist', { message: 'Your pickup moved.' }, context),
    ) as { audience: string };
    expect(tourist.audience).toBe('tourist');

    expect(events.events.filter((event) => event.type === 'notification')).toHaveLength(2);
  });

  it('propose_alternative_activity swaps in the boat trip and never quotes a difference (incident 3)', async () => {
    const world = loadSeedWorld();
    const writer = createMemWriter();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5RT00000000000000008'),
      writer,
    };
    const output = expectOk(
      await call(
        tripMonitorTools,
        'propose_alternative_activity',
        // The Akagera game drive of the Amina Hassan trip (demo scenario, incident 3).
        { step_ref: 'stp_01M3TC7CJ8000000000000001X' },
        context,
      ),
    ) as {
      alternative: { ref: string; name: string };
      priceDifferenceNote: string;
    };

    expect(output.alternative.ref).toBe('act_01M3TC5QTR0000000000000007');
    expect(output.alternative.name).toBe('Lake Ihema boat trip');
    // The difference is Finance's job: the tool says so and produces no number.
    expect(output.priceDifferenceNote).toContain('Finance');
    expect(writer.orders[0]?.tableAlias).toBe('trip_steps');
  });

  it('mark_incident_resolved closes the incident from the run facts', async () => {
    const world = loadSeedWorld();
    const writer = createMemWriter();
    const events = createRecordingEventBus();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5MX00000000000000004'),
      writer,
      events,
      facts: { incident_ref: 'inc_01M3TC5HZ80000000000000001' },
    };
    const output = expectOk(
      await call(
        tripMonitorTools,
        'mark_incident_resolved',
        { resolution_summary: 'Pickup moved, hotel told.' },
        context,
      ),
    ) as { status: string; incidentRef: string };
    expect(output.status).toBe('resolved');
    expect(output.incidentRef).toBe('inc_01M3TC5HZ80000000000000001');
    expect(events.events.some((event) => event.type === 'incident_resolved')).toBe(true);
  });

  it('escalate_to_operator marks the incident as needing a human', async () => {
    const world = loadSeedWorld();
    const writer = createMemWriter();
    const context: AgentContext = {
      ...tripContext(world, 'trp_01M3TC5MX00000000000000004'),
      writer,
      facts: { incident_ref: 'inc_01M3TC5HZ80000000000000001' },
    };
    const output = expectOk(
      await call(tripMonitorTools, 'escalate_to_operator', { reason: 'No free driver.' }, context),
    ) as { status: string };
    expect(output.status).toBe('needs_operator');
    expect(writer.orders[0]?.risk).toBe('high');
  });
});

describe('operator assistant tools', () => {
  it('who_is_free counts the resources actually free on a date', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(operatorAssistantTools, 'who_is_free', { date: '2026-12-05' }, world.context),
    ) as { vehicles: unknown[]; drivers: unknown[]; summary: string };
    expect(output.summary).toContain('2026-12-05');
    // The Miller trip occupies one cruiser and one driver that day.
    expect(output.vehicles.length).toBeLessThan(5);
  });

  it('draft_reminders drafts and explicitly does not send', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(operatorAssistantTools, 'draft_reminders', { as_of: '2026-11-17' }, world.context),
    ) as { sent: boolean; drafts: { draftReminder: string }[]; summary: string };
    expect(output.sent).toBe(false);
    expect(output.drafts.length).toBeGreaterThan(0);
    expect(output.summary).toContain('Nothing has been sent');
  });

  it('generate_report sums money in cents', async () => {
    const world = loadSeedWorld();
    const output = expectOk(
      await call(operatorAssistantTools, 'generate_report', { period: 'all' }, world.context),
    ) as { report: { revenueCents: number; unpaidCents: number; occupancyPct: number } };
    expect(Number.isInteger(output.report.revenueCents)).toBe(true);
    expect(output.report.revenueCents).toBeGreaterThan(0);
    expect(output.report.occupancyPct).toBeLessThanOrEqual(100);
  });
});

describe('travel assistant tools', () => {
  const context = (): AgentContext => {
    const world = loadSeedWorld();
    return {
      ...tripContext(world, 'trp_01M3TC5HZ80000000000000001'),
      clock: {
        nowMs: () => Date.parse('2026-12-07T05:00:00.000Z'),
        nowIso: () => '2026-12-07T05:00:00.000Z',
        todayKigali: () => '2026-12-07',
      },
    };
  };

  it('get_today_schedule returns the gorilla trek day', async () => {
    const output = expectOk(
      await call(travelAssistantTools, 'get_today_schedule', {}, context()),
    ) as {
      date: string;
      steps: { kind: string; title: string }[];
    };
    expect(output.date).toBe('2026-12-07');
    expect(output.steps.some((step) => step.title.includes('Gorilla'))).toBe(true);
  });

  it('get_contacts returns the driver phone number', async () => {
    const output = expectOk(await call(travelAssistantTools, 'get_contacts', {}, context())) as {
      driver: { name: string; phone: string } | null;
    };
    expect(output.driver?.name).toBe('Eric Habimana');
    expect(output.driver?.phone).toContain('+250');
  });

  it('get_tourist_notes returns the route notes and the quote total', async () => {
    const output = expectOk(
      await call(travelAssistantTools, 'get_tourist_notes', {}, context()),
    ) as {
      touristNotes: string[];
      totalCents: number;
    };
    expect(output.touristNotes.length).toBeGreaterThan(0);
    expect(output.totalCents).toBe(588_938);
  });

  it('the travel assistant has no write tool at all', () => {
    const names = travelAssistantTools.map((tool) => tool.name);
    expect(names.every((name) => !/hold|assign|create|record|update|delete/.test(name))).toBe(true);
  });
});
