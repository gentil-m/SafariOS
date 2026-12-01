/**
 * Booking inventory derived from the trip's confirmed itinerary (`payment.succeeded` → Booker).
 */
import { type ActivityRow, type Itinerary, parseItinerary } from '@safarios/shared';
import { loadCatalogue, loadTrip } from '../../domain/catalogue';
import type { AgentContext } from '../../ports';

/** Run fact: resource refs the confirmed itinerary needs. */
export const BOOKING_INVENTORY_FACT_KEY = 'booking_inventory';

export interface BookingNightPlan {
  readonly date: string;
  readonly accommodation_ref: string;
  readonly accommodation_name: string;
  readonly rooms: number;
}

export interface BookingPermitPlan {
  readonly permit_type_ref: string;
  readonly permit_type_name: string;
  readonly date: string;
  readonly qty: number;
}

export interface BookingInventory {
  readonly nights: readonly BookingNightPlan[];
  readonly permits: readonly BookingPermitPlan[];
  readonly vehicle_type: '4x4' | 'minibus' | null;
  readonly accommodation_refs: readonly string[];
  readonly vehicle_refs: readonly string[];
  readonly driver_refs: readonly string[];
  readonly guide_refs: readonly string[];
}

export function bookingInventoryFromFacts(
  facts: Readonly<Record<string, unknown>> | undefined,
): BookingInventory | null {
  const raw = facts?.[BOOKING_INVENTORY_FACT_KEY];
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Partial<BookingInventory>;
  if (!Array.isArray(candidate.nights) || !Array.isArray(candidate.permits)) return null;
  return {
    nights: candidate.nights as BookingNightPlan[],
    permits: candidate.permits as BookingPermitPlan[],
    vehicle_type:
      candidate.vehicle_type === '4x4' || candidate.vehicle_type === 'minibus'
        ? candidate.vehicle_type
        : null,
    accommodation_refs: Array.isArray(candidate.accommodation_refs)
      ? candidate.accommodation_refs.filter((ref): ref is string => typeof ref === 'string')
      : [],
    vehicle_refs: Array.isArray(candidate.vehicle_refs)
      ? candidate.vehicle_refs.filter((ref): ref is string => typeof ref === 'string')
      : [],
    driver_refs: Array.isArray(candidate.driver_refs)
      ? candidate.driver_refs.filter((ref): ref is string => typeof ref === 'string')
      : [],
    guide_refs: Array.isArray(candidate.guide_refs)
      ? candidate.guide_refs.filter((ref): ref is string => typeof ref === 'string')
      : [],
  };
}

/** The nights of an itinerary, as `{ date, accommodationRef, rooms }`. */
export function nightsOf(itinerary: Pick<Itinerary, 'days'>): {
  date: string;
  accommodationRef: string;
  rooms: number;
}[] {
  const out: { date: string; accommodationRef: string; rooms: number }[] = [];
  for (const day of itinerary.days) {
    for (const step of day.steps) {
      if (step.kind !== 'night') continue;
      if (step.accommodationRef === undefined || step.rooms === undefined) continue;
      out.push({ date: day.date, accommodationRef: step.accommodationRef, rooms: step.rooms });
    }
  }
  return out;
}

/** The permits an itinerary needs, aggregated per `(permitTypeRef, date)`. */
export function permitsOf(
  itinerary: Pick<Itinerary, 'pax' | 'days'>,
  activities: readonly ActivityRow[],
): { permitTypeRef: string; date: string; qty: number }[] {
  const byRef = new Map(activities.map((row) => [row.ref, row]));
  const demand = new Map<string, { permitTypeRef: string; date: string; qty: number }>();
  for (const day of itinerary.days) {
    for (const step of day.steps) {
      if (step.kind !== 'activity' || step.activityRef === undefined) continue;
      const activity = byRef.get(step.activityRef);
      if (activity === undefined || activity.permit_type_ref === null) continue;
      const key = `${activity.permit_type_ref}|${day.date}`;
      const current = demand.get(key);
      const qty = step.pax ?? itinerary.pax;
      if (current === undefined)
        demand.set(key, { permitTypeRef: activity.permit_type_ref, date: day.date, qty });
      else current.qty += qty;
    }
  }
  return [...demand.values()].sort((a, b) => a.date.localeCompare(b.date));
}

export async function buildBookingInventory(
  context: AgentContext,
): Promise<BookingInventory | null> {
  const tripRef = context.tripRef;
  if (tripRef === null) return null;
  const bundle = await loadTrip(context, tripRef);
  if (bundle === null || bundle.trip.itinerary_json === null) return null;
  let itinerary: Itinerary;
  try {
    itinerary = parseItinerary(JSON.parse(bundle.trip.itinerary_json));
  } catch {
    return null;
  }
  const catalogue = await loadCatalogue(context);
  const byAcc = new Map(catalogue.accommodations.map((row) => [row.ref, row]));
  const nights: BookingNightPlan[] = nightsOf(itinerary).map((night) => ({
    date: night.date,
    accommodation_ref: night.accommodationRef,
    accommodation_name: byAcc.get(night.accommodationRef)?.name ?? night.accommodationRef,
    rooms: night.rooms,
  }));
  const permits: BookingPermitPlan[] = permitsOf(itinerary, catalogue.activities).map((permit) => {
    const row = catalogue.permitTypes.find((entry) => entry.ref === permit.permitTypeRef);
    return {
      permit_type_ref: permit.permitTypeRef,
      permit_type_name: row?.name ?? permit.permitTypeRef,
      date: permit.date,
      qty: permit.qty,
    };
  });
  let vehicleType: '4x4' | 'minibus' | null = null;
  for (const day of itinerary.days) {
    for (const step of day.steps) {
      if (step.kind === 'transfer' && vehicleType === null) vehicleType = step.vehicleType;
    }
  }
  const vehicles = catalogue.vehicles
    .filter((row) => vehicleType === null || row.type === vehicleType)
    .map((row) => row.ref);
  return {
    nights,
    permits,
    vehicle_type: vehicleType,
    accommodation_refs: [...new Set(nights.map((night) => night.accommodation_ref))],
    vehicle_refs: vehicles,
    driver_refs: catalogue.drivers.map((row) => row.ref),
    guide_refs: catalogue.guides.map((row) => row.ref),
  };
}
