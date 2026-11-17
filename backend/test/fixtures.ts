/**
 * Catalogue fixture.
 *
 * The seed files in `seed-data/data/` are owned by the lead and are still empty, so the tests
 * push their own catalogue through the real `POST /sync/snapshot` endpoint — which is exactly the
 * path the Peg uses. That keeps the tests independent of the seed content while exercising the
 * contract end to end.
 *
 * Every value respects the money rule (integer US cents) and the table schemas of `@safarios/shared`.
 */
import { newRawRef } from '@safarios/shared';
import { api, apiJson, syncHeaders } from './helpers';

const T0 = '2026-11-01T08:00:00.000Z';

function common(prefix: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ref: newRawRef(prefix),
    created_at: T0,
    updated_at: T0,
    source: 'seed',
    ...extra,
  };
}

export interface Catalogue {
  readonly locations: Record<string, unknown>[];
  readonly trajets: Record<string, unknown>[];
  readonly parks: Record<string, unknown>[];
  readonly permitTypes: Record<string, unknown>[];
  readonly permitInventory: Record<string, unknown>[];
  readonly activities: Record<string, unknown>[];
  readonly accommodations: Record<string, unknown>[];
  readonly vehicles: Record<string, unknown>[];
  readonly drivers: Record<string, unknown>[];
  readonly guides: Record<string, unknown>[];
  readonly settings: Record<string, unknown>[];
  /** Handy lookups for assertions. */
  readonly refs: {
    kigali: string;
    musanze: string;
    rubavu: string;
    goma: string;
    volcanoPark: string;
    gorillaActivity: string;
    volcanoLodge: string;
    kigaliTrajet: string;
    vehicle: string;
    vehicleBroken: string;
    driverFree: string;
    driverBusy: string;
    guide: string;
  };
}

/** Builds a small but complete Rwanda catalogue (Kigali, Musanze, Rubavu + a Goma non-route). */
export function buildCatalogue(): Catalogue {
  const kigali = common('loc', {
    name: 'Kigali',
    region: 'Kigali City',
    kind: 'city',
    lat: -1.9441,
    lng: 30.0619,
    description: 'Capital city.',
  });
  const musanze = common('loc', {
    name: 'Musanze',
    region: 'Northern',
    kind: 'city',
    lat: -1.4998,
    lng: 29.6347,
    description: 'Gateway to Volcanoes National Park.',
  });
  const rubavu = common('loc', {
    name: 'Rubavu',
    region: 'Western',
    kind: 'city',
    lat: -1.6795,
    lng: 29.2601,
    description: 'Lake Kivu north shore.',
  });
  const goma = common('loc', {
    name: 'Goma',
    region: 'DRC',
    kind: 'border',
    lat: -1.6771,
    lng: 29.2282,
    description: 'DRC border crossing.',
  });

  const kigaliToMusanze = common('tjt', {
    depart: 'Kigali',
    arrivee: 'Musanze',
    duree_minutes: 150,
    type_vehicule: '4x4',
    prix_usd: 12000,
    notes_touriste: null,
    actif: true,
    sur_devis: false,
  });
  const musanzeToRubavu = common('tjt', {
    depart: 'Musanze',
    arrivee: 'Rubavu',
    duree_minutes: 90,
    type_vehicule: '4x4',
    prix_usd: 8000,
    notes_touriste: null,
    actif: true,
    sur_devis: false,
  });
  const rubavuToKigali = common('tjt', {
    depart: 'Rubavu',
    arrivee: 'Kigali',
    duree_minutes: 300,
    type_vehicule: '4x4',
    prix_usd: 20000,
    notes_touriste: 'Long drive: water, breaks, motion sickness.',
    actif: true,
    sur_devis: false,
  });
  // Kigali → Goma is deliberately absent (prompt.md §8): the agent must refuse to invent a price.
  // Kigali → Goma sur devis (level 3) proves the `on_quote` branch is distinguished from missing.
  const kigaliToGoma = common('tjt', {
    depart: 'Kigali',
    arrivee: 'Goma',
    duree_minutes: 210,
    type_vehicule: '4x4',
    prix_usd: 0,
    notes_touriste: 'DRC visa and passport required, border crossing.',
    actif: true,
    sur_devis: true,
  });

  const volcanoPark = common('prk', {
    name: 'Volcanoes National Park',
    location_ref: musanze['ref'],
    entry_fee_usd: 15000,
    opening_hours: '06:00-18:00',
    status: 'open',
    closure_reason: null,
  });
  const gorillaPermit = common('pmt', {
    name: 'Gorilla trekking permit',
    park_ref: volcanoPark['ref'],
    price_usd_foreign: 150000,
    daily_quota: 4,
    min_age: 15,
    notes: 'Passport required at the gate.',
  });
  const gorillaActivity = common('act', {
    name: 'Gorilla trekking',
    park_ref: volcanoPark['ref'],
    location_ref: null,
    start_time: '07:00',
    duration_minutes: 240,
    price_usd_per_person: 0,
    permit_type_ref: gorillaPermit['ref'],
    requires_guide: true,
  });
  const canopyWalk = common('act', {
    name: 'Kivu boat trip',
    park_ref: null,
    location_ref: rubavu['ref'],
    start_time: '10:00',
    duration_minutes: 120,
    price_usd_per_person: 5000,
    permit_type_ref: null,
    requires_guide: false,
  });

  const volcanoLodge = common('acc', {
    name: 'Volcano View Lodge (demo)',
    location_ref: musanze['ref'],
    tier: 'mid',
    price_per_night_usd: 18000,
    rooms_total: 6,
    commission_pct: 10,
    contact_email: 'stay@volcanoview.example',
    contact_phone: '+250788000001',
  });
  const kivuLodge = common('acc', {
    name: 'Kivu Shore Lodge (demo)',
    location_ref: rubavu['ref'],
    tier: 'mid',
    price_per_night_usd: 14000,
    rooms_total: 4,
    commission_pct: 10,
    contact_email: 'stay@kivushore.example',
    contact_phone: '+250788000002',
  });

  const vehicle = common('veh', {
    plate: 'RAD 123 A',
    model: 'Toyota Land Cruiser',
    type: '4x4',
    seats: 7,
    status: 'available',
    notes: null,
  });
  const vehicleBroken = common('veh', {
    plate: 'RAD 456 B',
    model: 'Toyota Land Cruiser',
    type: '4x4',
    seats: 7,
    status: 'maintenance',
    notes: 'In the workshop.',
  });
  const driverFree = common('drv', {
    name: 'Jean Bosco',
    phone: '+250788111111',
    languages: 'English, French, Kinyarwanda',
    status: 'available',
    home_base: kigali['ref'],
  });
  const driverBusy = common('drv', {
    name: 'Aline Uwase',
    phone: '+250788222222',
    languages: 'English, Kinyarwanda',
    status: 'available',
    home_base: musanze['ref'],
  });
  const guide = common('gde', {
    name: 'Eric Habimana',
    phone: '+250788333333',
    languages: 'English, French',
    specialties: 'Gorillas, birds',
    parks_certified: 'Volcanoes National Park',
    daily_rate_usd: 6000,
    status: 'available',
  });

  const settings = [
    ['margin_pct', '15'],
    ['tax_pct', '18'],
    ['deposit_pct', '30'],
    ['auto_apply_low_risk_orders', 'true'],
    ['max_driving_minutes_per_day', '360'],
    ['early_trek_before', '08:00'],
    ['operator_name', 'Safari OS'],
    ['operator_phone', '+250788999999'],
    ['operator_email', 'hello@safarios.example'],
  ].map(([key, value]) => common('set', { key, value }));

  return {
    locations: [kigali, musanze, rubavu, goma],
    trajets: [kigaliToMusanze, musanzeToRubavu, rubavuToKigali, kigaliToGoma],
    parks: [volcanoPark],
    permitTypes: [gorillaPermit],
    permitInventory: [
      common('pin', {
        permit_type_ref: gorillaPermit['ref'],
        date: '2026-12-12',
        total: 4,
        held: 0,
        sold: 0,
      }),
    ],
    activities: [gorillaActivity, canopyWalk],
    accommodations: [volcanoLodge, kivuLodge],
    vehicles: [vehicle, vehicleBroken],
    drivers: [driverFree, driverBusy],
    guides: [guide],
    settings,
    refs: {
      kigali: String(kigali['ref']),
      musanze: String(musanze['ref']),
      rubavu: String(rubavu['ref']),
      goma: String(goma['ref']),
      volcanoPark: String(volcanoPark['ref']),
      gorillaActivity: String(gorillaActivity['ref']),
      volcanoLodge: String(volcanoLodge['ref']),
      kigaliTrajet: String(kigaliToMusanze['ref']),
      vehicle: String(vehicle['ref']),
      vehicleBroken: String(vehicleBroken['ref']),
      driverFree: String(driverFree['ref']),
      driverBusy: String(driverBusy['ref']),
      guide: String(guide['ref']),
    },
  };
}

/** The catalogue's own tables, alias → rows: exactly what `pushCatalogue` replaces. */
export function catalogueTables(catalogue: Catalogue): [string, Record<string, unknown>[]][] {
  return [
    ['locations', catalogue.locations],
    ['trajets', catalogue.trajets],
    ['parks', catalogue.parks],
    ['permit_types', catalogue.permitTypes],
    ['permit_inventory', catalogue.permitInventory],
    ['activities', catalogue.activities],
    ['accommodations', catalogue.accommodations],
    ['vehicles', catalogue.vehicles],
    ['drivers', catalogue.drivers],
    ['guides', catalogue.guides],
    ['settings', catalogue.settings],
  ];
}

/** Pushes the catalogue through `/sync/snapshot`, exactly like the Peg does. */
export async function pushCatalogue(catalogue: Catalogue): Promise<void> {
  for (const [table, rows] of catalogueTables(catalogue)) {
    const response = await api('/sync/snapshot', {
      method: 'POST',
      headers: syncHeaders(),
      json: { table, rows },
    });
    if (response.status !== 200) {
      throw new Error(
        `snapshot ${table} failed: ${String(response.status)} ${await response.text()}`,
      );
    }
  }
}

/** The row count of every catalogue table, as the API reports it. */
export async function catalogueCounts(): Promise<Record<string, number>> {
  const health = await apiJson<{ tables: { table: string; rows: number }[] }>('/health');
  const counts: Record<string, number> = {};
  for (const entry of health.body.tables) counts[entry.table] = entry.rows;
  return counts;
}

/** An `agent_orders` row the way a writer would create it. */
export function makeOrderRow(input: {
  agent?: string;
  runId?: string;
  tableAlias?: string;
  targetRef: string;
  patch?: Record<string, unknown>;
  risk?: 'low' | 'high';
  status?: string;
  op?: 'update' | 'delete';
}): Record<string, unknown> {
  return common('ord', {
    run_id: input.runId ?? newRawRef('run'),
    agent: input.agent ?? 'trip_monitor',
    op: input.op ?? 'update',
    table_alias: input.tableAlias ?? 'trips',
    target_ref: input.targetRef,
    patch_json: JSON.stringify(input.patch ?? { status: 'in_progress' }),
    reason: 'Flight delayed, shift the transfer.',
    risk: input.risk ?? 'low',
    status: input.status ?? 'pending',
    error: null,
    applied_at: null,
  });
}
