import { readOne } from '../data/rows';
import type { AgentContext } from '../ports';
import { addMinutes } from '../time';

/** Minutes after landing before the airport meet-and-greet pickup starts (demo contract). */
export const AIRPORT_PICKUP_AFTER_ARRIVAL_MINUTES = 0;

/** Reads `newArrivalAt` / `new_arrival_at` from run facts or the open incident payload. */
export async function newArrivalAtForRun(context: AgentContext): Promise<string | null> {
  const fromFacts = context.facts?.['newArrivalAt'] ?? context.facts?.['new_arrival_at'];
  if (typeof fromFacts === 'string' && fromFacts.trim() !== '') return fromFacts.trim();

  const incidentRef = context.facts?.['incident_ref'];
  if (typeof incidentRef !== 'string') return null;
  const incident = await readOne(context.replica, 'incidents', incidentRef);
  if (incident === null) return null;
  try {
    const payload = JSON.parse(incident.payload_json) as Record<string, unknown>;
    const raw = payload['newArrivalAt'] ?? payload['new_arrival_at'];
    return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null;
  } catch {
    return null;
  }
}

/** Pickup start from the delayed arrival instant, optionally shifted by the configured margin. */
export function pickupStartFromArrival(arrivalAt: string): string {
  return addMinutes(arrivalAt, AIRPORT_PICKUP_AFTER_ARRIVAL_MINUTES);
}