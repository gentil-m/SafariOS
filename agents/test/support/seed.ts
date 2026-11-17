/**
 * Loads the real `seed-data/data/*.json` into a test harness.
 *
 * The demo scenario must run against the **real** seed (prompt.md §14), not a hand-written fixture:
 * that is how a schema drift between the contract, the seed and the agents is caught before the
 * demo. The files are read with `node:fs` here — in `test/` only — because `src/` must stay free of
 * Node APIs (it runs in a Worker).
 */
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TableAlias } from '@safarios/shared';
import { type AgentTemplate, parseTemplates } from '../../src/domain/templates';
import type { AgentContext } from '../../src/ports';
import {
  createFixedClock,
  createMemReplica,
  createMemWriter,
  createRecordingEventBus,
  type MemReplica,
  type MemWriter,
  silentLogger,
} from './memory';

const here = dirname(fileURLToPath(import.meta.url));
export const SEED_DIR = resolve(here, '../../../seed-data/data');

/** Reads and parses one seed file. Throws when it is missing or not JSON. */
export function readSeed<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(join(SEED_DIR, `${name}.json`), 'utf8')) as T;
}

/** Tables the agents read, in the order they are loaded. */
const SEED_TABLES: readonly TableAlias[] = [
  'locations',
  'trajets',
  'parks',
  'permit_types',
  'permit_inventory',
  'activities',
  'accommodations',
  'vehicles',
  'drivers',
  'guides',
  'customers',
  'trips',
  'trip_steps',
  'quotes',
  'bookings',
  'invoices',
  'payments',
  'channel_messages',
  'incidents',
  'agent_orders',
  'settings',
];

export interface SeedWorld {
  readonly replica: MemReplica;
  readonly writer: MemWriter;
  readonly templates: readonly AgentTemplate[];
  readonly context: AgentContext;
  /** The demo scenario fixture (`demo-scenario.json`). */
  readonly scenario: DemoScenario;
}

/** The parts of `demo-scenario.json` the tests use. */
export interface DemoScenario {
  readonly tourist: {
    readonly customer_ref: string;
    readonly trip_ref: string;
    readonly pax: number;
    readonly days: number;
    readonly stated_budget_usd: number;
    readonly agreed_budget_usd: number;
    readonly agreed_total_usd: number;
    readonly template_name: string;
    readonly flight_number: string;
    readonly arrival_at: string;
  };
  readonly flight_delay: {
    readonly hours: number;
    readonly trip_ref: string;
    readonly original_arrival_at: string;
    readonly delayed_arrival_at: string;
    readonly assigned_driver_ref: string;
    readonly assigned_vehicle_ref: string;
    readonly affected_step_ref: string;
    readonly driver_availability: readonly {
      readonly driver_ref: string;
      readonly name: string;
      readonly status: string;
      readonly busy: readonly {
        readonly from: string;
        readonly to: string;
        readonly note: string;
      }[];
    }[];
    readonly expected: {
      readonly free_driver_refs: readonly string[];
      readonly free_driver_count: number;
    };
  };
  readonly vehicle_breakdown: {
    readonly trip_ref: string;
    readonly vehicle_ref: string;
    readonly breakdown_at: string;
    readonly spare_vehicle_ref: string;
    readonly free_driver_ref: string;
    readonly affected_step_refs: readonly string[];
    readonly vehicle_availability: readonly {
      readonly vehicle_ref: string;
      readonly status: string;
      readonly note: string;
    }[];
    readonly driver_availability: readonly {
      readonly driver_ref: string;
      readonly name: string;
      readonly status: string;
      readonly busy: readonly {
        readonly from: string;
        readonly to: string;
        readonly note: string;
      }[];
    }[];
    readonly expected: {
      readonly spare_vehicle_available: boolean;
      readonly free_driver_refs: readonly string[];
      readonly free_driver_count: number;
    };
  };
  readonly park_closure: {
    readonly trip_ref: string;
    readonly park_ref: string;
    readonly date: string;
    readonly reason: string;
    readonly closed_activity_ref: string;
    readonly alternative_activity_ref: string;
    readonly alternative_location_ref: string;
    readonly price_difference_usd: number;
    readonly expected: {
      readonly alternative_in_same_area: boolean;
      readonly alternative_price_usd: number;
      readonly closed_price_usd: number;
    };
  };
  readonly route_not_offered: {
    readonly from: string;
    readonly to: string;
    readonly from_name: string;
    readonly to_name: string;
    readonly vehicle_type: '4x4' | 'minibus';
  };
}

/** Demo start instant: 17 Nov 2026 09:00 Kigali (07:00 UTC), as the demo reset assumes. */
export const DEMO_NOW = '2026-11-17T07:00:00.000Z';

/** Loads the real seed into an in-memory replica plus an `AgentContext`. */
export function loadSeedWorld(options: { readonly now?: string } = {}): SeedWorld {
  const seed: Partial<Record<TableAlias, unknown>> = {};
  for (const table of SEED_TABLES) {
    seed[table] = readSeed(table);
  }
  const replica = createMemReplica(seed);
  // The writer mirrors its writes into the replica, which is what prompt.md §4 requires (an agent
  // must see its own writes immediately). Without it a second run of the same agent would not see
  // the holds the first run created, and no idempotency test would mean anything.
  const writer = createMemWriter({ mirrorTo: replica });
  const templates = parseTemplates(readSeed('templates'));
  const context: AgentContext = {
    runId: 'run_01M3TC5HZ80000000000000001',
    tripRef: null,
    replica,
    writer,
    events: createRecordingEventBus(),
    clock: createFixedClock(options.now ?? DEMO_NOW),
    logger: silentLogger,
    room: 'operator',
    templates,
  };
  return { replica, writer, templates, context, scenario: readSeed<DemoScenario>('demo-scenario') };
}

/** A context pointed at one trip, sharing the world's replica and writer. */
export function tripContext(
  world: SeedWorld,
  tripRef: string,
  runId = 'run_01M3TC5HZ80000000000000002',
): AgentContext {
  return { ...world.context, tripRef, runId, room: `trip:${tripRef}` };
}
