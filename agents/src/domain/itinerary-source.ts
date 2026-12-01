import type { Itinerary } from '@safarios/shared';
import { parseItinerary } from '@safarios/shared';
import { loadTrip } from './catalogue';
import type { AgentContext } from '../ports';

/** Itinerary for pricing and quotes: run fact wins over the trip row (revisions). */
export async function itineraryForRun(
  context: AgentContext,
  tripRef: string,
): Promise<Itinerary | null> {
  const fromFacts = context.facts?.['itinerary_json'];
  if (typeof fromFacts === 'string' && fromFacts.trim() !== '') {
    try {
      return parseItinerary(JSON.parse(fromFacts) as unknown);
    } catch {
      /* fall through */
    }
  }
  const bundle = await loadTrip(context, tripRef);
  if (bundle === null || bundle.trip.itinerary_json === null) return null;
  try {
    return parseItinerary(JSON.parse(bundle.trip.itinerary_json) as unknown);
  } catch {
    return null;
  }
}