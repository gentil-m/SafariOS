/**
 * Demo-fixture validation (`seed-data/data/demo-scenario.json`).
 *
 * Separate from `validate.ts` because each incident has its own preconditions, and each
 * precondition deserves its own small function: the three incidents are the demo's plot, and a
 * wrong availability snapshot is the kind of bug that only shows up on stage.
 *
 * The three preconditions, straight from prompt.md §8 and §14:
 *  1. flight delayed 4 h → the originally assigned driver is no longer free, and exactly one
 *     other driver is;
 *  2. vehicle breakdown → a spare vehicle and a free driver exist;
 *  3. park closed by weather → a sensible alternative in the same area exists.
 */
import type { TableAlias } from '@safarios/shared';
import { type SeedIssue, scenarioError } from './issues';
import { auxiliaryFiles, DATA_DIR, readJson } from './seed-files';

/** `alias -> ref -> row`, built once by the validator. */
export type SeedIndex = ReadonlyMap<TableAlias, ReadonlyMap<string, Record<string, unknown>>>;

const FILE = 'demo-scenario.json';

interface BusySlot {
  readonly from: string;
  readonly to: string;
}

/** One driver's availability snapshot entry. */
interface AvailabilityEntry {
  readonly driver_ref: string;
  readonly status: string;
  readonly busy: readonly BusySlot[];
}

/** A section of `demo-scenario.json`, or `null` when it is missing or not an object. */
function sectionOf(root: Record<string, unknown>, name: string): Record<string, unknown> | null {
  const value = root[name];
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** True when `ref` is a row of `alias`. */
function exists(index: SeedIndex, alias: TableAlias, ref: unknown): boolean {
  return typeof ref === 'string' && index.get(alias)?.has(ref) === true;
}

/**
 * Drivers who are free at `when`: declared `available`, with no busy slot covering that
 * instant. This is the single place that turns the snapshot into the answer the Trip Monitor
 * must reach, so the validator and the tests cannot disagree about what "free" means.
 */
export function freeDriversAt(
  entries: readonly AvailabilityEntry[],
  when: number,
): readonly string[] {
  return entries
    .filter((entry) => entry.status === 'available')
    .filter(
      (entry) =>
        !entry.busy.some((slot) => when >= Date.parse(slot.from) && when <= Date.parse(slot.to)),
    )
    .map((entry) => entry.driver_ref);
}

/** True when `driverRef` has a busy slot covering `when`. */
function isBusyAt(entries: readonly AvailabilityEntry[], driverRef: string, when: number): boolean {
  const entry = entries.find((candidate) => candidate.driver_ref === driverRef);
  if (entry === undefined) return false;
  return entry.busy.some((slot) => when >= Date.parse(slot.from) && when <= Date.parse(slot.to));
}

/** Reads one busy slot, or `null` when it is malformed (reported by the caller). */
function readSlot(slot: unknown): BusySlot | null {
  if (slot === null || typeof slot !== 'object') return null;
  const from = (slot as Record<string, unknown>)['from'];
  const to = (slot as Record<string, unknown>)['to'];
  if (typeof from !== 'string' || typeof to !== 'string') return null;
  if (Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) return null;
  return { from, to };
}

/** Reads one availability entry, or `null` after reporting why it is unusable. */
function readEntry(
  raw: unknown,
  path: string,
  entryIndex: number,
  index: SeedIndex,
  issues: SeedIssue[],
): AvailabilityEntry | null {
  const at = (field: string): string => `${path}[${entryIndex}].${field}`;
  if (raw === null || typeof raw !== 'object') {
    issues.push(scenarioError(FILE, `${path}[${entryIndex}]`, 'must be an object'));
    return null;
  }
  const entry = raw as Record<string, unknown>;
  const driverRef = entry['driver_ref'];
  if (!exists(index, 'drivers', driverRef)) {
    issues.push(
      scenarioError(
        FILE,
        at('driver_ref'),
        'does not resolve to a drivers row',
        typeof driverRef === 'string' ? driverRef : null,
      ),
    );
    return null;
  }
  const ref = String(driverRef);
  const status = entry['status'];
  if (typeof status !== 'string') {
    issues.push(scenarioError(FILE, at('status'), 'must be a person status', ref));
    return null;
  }
  const busyRaw = entry['busy'];
  if (!Array.isArray(busyRaw)) {
    issues.push(scenarioError(FILE, at('busy'), 'must be an array of {from, to} slots', ref));
    return null;
  }
  const busy: BusySlot[] = [];
  for (const slot of busyRaw) {
    const read = readSlot(slot);
    if (read === null) {
      issues.push(scenarioError(FILE, path, 'a busy slot is not an ISO datetime range', ref));
      continue;
    }
    busy.push(read);
  }
  return { driver_ref: ref, status, busy };
}

/** Reads and shape-checks one availability array, reporting bad entries. */
function readAvailability(
  path: string,
  value: unknown,
  index: SeedIndex,
  issues: SeedIssue[],
): readonly AvailabilityEntry[] {
  if (!Array.isArray(value)) {
    issues.push(scenarioError(FILE, path, 'must be an array of driver availability entries'));
    return [];
  }
  const entries: AvailabilityEntry[] = [];
  for (const [entryIndex, raw] of value.entries()) {
    const entry = readEntry(raw, path, entryIndex, index, issues);
    if (entry !== null) entries.push(entry);
  }
  return entries;
}

/* ------------------------------------------------------------------------- */
/* The tourist                                                               */
/* ------------------------------------------------------------------------- */

function validateTourist(
  tourist: Record<string, unknown> | null,
  index: SeedIndex,
): readonly SeedIssue[] {
  if (tourist === null) return [scenarioError(FILE, 'tourist', 'section is missing')];
  const issues: SeedIssue[] = [];
  if (!exists(index, 'customers', tourist['customer_ref'])) {
    issues.push(scenarioError(FILE, 'tourist.customer_ref', 'does not resolve to a customer'));
  }
  if (!exists(index, 'trips', tourist['trip_ref'])) {
    issues.push(scenarioError(FILE, 'tourist.trip_ref', 'does not resolve to a trip'));
  }
  if (tourist['pax'] !== 2) {
    issues.push(scenarioError(FILE, 'tourist.pax', 'the demo tourist travels as 2 pax'));
  }
  if (tourist['days'] !== 6) {
    issues.push(scenarioError(FILE, 'tourist.days', 'the demo tourist books 6 days'));
  }

  const customer = index.get('customers')?.get(String(tourist['customer_ref']));
  if (!String(customer?.['name']).includes('Miller')) {
    issues.push(
      scenarioError(FILE, 'tourist.customer_ref', 'the demo tourist is Sarah & Tom Miller'),
    );
  }

  const trip = index.get('trips')?.get(String(tourist['trip_ref']));
  if (trip === undefined) return issues;

  if (trip['pax'] !== tourist['pax']) {
    issues.push(scenarioError(FILE, 'tourist.pax', `the trip stores pax ${String(trip['pax'])}`));
  }
  const start = trip['start_date'];
  const end = trip['end_date'];
  if (typeof start === 'string' && typeof end === 'string') {
    const days =
      (Date.parse(`${end}T00:00:00.000Z`) - Date.parse(`${start}T00:00:00.000Z`)) / 86_400_000 + 1;
    if (days !== tourist['days']) {
      issues.push(
        scenarioError(
          FILE,
          'tourist.days',
          `the trip spans ${days} day(s), the fixture says ${String(tourist['days'])}`,
        ),
      );
    }
  }
  if (trip['flight_number'] !== tourist['flight_number']) {
    issues.push(scenarioError(FILE, 'tourist.flight_number', 'must match trips.flight_number'));
  }
  if (trip['arrival_at'] !== tourist['arrival_at']) {
    issues.push(scenarioError(FILE, 'tourist.arrival_at', 'must match trips.arrival_at'));
  }
  return issues;
}

/* ------------------------------------------------------------------------- */
/* Incident 1 — flight delay                                                 */
/* ------------------------------------------------------------------------- */

function validateFlightDelay(
  delay: Record<string, unknown> | null,
  index: SeedIndex,
): readonly SeedIssue[] {
  if (delay === null) return [scenarioError(FILE, 'flight_delay', 'section is missing')];
  const issues: SeedIssue[] = [];

  if (delay['hours'] !== 4) {
    issues.push(scenarioError(FILE, 'flight_delay.hours', 'the demo delays the flight by 4 h'));
  }

  const original = delay['original_arrival_at'];
  const delayed = delay['delayed_arrival_at'];
  if (typeof original !== 'string' || typeof delayed !== 'string') {
    issues.push(
      scenarioError(
        FILE,
        'flight_delay',
        'original_arrival_at and delayed_arrival_at are required',
      ),
    );
    return issues;
  }
  const gap = (Date.parse(delayed) - Date.parse(original)) / 3_600_000;
  if (gap !== delay['hours']) {
    issues.push(
      scenarioError(
        FILE,
        'flight_delay.delayed_arrival_at',
        `is ${gap} h after the original arrival, but hours is ${String(delay['hours'])}`,
      ),
    );
  }

  const trip = index.get('trips')?.get(String(delay['trip_ref']));
  if (trip !== undefined && trip['arrival_at'] !== original) {
    issues.push(
      scenarioError(
        FILE,
        'flight_delay.original_arrival_at',
        'must equal trips.arrival_at of the demo trip',
      ),
    );
  }

  const assigned = delay['assigned_driver_ref'];
  if (!exists(index, 'drivers', assigned)) {
    issues.push(
      scenarioError(FILE, 'flight_delay.assigned_driver_ref', 'does not resolve to a driver'),
    );
    return issues;
  }
  const assignedRef = String(assigned);
  issues.push(...checkAssignedDriverOnTransfer(String(delay['trip_ref']), assignedRef, index));

  const entries = readAvailability(
    'flight_delay.driver_availability',
    delay['driver_availability'],
    index,
    issues,
  );
  if (entries.length === 0) return issues;

  // Precondition 1a: the delay is what makes the assigned driver unavailable.
  if (!isBusyAt(entries, assignedRef, Date.parse(delayed))) {
    issues.push(
      scenarioError(
        FILE,
        'flight_delay.driver_availability',
        'the assigned driver must be busy at the delayed arrival time (incident 1)',
        assignedRef,
      ),
    );
  }
  // Precondition 1b: exactly one other driver is free.
  const free = freeDriversAt(entries, Date.parse(delayed)).filter((ref) => ref !== assignedRef);
  if (free.length !== 1) {
    issues.push(
      scenarioError(
        FILE,
        'flight_delay.driver_availability',
        `exactly one other driver must be free at the delayed arrival time, found ${free.length}: ${free.join(', ') || 'none'}`,
      ),
    );
  }
  const stated = delay['expected'];
  if (stated !== null && typeof stated === 'object') {
    const refs = (stated as Record<string, unknown>)['free_driver_refs'];
    if (Array.isArray(refs) && refs.join(',') !== free.join(',')) {
      issues.push(
        scenarioError(
          FILE,
          'flight_delay.expected.free_driver_refs',
          `states ${refs.join(', ')} but the availability table yields ${free.join(', ')}`,
        ),
      );
    }
  }
  return issues;
}

/** The driver named as assigned must be the one on the trip's first transfer. */
function checkAssignedDriverOnTransfer(
  tripRef: unknown,
  assignedRef: string,
  index: SeedIndex,
): readonly SeedIssue[] {
  const steps = [...(index.get('trip_steps')?.values() ?? [])];
  const transfer = steps.find(
    (step) => step['trip_ref'] === tripRef && step['kind'] === 'transfer',
  );
  if (transfer === undefined) {
    return [
      scenarioError(FILE, 'flight_delay.trip_ref', 'the demo trip has no transfer step to delay'),
    ];
  }
  if (transfer['driver_ref'] !== assignedRef) {
    return [
      scenarioError(
        FILE,
        'flight_delay.assigned_driver_ref',
        `the trip's transfer uses ${String(transfer['driver_ref'])}, not this driver`,
        assignedRef,
      ),
    ];
  }
  return [];
}

/* ------------------------------------------------------------------------- */
/* Incident 2 — vehicle breakdown                                            */
/* ------------------------------------------------------------------------- */

function validateBreakdown(
  breakdown: Record<string, unknown> | null,
  index: SeedIndex,
): readonly SeedIssue[] {
  if (breakdown === null) return [scenarioError(FILE, 'vehicle_breakdown', 'section is missing')];
  const issues: SeedIssue[] = [];

  const broken = breakdown['vehicle_ref'];
  const spare = breakdown['spare_vehicle_ref'];
  if (!exists(index, 'vehicles', broken)) {
    issues.push(
      scenarioError(FILE, 'vehicle_breakdown.vehicle_ref', 'does not resolve to a vehicle'),
    );
  }
  if (!exists(index, 'vehicles', spare)) {
    issues.push(
      scenarioError(FILE, 'vehicle_breakdown.spare_vehicle_ref', 'does not resolve to a vehicle'),
    );
  }
  if (spare === broken) {
    issues.push(
      scenarioError(
        FILE,
        'vehicle_breakdown.spare_vehicle_ref',
        'the spare must be a different vehicle from the one that breaks',
      ),
    );
  }

  const brokenRow = typeof broken === 'string' ? index.get('vehicles')?.get(broken) : undefined;
  if (brokenRow !== undefined && brokenRow['status'] === 'maintenance') {
    issues.push(
      scenarioError(
        FILE,
        'vehicle_breakdown.vehicle_ref',
        'the vehicle that breaks down must be in service, not already in maintenance',
        String(broken),
      ),
    );
  }
  const spareRow = typeof spare === 'string' ? index.get('vehicles')?.get(spare) : undefined;
  if (spareRow !== undefined && spareRow['status'] !== 'available') {
    issues.push(
      scenarioError(
        FILE,
        'vehicle_breakdown.spare_vehicle_ref',
        'the spare vehicle must be in the available state (incident 2)',
        String(spare),
      ),
    );
  }

  issues.push(...checkSpareListed(breakdown['vehicle_availability'], spare));

  const freeDriver = breakdown['free_driver_ref'];
  if (!exists(index, 'drivers', freeDriver)) {
    issues.push(
      scenarioError(FILE, 'vehicle_breakdown.free_driver_ref', 'does not resolve to a driver'),
    );
    return issues;
  }

  const at = breakdown['breakdown_at'];
  if (typeof at !== 'string') {
    issues.push(scenarioError(FILE, 'vehicle_breakdown.breakdown_at', 'must be an ISO datetime'));
    return issues;
  }
  const entries = readAvailability(
    'vehicle_breakdown.driver_availability',
    breakdown['driver_availability'],
    index,
    issues,
  );
  if (entries.length === 0) return issues;

  const free = freeDriversAt(entries, Date.parse(at));
  if (!free.includes(String(freeDriver))) {
    issues.push(
      scenarioError(
        FILE,
        'vehicle_breakdown.free_driver_ref',
        `is not free at ${at} according to the availability table (free: ${free.join(', ') || 'none'})`,
        String(freeDriver),
      ),
    );
  }
  if (free.length !== 1) {
    issues.push(
      scenarioError(
        FILE,
        'vehicle_breakdown.driver_availability',
        `exactly one driver must be free at the breakdown time, found ${free.length}: ${free.join(', ')}`,
      ),
    );
  }
  return issues;
}

/** The vehicle availability table must list the spare as available. */
function checkSpareListed(value: unknown, spare: unknown): readonly SeedIssue[] {
  if (!Array.isArray(value)) {
    return [scenarioError(FILE, 'vehicle_breakdown.vehicle_availability', 'must be an array')];
  }
  const listed = value.find(
    (entry) =>
      entry !== null &&
      typeof entry === 'object' &&
      (entry as Record<string, unknown>)['vehicle_ref'] === spare,
  ) as Record<string, unknown> | undefined;
  if (listed === undefined) {
    return [
      scenarioError(FILE, 'vehicle_breakdown.vehicle_availability', 'must list the spare vehicle'),
    ];
  }
  if (listed['status'] !== 'available') {
    return [
      scenarioError(
        FILE,
        'vehicle_breakdown.vehicle_availability',
        'the spare vehicle must be available (incident 2 precondition)',
      ),
    ];
  }
  return [];
}

/* ------------------------------------------------------------------------- */
/* Incident 3 — park closed                                                  */
/* ------------------------------------------------------------------------- */

function validateParkClosure(
  closure: Record<string, unknown> | null,
  index: SeedIndex,
): readonly SeedIssue[] {
  if (closure === null) return [scenarioError(FILE, 'park_closure', 'section is missing')];
  const issues: SeedIssue[] = [];

  const park = closure['park_ref'];
  const closed = closure['closed_activity_ref'];
  const alternative = closure['alternative_activity_ref'];

  if (!exists(index, 'parks', park)) {
    issues.push(scenarioError(FILE, 'park_closure.park_ref', 'does not resolve to a park'));
  }
  if (!exists(index, 'activities', closed)) {
    issues.push(
      scenarioError(FILE, 'park_closure.closed_activity_ref', 'does not resolve to an activity'),
    );
  }
  if (!exists(index, 'activities', alternative)) {
    issues.push(
      scenarioError(
        FILE,
        'park_closure.alternative_activity_ref',
        'does not resolve to an activity',
      ),
    );
  }
  if (closed === alternative) {
    issues.push(
      scenarioError(
        FILE,
        'park_closure.alternative_activity_ref',
        'the alternative must differ from the closed activity',
      ),
    );
  }
  if (typeof closed !== 'string' || typeof alternative !== 'string') return issues;

  const closedRow = index.get('activities')?.get(closed);
  const alternativeRow = index.get('activities')?.get(alternative);
  if (closedRow !== undefined && closedRow['park_ref'] !== park) {
    issues.push(
      scenarioError(
        FILE,
        'park_closure.closed_activity_ref',
        'the closed activity must belong to the park being closed',
        closed,
      ),
    );
  }
  // Precondition 3: the alternative is in the same area, i.e. the same park.
  if (alternativeRow !== undefined && alternativeRow['park_ref'] !== park) {
    issues.push(
      scenarioError(
        FILE,
        'park_closure.alternative_activity_ref',
        'the alternative must be in the same area (same park_ref) as the closed activity',
        alternative,
      ),
    );
  }
  const used = [...(index.get('trip_steps')?.values() ?? [])].some(
    (step) => step['trip_ref'] === closure['trip_ref'] && step['activity_ref'] === closed,
  );
  if (!used) {
    issues.push(
      scenarioError(
        FILE,
        'park_closure.closed_activity_ref',
        'the demo trip has no step using this activity',
        closed,
      ),
    );
  }
  return issues;
}

/* ------------------------------------------------------------------------- */
/* Route not offered                                                         */
/* ------------------------------------------------------------------------- */

function validateRouteNotOffered(
  route: Record<string, unknown> | null,
  index: SeedIndex,
): readonly SeedIssue[] {
  if (route === null) return [scenarioError(FILE, 'route_not_offered', 'section is missing')];
  const issues: SeedIssue[] = [];
  const from = route['from'];
  const to = route['to'];
  if (!exists(index, 'locations', from) || !exists(index, 'locations', to)) {
    issues.push(scenarioError(FILE, 'route_not_offered', 'from/to must both be locations rows'));
    return issues;
  }
  const offered = [...(index.get('trajets')?.values() ?? [])].some(
    (trajet) => trajet['depart'] === from && trajet['arrivee'] === to,
  );
  if (offered) {
    issues.push(
      scenarioError(
        FILE,
        'route_not_offered',
        'a trajet prices this route, so the "route not offered" demo would not fire',
      ),
    );
  }
  return issues;
}

/* ------------------------------------------------------------------------- */
/* Entry point                                                               */
/* ------------------------------------------------------------------------- */

/** Validates the demo fixtures against the loaded tables. */
export function validateDemoScenario(
  index: SeedIndex,
  dir: string = DATA_DIR,
): readonly SeedIssue[] {
  const raw = readJson(auxiliaryFiles(dir).demoScenario);
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return [scenarioError(FILE, '(root)', 'must be a JSON object')];
  }
  const root = raw as Record<string, unknown>;
  return [
    ...validateTourist(sectionOf(root, 'tourist'), index),
    ...validateFlightDelay(sectionOf(root, 'flight_delay'), index),
    ...validateBreakdown(sectionOf(root, 'vehicle_breakdown'), index),
    ...validateParkClosure(sectionOf(root, 'park_closure'), index),
    ...validateRouteNotOffered(sectionOf(root, 'route_not_offered'), index),
  ];
}
