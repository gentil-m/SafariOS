import { newTripRef, parseItinerary, type TripStepRow } from '@safarios/shared';
import { describe, expect, it } from 'vitest';
import { alignItineraryWithTripSteps } from '../src/agents/materialise';

describe('alignItineraryWithTripSteps', () => {
  it('rewrites step ids and transfer times from trip_steps', () => {
    const tripRef = newTripRef();
    const itinerary = parseItinerary({
      templateRef: 'tpl_x',
      templateName: 'Lake Kivu',
      startDate: '2026-12-05',
      endDate: '2026-12-10',
      pax: 2,
      days: [
        {
          day: 1,
          date: '2026-12-05',
          steps: [
            {
              kind: 'transfer',
              id: 'planned-step-1',
              from: 'a',
              to: 'b',
              vehicleType: '4x4',
              startAt: '2026-12-05T11:20:00.000Z',
              durationMinutes: 25,
              trajetRef: 'tjt_x',
            },
          ],
        },
      ],
    });
    const steps: TripStepRow[] = [
      {
        ref: 'stp_01REAL00000000000000001',
        created_at: '2026-12-05T00:00:00.000Z',
        updated_at: '2026-12-05T00:00:00.000Z',
        source: 'agent',
        trip_ref: tripRef,
        day: 1,
        seq: 1,
        kind: 'transfer',
        start_at: '2026-12-05T10:30:00.000Z',
        end_at: '2026-12-05T10:55:00.000Z',
        trajet_ref: 'tjt_x',
        activity_ref: null,
        accommodation_ref: null,
        vehicle_ref: null,
        driver_ref: null,
        guide_ref: null,
        rooms: null,
        status: 'planned',
      },
    ];
    const aligned = alignItineraryWithTripSteps(itinerary, steps);
    const step = aligned.days[0]?.steps[0];
    expect(step?.id).toBe('stp_01REAL00000000000000001');
    expect(step?.kind).toBe('transfer');
    if (step?.kind === 'transfer') {
      expect(step.startAt).toBe('2026-12-05T10:30:00.000Z');
      expect(step.durationMinutes).toBe(25);
    }
  });
});
