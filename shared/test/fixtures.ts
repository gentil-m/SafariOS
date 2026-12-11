/**
 * Deterministic fixtures: one representative row per Workpeg table.
 *
 * Refs are built from a fixed Crockford base32 suffix so tests are reproducible and a diff
 * never contains a freshly generated ULID.
 */

import { asCents, percentSchema } from '../src/money';
import type {
  AccommodationRow,
  ActivityRow,
  AgentLogRow,
  AgentOrderRow,
  BookingRow,
  ChannelMessageRow,
  CustomerRow,
  DriverRow,
  GuideRow,
  IncidentRow,
  InvoiceRow,
  LocationRow,
  ParkRow,
  PaymentRow,
  PermitInventoryRow,
  PermitTypeRow,
  QuoteRow,
  SettingsRow,
  TrajetRow,
  TripRow,
  TripStepRow,
  VehicleRow,
} from '../src/schema/tables';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Deterministic 26-character Crockford base32 body. */
export function ulidBody(seed: number): string {
  let value = seed;
  let out = '';
  for (let index = 0; index < 26; index += 1) {
    out = `${CROCKFORD[value % 32]}${out}`;
    value = Math.floor(value / 32);
  }
  return out;
}

let counter = 1;

/** Deterministic ref with an arbitrary 3-letter prefix. */
export function ref(prefix: string): string {
  const seed = counter;
  counter += 1;
  return `${prefix}_${ulidBody(seed)}`;
}

/** Resets the deterministic counter, so each test file starts from the same refs. */
export function resetRefs(): void {
  counter = 1;
}

export const NOW = '2026-12-11T05:00:00.000Z';

export function locationRow(): LocationRow {
  return {
    ref: ref('loc'),
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name: 'Musanze',
    region: 'Northern Province',
    kind: 'city',
    lat: -1.4998,
    lng: 29.6344,
    description: 'Gateway to Volcanoes National Park.',
  };
}

export function trajetRow(): TrajetRow {
  return {
    ref: ref('tjt'),
    created_at: NOW,
    updated_at: NOW,
    source: 'operator',
    depart: 'Kigali',
    arrivee: 'Musanze',
    duree_minutes: 150,
    type_vehicule: '4x4',
    prix_usd: asCents(18_000),
    notes_touriste: '2h30 drive: water and a break at Rulindo recommended.',
    actif: true,
    sur_devis: false,
  };
}

export function parkRow(): ParkRow {
  return {
    ref: ref('prk'),
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name: 'Volcanoes National Park',
    location_ref: ref('loc'),
    entry_fee_usd: asCents(1_500),
    opening_hours: '06:00-18:00',
    status: 'open',
    closure_reason: null,
  };
}

export function permitTypeRow(): PermitTypeRow {
  return {
    ref: ref('pmt'),
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name: 'Gorilla trekking permit',
    park_ref: ref('prk'),
    price_usd_foreign: asCents(150_000),
    daily_quota: 20,
    min_age: 15,
    notes: 'Passport required at the park entrance.',
  };
}

export function permitInventoryRow(): PermitInventoryRow {
  return {
    ref: ref('pin'),
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    permit_type_ref: ref('pmt'),
    date: '2026-12-12',
    total: 20,
    held: 2,
    sold: 5,
  };
}

export function activityRow(): ActivityRow {
  return {
    ref: ref('act'),
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name: 'Gorilla trekking',
    park_ref: ref('prk'),
    location_ref: null,
    start_time: '07:00',
    duration_minutes: 240,
    price_usd_per_person: asCents(150_000),
    permit_type_ref: ref('pmt'),
    requires_guide: true,
  };
}

export function accommodationRow(): AccommodationRow {
  return {
    ref: ref('acc'),
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name: 'Volcano View Lodge (demo)',
    location_ref: ref('loc'),
    tier: 'mid',
    price_per_night_usd: asCents(12_000),
    rooms_total: 8,
    commission_pct: percentSchema.parse(10),
    contact_email: 'reservations@volcanoview.example',
    contact_phone: '+250788000000',
  };
}

export function vehicleRow(): VehicleRow {
  return {
    ref: ref('veh'),
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    plate: 'RAD 123 A',
    model: 'Toyota Land Cruiser',
    type: '4x4',
    seats: 6,
    status: 'available',
    notes: null,
  };
}

export function driverRow(): DriverRow {
  return {
    ref: ref('drv'),
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name: 'Eric Nshimiyimana',
    phone: '+250788111222',
    languages: 'English, French, Kinyarwanda',
    status: 'available',
    home_base: ref('loc'),
  };
}

export function guideRow(): GuideRow {
  return {
    ref: ref('gde'),
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name: 'Claudine Uwase',
    phone: '+250788333444',
    languages: 'English, Kinyarwanda',
    specialties: 'Gorillas, birds',
    parks_certified: 'Volcanoes',
    daily_rate_usd: asCents(5_000),
    status: 'available',
  };
}

export function customerRow(): CustomerRow {
  return {
    ref: ref('cus'),
    created_at: NOW,
    updated_at: NOW,
    source: 'tourist',
    name: 'Sarah Miller',
    email: 'sarah.miller@example.com',
    phone: '+14155550100',
    country: 'USA',
    preferences: 'Window seats, vegetarian meals.',
    notes: null,
    first_source: 'web',
  };
}

export function tripRow(): TripRow {
  return {
    ref: ref('trp'),
    created_at: NOW,
    updated_at: NOW,
    source: 'agent',
    customer_ref: ref('cus') as TripRow['customer_ref'],
    title: 'Gorillas + Lake Kivu',
    status: 'quoted',
    start_date: '2026-12-12',
    end_date: '2026-12-17',
    pax: 2,
    budget_usd: asCents(400_000),
    channel: 'web',
    request_text: '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000.',
    itinerary_json: null,
    current_quote_ref: null,
    flight_number: 'KL 0547',
    arrival_at: '2026-12-12T04:30:00.000Z',
  };
}

export function tripStepRow(): TripStepRow {
  return {
    ref: ref('stp'),
    created_at: NOW,
    updated_at: NOW,
    source: 'agent',
    trip_ref: ref('trp') as TripStepRow['trip_ref'],
    day: 1,
    seq: 1,
    kind: 'transfer',
    start_at: '2026-12-12T06:00:00.000Z',
    end_at: '2026-12-12T08:30:00.000Z',
    trajet_ref: ref('tjt'),
    activity_ref: null,
    accommodation_ref: null,
    vehicle_ref: ref('veh'),
    driver_ref: ref('drv'),
    guide_ref: null,
    rooms: null,
    status: 'planned',
  };
}

export function quoteRow(): QuoteRow {
  return {
    ref: ref('quo'),
    created_at: NOW,
    updated_at: NOW,
    source: 'agent',
    trip_ref: ref('trp') as QuoteRow['trip_ref'],
    version: 1,
    lines_json: JSON.stringify([
      { kind: 'transfer', label: 'Kigali → Musanze', partnerCostCents: 18_000 },
    ]),
    subtotal_usd: asCents(18_000),
    margin_usd: asCents(2_700),
    tax_usd: asCents(3_726),
    total_usd: asCents(24_426),
    deposit_usd: asCents(7_328),
    tourist_notes_json: JSON.stringify(['2h30 drive: water and a break at Rulindo recommended.']),
    explanation: 'Two travellers, one 4x4, one gorilla permit.',
    status: 'sent',
  };
}

export function bookingRow(): BookingRow {
  return {
    ref: ref('bkg'),
    created_at: NOW,
    updated_at: NOW,
    source: 'agent',
    trip_ref: ref('trp') as BookingRow['trip_ref'],
    kind: 'room',
    resource_ref: ref('acc'),
    date_from: '2026-12-12',
    date_to: '2026-12-13',
    qty: 1,
    status: 'held',
    partner_cost_usd: asCents(12_000),
    commission_usd: asCents(1_200),
  };
}

export function invoiceRow(): InvoiceRow {
  return {
    ref: ref('inv'),
    created_at: NOW,
    updated_at: NOW,
    source: 'agent',
    trip_ref: ref('trp') as InvoiceRow['trip_ref'],
    quote_ref: ref('quo') as InvoiceRow['quote_ref'],
    number: 'INV-2026-0001',
    amount_usd: asCents(7_328),
    due_date: '2026-12-05',
    status: 'issued',
  };
}

export function paymentRow(): PaymentRow {
  return {
    ref: ref('pay'),
    created_at: NOW,
    updated_at: NOW,
    source: 'tourist',
    trip_ref: ref('trp') as PaymentRow['trip_ref'],
    invoice_ref: ref('inv') as PaymentRow['invoice_ref'],
    amount_usd: asCents(7_328),
    method: 'momo',
    provider: 'simulator',
    provider_tx_ref: 'SIM-0001',
    status: 'succeeded',
  };
}

export function channelMessageRow(): ChannelMessageRow {
  return {
    ref: ref('msg'),
    created_at: NOW,
    updated_at: NOW,
    source: 'system',
    channel: 'whatsapp',
    sender: '+250788999888',
    body: 'Hello, do you have a 3-day Safari OS Travel for two?',
    received_at: NOW,
    trip_ref: null,
    processed: false,
  };
}

export function incidentRow(): IncidentRow {
  return {
    ref: ref('inc'),
    created_at: NOW,
    updated_at: NOW,
    source: 'system',
    trip_ref: ref('trp') as IncidentRow['trip_ref'],
    type: 'flight_delay',
    payload_json: JSON.stringify({ hours: 4, flightNumber: 'KL 0547' }),
    status: 'open',
    resolution_summary: null,
  };
}

export function agentOrderRow(): AgentOrderRow {
  return {
    ref: ref('ord'),
    created_at: NOW,
    updated_at: NOW,
    source: 'agent',
    run_id: ref('run') as AgentOrderRow['run_id'],
    agent: 'trip_monitor',
    op: 'update',
    table_alias: 'trip_steps',
    target_ref: ref('stp'),
    patch_json: JSON.stringify({ start_at: '2026-12-12T10:00:00.000Z', status: 'confirmed' }),
    reason: 'Flight delayed 4 hours, transfer shifted.',
    risk: 'low',
    status: 'pending',
    error: null,
    applied_at: null,
  };
}

export function agentLogRow(): AgentLogRow {
  return {
    ref: ref('log'),
    created_at: NOW,
    updated_at: NOW,
    source: 'agent',
    run_id: ref('run') as AgentLogRow['run_id'],
    agent: 'planner',
    tool: 'get_trajet',
    input_json: JSON.stringify({ from: 'Kigali', to: 'Musanze' }),
    output_json: JSON.stringify({ offered: true, durationMinutes: 150 }),
    status: 'ok',
    duration_ms: 12,
    ts: NOW,
  };
}

export function settingsRow(): SettingsRow {
  return {
    ref: ref('set'),
    created_at: NOW,
    updated_at: NOW,
    source: 'operator',
    key: 'margin_pct',
    value: '15',
  };
}

/** Every representative row, keyed by table alias — the round-trip test walks this map. */
export const FIXTURE_ROWS = {
  locations: locationRow,
  trajets: trajetRow,
  parks: parkRow,
  permit_types: permitTypeRow,
  permit_inventory: permitInventoryRow,
  activities: activityRow,
  accommodations: accommodationRow,
  vehicles: vehicleRow,
  drivers: driverRow,
  guides: guideRow,
  customers: customerRow,
  trips: tripRow,
  trip_steps: tripStepRow,
  quotes: quoteRow,
  bookings: bookingRow,
  invoices: invoiceRow,
  payments: paymentRow,
  channel_messages: channelMessageRow,
  incidents: incidentRow,
  agent_orders: agentOrderRow,
  agent_logs: agentLogRow,
  settings: settingsRow,
} as const;
