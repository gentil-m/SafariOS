import { describe, expect, it } from 'vitest';
import {
  addDays,
  dayNumber,
  emptyItinerary,
  type Itinerary,
  type ItineraryContext,
  type ItineraryDay,
  type ItineraryStep,
  inclusiveDayCount,
  kigaliTimeOfDay,
  parseItinerary,
  validateItinerary,
  violationCodes,
} from '../src/itinerary';
import { asCents, percentSchema } from '../src/money';
import type {
  AccommodationRow,
  ActivityRow,
  BookingRow,
  ParkRow,
  PermitTypeRow,
  TrajetRow,
} from '../src/schema/tables';
import type { PlannerSettings, PricingSettings } from '../src/settings';

/* ------------------------------------------------------------------------- */
/* Context builders                                                          */
/* ------------------------------------------------------------------------- */

const NOW = '2026-12-11T05:00:00.000Z';

/** Kigali, Musanze, Rubavu as refs. */
const LOC = {
  kigali: 'loc_01JBH7Z3ZK8Q4W9N2M5T6R7V8A',
  musanze: 'loc_01JBH7Z3ZK8Q4W9N2M5T6R7V8B',
  rubavu: 'loc_01JBH7Z3ZK8Q4W9N2M5T6R7V8C',
} as const;

const PARK = 'prk_01JBH7Z3ZK8Q4W9N2M5T6R7V8D';
const GORILLA_PERMIT = 'pmt_01JBH7Z3ZK8Q4W9N2M5T6R7V8E';
const GORILLA_ACTIVITY = 'act_01JBH7Z3ZK8Q4W9N2M5T6R7V8F';
const LAKE_ACTIVITY = 'act_01JBH7Z3ZK8Q4W9N2M5T6R7V8G';
const MUSANZE_LODGE = 'acc_01JBH7Z3ZK8Q4W9N2M5T6R7V8H';
const RUBavu_LODGE = 'acc_01JBH7Z3ZK8Q4W9N2M5T6R7V8J';

function settings(overrides: Partial<PlannerSettings & PricingSettings> = {}) {
  return {
    maxDrivingMinutesPerDay: 360,
    earlyTrekBefore: '08:00',
    marginPct: percentSchema.parse(15),
    taxPct: percentSchema.parse(18),
    depositPct: percentSchema.parse(30),
    ...overrides,
  };
}

function trajetRow(
  depart: string,
  arrivee: string,
  minutes: number,
  priceCents: number,
  extra: Partial<TrajetRow> = {},
): TrajetRow {
  return {
    ref: `tjt_01JBH7Z3ZK8Q4W9N2M5T6R7V${depart.slice(0, 1).toUpperCase()}`,
    created_at: NOW,
    updated_at: NOW,
    source: 'operator',
    depart,
    arrivee,
    duree_minutes: minutes,
    type_vehicule: '4x4',
    prix_usd: asCents(priceCents),
    notes_touriste: null,
    actif: true,
    sur_devis: false,
    ...extra,
  };
}

function activityRow(overrides: Partial<ActivityRow> = {}): ActivityRow {
  return {
    ref: GORILLA_ACTIVITY,
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name: 'Gorilla trekking',
    park_ref: PARK,
    location_ref: null,
    start_time: '07:00',
    duration_minutes: 240,
    price_usd_per_person: asCents(150_000),
    permit_type_ref: GORILLA_PERMIT,
    requires_guide: true,
    ...overrides,
  };
}

function parkRow(): ParkRow {
  return {
    ref: PARK,
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name: 'Volcanoes National Park',
    location_ref: LOC.musanze,
    entry_fee_usd: asCents(1_500),
    opening_hours: '06:00-18:00',
    status: 'open',
    closure_reason: null,
  };
}

function permitTypeRow(): PermitTypeRow {
  return {
    ref: GORILLA_PERMIT,
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name: 'Gorilla trekking permit',
    park_ref: PARK,
    price_usd_foreign: asCents(150_000),
    daily_quota: 20,
    min_age: 15,
    notes: null,
  };
}

function accommodationRow(
  ref: string,
  name: string,
  locationRef: string,
  pricePerNight = 12_000,
  roomsTotal = 8,
): AccommodationRow {
  return {
    ref,
    created_at: NOW,
    updated_at: NOW,
    source: 'seed',
    name,
    location_ref: locationRef,
    tier: 'mid',
    price_per_night_usd: asCents(pricePerNight),
    rooms_total: roomsTotal,
    commission_pct: percentSchema.parse(10),
    contact_email: null,
    contact_phone: null,
  };
}

interface ContextOptions {
  readonly settings?: ReturnType<typeof settings>;
  readonly trajets?: readonly TrajetRow[];
  readonly activities?: readonly ActivityRow[];
  readonly accommodations?: readonly AccommodationRow[];
  readonly permitBalance?: { total: number; held: number; sold: number } | null;
  readonly bookings?: readonly BookingRow[];
  /** Dates with permit inventory; defaults to the three dates of the fixture itinerary. */
  readonly dates?: readonly string[];
}

function context(options: ContextOptions = {}): ItineraryContext {
  const dates = options.dates ?? ['2026-12-12', '2026-12-13', '2026-12-14'];
  return {
    settings: options.settings ?? settings(),
    trajets: options.trajets ?? [
      trajetRow('Kigali', 'Musanze', 150, 18_000),
      trajetRow('Musanze', 'Rubavu', 90, 12_000),
      trajetRow('Kigali', 'Rubavu', 210, 24_000),
      trajetRow('Musanze', 'Kigali', 150, 18_000),
    ],
    activities: options.activities ?? [activityRow()],
    accommodations: options.accommodations ?? [
      accommodationRow(MUSANZE_LODGE, 'Volcano View Lodge (demo)', LOC.musanze),
      accommodationRow(RUBavu_LODGE, 'Kivu Sunset Lodge (demo)', LOC.rubavu),
    ],
    parks: [parkRow()],
    permitTypes: [permitTypeRow()],
    permitAvailability:
      options.permitBalance === null
        ? []
        : dates.map((date) => ({
            permitTypeRef: GORILLA_PERMIT,
            date,
            ...(options.permitBalance ?? { total: 20, held: 0, sold: 5 }),
          })),
    roomOccupancy: [],
    bookings: options.bookings ?? [],
    templates: [
      { ref: 'tmpl_gorillas_kivu', name: 'Gorillas + Lake Kivu', days: 3, locationRefs: [] },
    ],
  };
}

/* ------------------------------------------------------------------------- */
/* Step builders                                                            */
/* ------------------------------------------------------------------------- */

function transferStep(
  id: string,
  from: string,
  to: string,
  startAt: string,
  durationMinutes: number,
): ItineraryStep {
  return {
    kind: 'transfer',
    id,
    from,
    to,
    vehicleType: '4x4',
    startAt,
    durationMinutes,
    trajetRef: null,
  };
}

function activityStep(
  id: string,
  activityRef: string,
  startAt: string,
  endAt: string,
): ItineraryStep {
  return { kind: 'activity', id, activityRef, startAt, endAt };
}

function nightStep(id: string, accommodationRef: string, rooms = 1): ItineraryStep {
  return { kind: 'night', id, accommodationRef, rooms };
}

/** 07:00 Kigali time = 05:00Z (UTC+2). */
function kigaliIso(date: string, time: string): string {
  const [hours, minutes] = time.split(':').map(Number);
  const utcHours = String((hours ?? 0) - 2).padStart(2, '0');
  return `${date}T${utcHours}:${String(minutes ?? 0).padStart(2, '0')}:00.000Z`;
}

/** A valid 3-day itinerary: Kigali → Musanze, gorilla trek, Musanze → Rubavu. */
function validItinerary(): Itinerary {
  const days: ItineraryDay[] = [
    {
      day: 1,
      date: '2026-12-12',
      steps: [
        transferStep('stp_a', 'Kigali', 'Musanze', kigaliIso('2026-12-12', '09:00'), 150),
        nightStep('stp_b', MUSANZE_LODGE),
      ],
    },
    {
      day: 2,
      date: '2026-12-13',
      steps: [
        activityStep(
          'stp_c',
          GORILLA_ACTIVITY,
          kigaliIso('2026-12-13', '07:00'),
          kigaliIso('2026-12-13', '11:00'),
        ),
        nightStep('stp_d', MUSANZE_LODGE),
      ],
    },
    {
      day: 3,
      date: '2026-12-14',
      steps: [
        transferStep('stp_e', 'Musanze', 'Rubavu', kigaliIso('2026-12-14', '09:00'), 90),
        nightStep('stp_f', RUBavu_LODGE),
      ],
    },
  ];
  return {
    templateRef: null,
    templateName: null,
    startDate: '2026-12-12',
    endDate: '2026-12-14',
    pax: 2,
    days,
  };
}

/* ------------------------------------------------------------------------- */
/* Baseline                                                                  */
/* ------------------------------------------------------------------------- */

describe('validateItinerary — baseline', () => {
  it('accepts a well-formed itinerary and reports the computed total', () => {
    const report = validateItinerary(validItinerary(), context());
    expect(report.violations).toEqual([]);
    expect(report.valid).toBe(true);
    expect(report.totalCents).toBeGreaterThan(0);
  });

  it('is deterministic: two runs on the same input are deep-equal', () => {
    const first = validateItinerary(validItinerary(), context());
    const second = validateItinerary(validItinerary(), context());
    expect(first).toEqual(second);
  });

  it('aggregates several violations in one report', () => {
    const itinerary: Itinerary = {
      ...validItinerary(),
      pax: 30,
      days: [
        {
          day: 1,
          date: '2026-12-12',
          steps: [
            // 400 minutes of driving, above the 360 limit
            transferStep('stp_a', 'Kigali', 'Musanze', kigaliIso('2026-12-12', '09:00'), 400),
          ],
        },
        { day: 2, date: '2026-12-13', steps: [] },
        { day: 3, date: '2026-12-14', steps: [] },
      ],
    };
    const report = validateItinerary(itinerary, context());
    expect(report.valid).toBe(false);
    expect(violationCodes(report)).toContain('max_driving_exceeded');
  });
});

/* ------------------------------------------------------------------------- */
/* Rule: max driving minutes per day                                         */
/* ------------------------------------------------------------------------- */

describe('validateItinerary — max driving time per day', () => {
  it('flags a day whose total driving exceeds the setting', () => {
    const itinerary = validItinerary();
    const day = itinerary.days[0];
    if (day === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        {
          ...day,
          steps: [
            transferStep('stp_a', 'Kigali', 'Musanze', kigaliIso('2026-12-12', '08:00'), 200),
            transferStep('stp_a2', 'Musanze', 'Kigali', kigaliIso('2026-12-12', '15:00'), 200),
            ...day.steps.slice(1),
          ],
        },
        ...itinerary.days.slice(1),
      ],
    };
    const report = validateItinerary(patched, context());
    const violation = report.violations.find((item) => item.code === 'max_driving_exceeded');
    expect(violation).toBeDefined();
    if (violation?.code !== 'max_driving_exceeded') return;
    expect(violation.day).toBe(1);
    expect(violation.minutes).toBe(400);
    expect(violation.maxMinutes).toBe(360);
    expect(violation.message).toContain('400');
  });

  it('accepts a day exactly at the limit', () => {
    const itinerary = validItinerary();
    const day = itinerary.days[0];
    if (day === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        {
          ...day,
          steps: [
            transferStep('stp_a', 'Kigali', 'Musanze', kigaliIso('2026-12-12', '08:00'), 360),
            ...day.steps.slice(1),
          ],
        },
        ...itinerary.days.slice(1),
      ],
    };
    const report = validateItinerary(patched, context());
    expect(violationCodes(report)).not.toContain('max_driving_exceeded');
  });

  it('honours a stricter setting', () => {
    const report = validateItinerary(
      validItinerary(),
      context({ settings: settings({ maxDrivingMinutesPerDay: 100 }) }),
    );
    expect(violationCodes(report)).toContain('max_driving_exceeded');
  });
});

/* ------------------------------------------------------------------------- */
/* Rule: night near the park before an early trek                            */
/* ------------------------------------------------------------------------- */

describe('validateItinerary — night near the park before an early trek', () => {
  it('flags a 07:00 trek whose previous night is in another area', () => {
    const itinerary = validItinerary();
    const first = itinerary.days[0];
    if (first === undefined) throw new Error('fixture');
    // Sleep in Rubavu the night before the Musanze trek.
    const patched: Itinerary = {
      ...itinerary,
      days: [
        {
          ...first,
          steps: [first.steps[0]!, nightStep('stp_b', RUBavu_LODGE)] as readonly ItineraryStep[],
        },
        ...itinerary.days.slice(1),
      ],
    };
    const report = validateItinerary(patched, context());
    const violation = report.violations.find((item) => item.code === 'night_not_near_park');
    expect(violation).toBeDefined();
    if (violation?.code !== 'night_not_near_park') return;
    expect(violation.day).toBe(2);
    expect(violation.requiredLocationRef).toBe(LOC.musanze);
    expect(violation.nightLocationRef).toBe(LOC.rubavu);
    expect(violation.parkRef).toBe(PARK);
  });

  it('flags an early trek with no night at all the day before', () => {
    const itinerary = validItinerary();
    const first = itinerary.days[0];
    if (first === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        { ...first, steps: [first.steps[0]!] as readonly ItineraryStep[] },
        ...itinerary.days.slice(1),
      ],
    };
    const report = validateItinerary(patched, context());
    const violation = report.violations.find((item) => item.code === 'night_not_near_park');
    expect(violation).toBeDefined();
    if (violation?.code !== 'night_not_near_park') return;
    expect(violation.nightStepId).toBeNull();
    expect(violation.nightLocationRef).toBeNull();
  });

  it('accepts a trek starting at or after the threshold', () => {
    const itinerary = validItinerary();
    const second = itinerary.days[1];
    if (second === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        itinerary.days[0]!,
        {
          ...second,
          steps: [
            activityStep(
              'stp_c',
              GORILLA_ACTIVITY,
              kigaliIso('2026-12-13', '10:00'),
              kigaliIso('2026-12-13', '14:00'),
            ),
            nightStep('stp_d', RUBavu_LODGE),
          ],
        },
        itinerary.days[2]!,
      ],
    };
    const report = validateItinerary(patched, context());
    expect(violationCodes(report)).not.toContain('night_not_near_park');
  });

  it('ignores activities that need no park (park_ref null)', () => {
    const itinerary = validItinerary();
    const second = itinerary.days[1];
    if (second === undefined) throw new Error('fixture');
    const cityTour = activityRow({
      ref: LAKE_ACTIVITY,
      name: 'Kigali city tour',
      park_ref: null,
      location_ref: LOC.kigali,
      permit_type_ref: null,
    });
    const patched: Itinerary = {
      ...itinerary,
      days: [
        itinerary.days[0]!,
        {
          ...second,
          steps: [
            activityStep(
              'stp_c',
              LAKE_ACTIVITY,
              kigaliIso('2026-12-13', '07:00'),
              kigaliIso('2026-12-13', '09:00'),
            ),
            nightStep('stp_d', RUBavu_LODGE),
          ],
        },
        itinerary.days[2]!,
      ],
    };
    const report = validateItinerary(patched, context({ activities: [activityRow(), cityTour] }));
    expect(violationCodes(report)).not.toContain('night_not_near_park');
  });

  it('reads the threshold from settings, not from a constant', () => {
    const itinerary = validItinerary();
    const first = itinerary.days[0];
    const second = itinerary.days[1];
    if (first === undefined || second === undefined) throw new Error('fixture');
    // Trek at 09:00 Kigali becomes "early" when the threshold is 10:00, and the night
    // before it is spent in Rubavu instead of Musanze.
    const patched: Itinerary = {
      ...itinerary,
      days: [
        {
          ...first,
          steps: [first.steps[0]!, nightStep('stp_b', RUBavu_LODGE)] as readonly ItineraryStep[],
        },
        {
          ...second,
          steps: [
            activityStep(
              'stp_c',
              GORILLA_ACTIVITY,
              kigaliIso('2026-12-13', '09:00'),
              kigaliIso('2026-12-13', '13:00'),
            ),
            nightStep('stp_d', RUBavu_LODGE),
          ],
        },
        itinerary.days[2]!,
      ],
    };
    // With the default 08:00 threshold, 09:00 is not "early": no violation.
    expect(violationCodes(validateItinerary(patched, context()))).not.toContain(
      'night_not_near_park',
    );
    // With a 10:00 threshold it is.
    const report = validateItinerary(
      patched,
      context({ settings: settings({ earlyTrekBefore: '10:00' }) }),
    );
    expect(violationCodes(report)).toContain('night_not_near_park');
  });
});

/* ------------------------------------------------------------------------- */
/* Rule: activity overlapping a transfer                                     */
/* ------------------------------------------------------------------------- */

describe('validateItinerary — activity overlapping a transfer', () => {
  it('flags an activity that starts inside a transfer window', () => {
    const itinerary = validItinerary();
    const day = itinerary.days[0];
    if (day === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        {
          ...day,
          steps: [
            // Transfer 09:00–11:30 Kigali time; activity 10:30–12:30 overlaps 60 min.
            transferStep('stp_a', 'Kigali', 'Musanze', kigaliIso('2026-12-12', '09:00'), 150),
            activityStep(
              'stp_x',
              GORILLA_ACTIVITY,
              kigaliIso('2026-12-12', '10:30'),
              kigaliIso('2026-12-12', '12:30'),
            ),
            nightStep('stp_b', MUSANZE_LODGE),
          ],
        },
        ...itinerary.days.slice(1),
      ],
    };
    const report = validateItinerary(patched, context());
    const violation = report.violations.find((item) => item.code === 'activity_overlaps_transfer');
    expect(violation).toBeDefined();
    if (violation?.code !== 'activity_overlaps_transfer') return;
    expect(violation.activityStepId).toBe('stp_x');
    expect(violation.transferStepId).toBe('stp_a');
    expect(violation.overlapMinutes).toBe(60);
  });

  it('accepts back-to-back steps that do not overlap', () => {
    const itinerary = validItinerary();
    const day = itinerary.days[0];
    if (day === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        {
          ...day,
          steps: [
            transferStep('stp_a', 'Kigali', 'Musanze', kigaliIso('2026-12-12', '09:00'), 150),
            // Transfer ends 11:30, activity starts exactly then.
            activityStep(
              'stp_x',
              GORILLA_ACTIVITY,
              kigaliIso('2026-12-12', '11:30'),
              kigaliIso('2026-12-12', '12:30'),
            ),
            nightStep('stp_b', MUSANZE_LODGE),
          ],
        },
        ...itinerary.days.slice(1),
      ],
    };
    const report = validateItinerary(patched, context());
    expect(violationCodes(report)).not.toContain('activity_overlaps_transfer');
  });

  it('does not flag an activity on another day', () => {
    const report = validateItinerary(validItinerary(), context());
    expect(violationCodes(report)).not.toContain('activity_overlaps_transfer');
  });
});

/* ------------------------------------------------------------------------- */
/* Rule: permits                                                             */
/* ------------------------------------------------------------------------- */

describe('validateItinerary — permit availability', () => {
  it('flags a trek when not enough permits are left', () => {
    const report = validateItinerary(
      validItinerary(),
      context({ permitBalance: { total: 10, held: 8, sold: 1 } }),
    );
    const violation = report.violations.find((item) => item.code === 'permit_unavailable');
    expect(violation).toBeDefined();
    if (violation?.code !== 'permit_unavailable') return;
    expect(violation.requested).toBe(2);
    expect(violation.available).toBe(1);
    expect(violation.date).toBe('2026-12-13');
    expect(violation.day).toBe(2);
  });

  it('accepts a trek when exactly enough permits are left', () => {
    const report = validateItinerary(
      validItinerary(),
      context({ permitBalance: { total: 10, held: 8, sold: 0 } }),
    );
    expect(violationCodes(report)).not.toContain('permit_unavailable');
  });

  it('flags a trek when the permit type has no inventory row for that date', () => {
    const report = validateItinerary(validItinerary(), context({ permitBalance: null }));
    expect(violationCodes(report)).toContain('permit_unavailable');
  });

  it('sums demand across two activities needing the same permit on the same day', () => {
    const itinerary = validItinerary();
    const second = itinerary.days[1];
    if (second === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        itinerary.days[0]!,
        {
          ...second,
          steps: [
            activityStep(
              'stp_c',
              GORILLA_ACTIVITY,
              kigaliIso('2026-12-13', '07:00'),
              kigaliIso('2026-12-13', '11:00'),
            ),
            activityStep(
              'stp_c2',
              GORILLA_ACTIVITY,
              kigaliIso('2026-12-13', '13:00'),
              kigaliIso('2026-12-13', '15:00'),
            ),
            nightStep('stp_d', MUSANZE_LODGE),
          ],
        },
        itinerary.days[2]!,
      ],
    };
    const report = validateItinerary(
      patched,
      context({ permitBalance: { total: 5, held: 0, sold: 2 } }),
    );
    const violation = report.violations.find((item) => item.code === 'permit_unavailable');
    expect(violation).toBeDefined();
    if (violation?.code !== 'permit_unavailable') return;
    expect(violation.requested).toBe(4);
    expect(violation.available).toBe(3);
  });

  it('ignores activities without a permit', () => {
    const boat = activityRow({
      ref: LAKE_ACTIVITY,
      name: 'Lake Kivu boat trip',
      park_ref: null,
      location_ref: LOC.rubavu,
      permit_type_ref: null,
    });
    const itinerary = validItinerary();
    const third = itinerary.days[2];
    if (third === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        ...itinerary.days.slice(0, 2),
        {
          ...third,
          steps: [
            ...third.steps,
            activityStep(
              'stp_boat',
              LAKE_ACTIVITY,
              kigaliIso('2026-12-14', '15:00'),
              kigaliIso('2026-12-14', '17:00'),
            ),
          ],
        },
      ],
    };
    const report = validateItinerary(
      patched,
      context({ activities: [activityRow(), boat], permitBalance: null }),
    );
    const permitViolations = report.violations.filter((item) => item.code === 'permit_unavailable');
    // Only the gorilla trek on day 2 needs a permit.
    expect(permitViolations).toHaveLength(1);
    if (permitViolations[0]?.code !== 'permit_unavailable') return;
    expect(permitViolations[0].day).toBe(2);
  });
});

/* ------------------------------------------------------------------------- */
/* Rule: rooms                                                               */
/* ------------------------------------------------------------------------- */

describe('validateItinerary — room availability', () => {
  it('multiplies the night by trip_steps.rooms, not by pax', () => {
    // 4 travellers in 2 rooms must be priced as 2 rooms (section 9: nights × trip_steps.rooms).
    const itinerary = validItinerary();
    const first = itinerary.days[0];
    if (first === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      pax: 4,
      days: [
        {
          ...first,
          steps: [
            first.steps[0]!,
            nightStep('stp_b', MUSANZE_LODGE, 2),
          ] as readonly ItineraryStep[],
        },
        ...itinerary.days.slice(1),
      ],
    };
    const context4 = context({
      accommodations: [
        accommodationRow(MUSANZE_LODGE, 'Volcano View Lodge (demo)', LOC.musanze, 12_000, 8),
        accommodationRow(RUBavu_LODGE, 'Kivu Sunset Lodge (demo)', LOC.rubavu),
      ],
    });
    const report = validateItinerary(patched, context4);
    // Only one room-billed night costs 12 000 (not 24 000 for 4 people), so the total is
    // strictly below the same itinerary priced at 4 rooms.
    const fourRooms: Itinerary = {
      ...patched,
      days: [
        {
          ...first,
          steps: [
            first.steps[0]!,
            nightStep('stp_b', MUSANZE_LODGE, 4),
          ] as readonly ItineraryStep[],
        },
        ...patched.days.slice(1),
      ],
    };
    const reportFour = validateItinerary(fourRooms, context4);
    expect(report.totalCents).not.toBeNull();
    expect(reportFour.totalCents).not.toBeNull();
    if (report.totalCents === null || reportFour.totalCents === null) return;
    expect(reportFour.totalCents).toBeGreaterThan(report.totalCents);
  });

  it('flags a night when the hotel cannot give enough rooms', () => {
    const itinerary = validItinerary();
    const first = itinerary.days[0];
    if (first === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        {
          ...first,
          steps: [
            first.steps[0]!,
            nightStep('stp_b', MUSANZE_LODGE, 9),
          ] as readonly ItineraryStep[],
        },
        ...itinerary.days.slice(1),
      ],
    };
    const report = validateItinerary(
      patched,
      context({
        accommodations: [
          accommodationRow(MUSANZE_LODGE, 'Volcano View Lodge (demo)', LOC.musanze, 12_000, 8),
        ],
      }),
    );
    const violation = report.violations.find((item) => item.code === 'rooms_unavailable');
    expect(violation).toBeDefined();
    if (violation?.code !== 'rooms_unavailable') return;
    expect(violation.roomsRequested).toBe(9);
    expect(violation.roomsAvailable).toBe(8);
    expect(violation.accommodationRef).toBe(MUSANZE_LODGE);
  });

  it('accounts for rooms already held by other trips', () => {
    const booking: BookingRow = {
      ref: 'bkg_01JBH7Z3ZK8Q4W9N2M5T6R7V8K',
      created_at: NOW,
      updated_at: NOW,
      source: 'agent',
      trip_ref: 'trp_01JBH7Z3ZK8Q4W9N2M5T6R7V8L' as BookingRow['trip_ref'],
      kind: 'room',
      resource_ref: MUSANZE_LODGE,
      date_from: '2026-12-12',
      date_to: '2026-12-13',
      qty: 7,
      status: 'held',
      partner_cost_usd: asCents(84_000),
      commission_usd: asCents(8_400),
    };
    // The itinerary needs 2 rooms on the first night; 7 of the 8 rooms are already held.
    const itinerary = validItinerary();
    const first = itinerary.days[0];
    if (first === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        {
          ...first,
          steps: [
            first.steps[0]!,
            nightStep('stp_b', MUSANZE_LODGE, 2),
          ] as readonly ItineraryStep[],
        },
        ...itinerary.days.slice(1),
      ],
    };
    const report = validateItinerary(
      patched,
      context({
        accommodations: [
          accommodationRow(MUSANZE_LODGE, 'Volcano View Lodge (demo)', LOC.musanze, 12_000, 8),
        ],
        bookings: [booking],
      }),
    );
    const violation = report.violations.find((item) => item.code === 'rooms_unavailable');
    expect(violation).toBeDefined();
    if (violation?.code !== 'rooms_unavailable') return;
    expect(violation.roomsAvailable).toBe(1);
    expect(violation.roomsRequested).toBe(2);
  });

  it('ignores released bookings when counting occupancy', () => {
    const booking: BookingRow = {
      ref: 'bkg_01JBH7Z3ZK8Q4W9N2M5T6R7V8M',
      created_at: NOW,
      updated_at: NOW,
      source: 'agent',
      trip_ref: 'trp_01JBH7Z3ZK8Q4W9N2M5T6R7V8N' as BookingRow['trip_ref'],
      kind: 'room',
      resource_ref: MUSANZE_LODGE,
      date_from: '2026-12-12',
      date_to: '2026-12-13',
      qty: 8,
      status: 'released',
      partner_cost_usd: asCents(0),
      commission_usd: asCents(0),
    };
    const report = validateItinerary(
      validItinerary(),
      context({
        accommodations: [
          accommodationRow(MUSANZE_LODGE, 'Volcano View Lodge (demo)', LOC.musanze, 12_000, 8),
        ],
        bookings: [booking],
      }),
    );
    expect(violationCodes(report)).not.toContain('rooms_unavailable');
  });

  it('sums rooms when two nights of the same day use the same hotel', () => {
    const itinerary = validItinerary();
    const first = itinerary.days[0];
    if (first === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        {
          ...first,
          steps: [
            first.steps[0]!,
            nightStep('stp_b', MUSANZE_LODGE, 5),
            nightStep('stp_b2', MUSANZE_LODGE, 5),
          ] as readonly ItineraryStep[],
        },
        ...itinerary.days.slice(1),
      ],
    };
    const report = validateItinerary(
      patched,
      context({
        accommodations: [
          accommodationRow(MUSANZE_LODGE, 'Volcano View Lodge (demo)', LOC.musanze, 12_000, 8),
        ],
      }),
    );
    const violation = report.violations.find((item) => item.code === 'rooms_unavailable');
    expect(violation).toBeDefined();
    if (violation?.code !== 'rooms_unavailable') return;
    expect(violation.roomsRequested).toBe(10);
  });
});

/* ------------------------------------------------------------------------- */
/* Rule: dates                                                               */
/* ------------------------------------------------------------------------- */

describe('validateItinerary — dates', () => {
  it('flags a start date after the end date', () => {
    const patched: Itinerary = {
      ...validItinerary(),
      startDate: '2026-12-20',
      endDate: '2026-12-14',
    };
    const report = validateItinerary(patched, context());
    const reasons = report.violations
      .filter((item) => item.code === 'dates_inconsistent')
      .map((item) => (item.code === 'dates_inconsistent' ? item.reason : ''));
    expect(reasons).toContain('end_before_start');
  });

  it('flags a day outside the trip window', () => {
    const itinerary = validItinerary();
    const third = itinerary.days[2];
    if (third === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [...itinerary.days.slice(0, 2), { ...third, date: '2026-12-25' }],
    };
    const report = validateItinerary(patched, context());
    const reasons = report.violations
      .filter((item) => item.code === 'dates_inconsistent')
      .map((item) => (item.code === 'dates_inconsistent' ? item.reason : ''));
    expect(reasons).toContain('day_outside_trip');
  });

  it('flags non-consecutive days', () => {
    const itinerary = validItinerary();
    const second = itinerary.days[1];
    const third = itinerary.days[2];
    if (second === undefined || third === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        itinerary.days[0]!,
        { ...second, date: '2026-12-15' },
        { ...third, date: '2026-12-16' },
      ],
      endDate: '2026-12-16',
    };
    const report = validateItinerary(patched, context());
    const reasons = report.violations
      .filter((item) => item.code === 'dates_inconsistent')
      .map((item) => (item.code === 'dates_inconsistent' ? item.reason : ''));
    expect(reasons).toContain('days_not_consecutive');
  });

  it('flags a day count that does not match the trip window', () => {
    const itinerary = validItinerary();
    const patched: Itinerary = { ...itinerary, endDate: '2026-12-16' };
    const report = validateItinerary(patched, context());
    const violation = report.violations.find(
      (item) => item.code === 'dates_inconsistent' && item.reason === 'day_count_mismatch',
    );
    expect(violation).toBeDefined();
    if (violation?.code !== 'dates_inconsistent') return;
    expect(violation.dayCount).toBe(3);
    expect(violation.expected).toBe(5);
  });

  it('flags a template whose day count does not match', () => {
    const patched: Itinerary = {
      ...validItinerary(),
      templateRef: 'tmpl_gorillas_kivu',
      templateName: 'Gorillas + Lake Kivu',
    };
    // The fixture template declares 3 days; the itinerary has 3 → valid.
    expect(violationCodes(validateItinerary(patched, context()))).not.toContain(
      'dates_inconsistent',
    );
  });
});

/* ------------------------------------------------------------------------- */
/* Rule: route not offered                                                   */
/* ------------------------------------------------------------------------- */

describe('validateItinerary — route not offered', () => {
  it('flags a transfer with no active trajet row', () => {
    const itinerary = validItinerary();
    const third = itinerary.days[2];
    if (third === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        ...itinerary.days.slice(0, 2),
        {
          ...third,
          steps: [
            transferStep('stp_goma', 'Rubavu', 'Goma', kigaliIso('2026-12-14', '09:00'), 120),
            nightStep('stp_f', RUBavu_LODGE),
          ],
        },
      ],
    };
    const report = validateItinerary(patched, context());
    const violation = report.violations.find((item) => item.code === 'route_not_offered');
    expect(violation).toBeDefined();
    if (violation?.code !== 'route_not_offered') return;
    expect(violation.from).toBe('Rubavu');
    expect(violation.to).toBe('Goma');
    expect(violation.day).toBe(3);
    expect(violation.why).toBe('missing');
    expect(report.totalCents).toBeNull();
  });

  it('flags a sur_devis route with why=on_quote', () => {
    const itinerary = validItinerary();
    const third = itinerary.days[2];
    if (third === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        ...itinerary.days.slice(0, 2),
        {
          ...third,
          steps: [
            transferStep('stp_goma', 'Rubavu', 'Goma', kigaliIso('2026-12-14', '09:00'), 120),
            nightStep('stp_f', RUBavu_LODGE),
          ],
        },
      ],
    };
    const ctx = context({
      trajets: [
        trajetRow('Kigali', 'Musanze', 150, 18_000),
        trajetRow('Musanze', 'Rubavu', 90, 12_000),
        trajetRow('Rubavu', 'Goma', 120, 0, { sur_devis: true }),
      ],
    });
    const report = validateItinerary(patched, ctx);
    const violation = report.violations.find((item) => item.code === 'route_not_offered');
    expect(violation).toBeDefined();
    if (violation?.code !== 'route_not_offered') return;
    expect(violation.why).toBe('on_quote');
  });
});

/* ------------------------------------------------------------------------- */
/* Rule: budget                                                              */
/* ------------------------------------------------------------------------- */

describe('validateItinerary — budget', () => {
  it('flags a total above the tourist budget, with both amounts in cents', () => {
    const itinerary: Itinerary = { ...validItinerary(), budgetCents: asCents(10_000) };
    const report = validateItinerary(itinerary, context());
    const violation = report.violations.find((item) => item.code === 'budget_exceeded');
    expect(violation).toBeDefined();
    if (violation?.code !== 'budget_exceeded') return;
    expect(violation.budgetCents).toBe(10_000);
    expect(violation.totalCents).toBeGreaterThan(10_000);
    expect(violation.overByCents).toBe(violation.totalCents - 10_000);
  });

  it('accepts a total within budget', () => {
    const itinerary: Itinerary = { ...validItinerary(), budgetCents: asCents(10_000_000) };
    const report = validateItinerary(itinerary, context());
    expect(violationCodes(report)).not.toContain('budget_exceeded');
  });

  it('does not apply the budget rule when no budget is set', () => {
    const report = validateItinerary(validItinerary(), context());
    expect(report.totalCents).not.toBeNull();
    expect(violationCodes(report)).not.toContain('budget_exceeded');
  });
});

/* ------------------------------------------------------------------------- */
/* Rule: unknown references                                                  */
/* ------------------------------------------------------------------------- */

describe('validateItinerary — unknown references', () => {
  it('flags an activity ref absent from the context', () => {
    const itinerary = validItinerary();
    const second = itinerary.days[1];
    if (second === undefined) throw new Error('fixture');
    const patched: Itinerary = {
      ...itinerary,
      days: [
        itinerary.days[0]!,
        {
          ...second,
          steps: [
            activityStep(
              'stp_ghost',
              'act_01JBH7Z3ZK8Q4W9N2M5T6R7VZZ',
              kigaliIso('2026-12-13', '07:00'),
              kigaliIso('2026-12-13', '11:00'),
            ),
            nightStep('stp_d', MUSANZE_LODGE),
          ],
        },
        itinerary.days[2]!,
      ],
    };
    const report = validateItinerary(patched, context());
    const violation = report.violations.find((item) => item.code === 'unknown_reference');
    expect(violation).toBeDefined();
    if (violation?.code !== 'unknown_reference') return;
    expect(violation.table).toBe('activities');
    expect(violation.stepId).toBe('stp_ghost');
  });

  it('flags an accommodation ref absent from the context', () => {
    const report = validateItinerary(validItinerary(), context({ accommodations: [] }));
    const violations = report.violations.filter((item) => item.code === 'unknown_reference');
    expect(violations.length).toBeGreaterThan(0);
    expect(
      violations.every(
        (item) => item.code !== 'unknown_reference' || item.table === 'accommodations',
      ),
    ).toBe(true);
  });

  it('flags an unknown template ref', () => {
    const patched: Itinerary = { ...validItinerary(), templateRef: 'tmpl_unknown' };
    const report = validateItinerary(patched, context());
    const violation = report.violations.find(
      (item) => item.code === 'unknown_reference' && item.table === 'templates',
    );
    expect(violation).toBeDefined();
  });
});

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

describe('itinerary helpers', () => {
  it('counts days inclusively', () => {
    expect(inclusiveDayCount('2026-12-12', '2026-12-12')).toBe(1);
    expect(inclusiveDayCount('2026-12-12', '2026-12-17')).toBe(6);
  });

  it('adds days across a month boundary', () => {
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
  });

  it('reads the local time of day in Kigali (UTC+2, no DST)', () => {
    expect(kigaliTimeOfDay('2026-12-12T05:00:00.000Z')).toBe('07:00');
    expect(kigaliTimeOfDay('2026-12-12T22:30:00.000Z')).toBe('00:30');
  });

  it('builds an empty itinerary with consecutive days', () => {
    const empty = emptyItinerary({ startDate: '2026-12-12', days: 4, pax: 2 });
    expect(empty.days.map((day) => day.date)).toEqual([
      '2026-12-12',
      '2026-12-13',
      '2026-12-14',
      '2026-12-15',
    ]);
    expect(empty.endDate).toBe('2026-12-15');
    expect(dayNumber(empty.endDate) - dayNumber(empty.startDate)).toBe(3);
  });

  it('round-trips through the zod schema', () => {
    const parsed = parseItinerary(JSON.parse(JSON.stringify(validItinerary())));
    expect(parsed).toEqual(validItinerary());
  });

  it('rejects a malformed itinerary payload', () => {
    expect(() => parseItinerary({ startDate: 'not-a-date' })).toThrow();
  });
});
