/**
 * Shrinks tool results in the LLM transcript to cut token use on long runs (demo-smoke budget).
 */
import type { ToolCallRecord } from './openrouter';

function envelopeOutput(output: unknown): Record<string, unknown> | null {
  if (typeof output !== 'object' || output === null) return null;
  const envelope = output as { ok?: boolean; output?: Record<string, unknown> };
  if (envelope.ok !== true || envelope.output === undefined) return null;
  return envelope.output;
}

/** Compact a tool result before it is serialised into the Converse / OpenRouter transcript. */
export function compactToolOutputForTranscript(tool: string, output: unknown): unknown {
  const payload = envelopeOutput(output);
  if (payload === null) return output;

  if (tool === 'validate_itinerary' || tool === 'revise_itinerary') {
    const itinerary = payload['itinerary'];
    const dayCount =
      typeof itinerary === 'object' &&
      itinerary !== null &&
      Array.isArray((itinerary as { days?: unknown }).days)
        ? (itinerary as { days: unknown[] }).days.length
        : null;
    const compact: Record<string, unknown> = {
      valid: payload['valid'],
      templateRef: payload['templateRef'],
      templateName: payload['templateName'],
      totalCents: payload['totalCents'],
      violations: payload['violations'],
      plannerHints: payload['plannerHints'],
      unpricedLegs: payload['unpricedLegs'],
      itineraryDayCount: dayCount,
    };
    if (payload['valid'] === true) compact['itinerary'] = itinerary;
    return { ok: true, output: compact };
  }

  if (tool === 'get_trip_schedule' && Array.isArray(payload['steps'])) {
    const steps = payload['steps'] as Record<string, unknown>[];
    return {
      ok: true,
      output: {
        ...payload,
        steps: steps.map((step) => ({
          stepRef: step['stepRef'],
          kind: step['kind'],
          startAt: step['startAt'],
          endAt: step['endAt'],
          driverRef: step['driverRef'],
          vehicleRef: step['vehicleRef'],
        })),
      },
    };
  }

  if (tool === 'check_availability' && Array.isArray(payload['slots'])) {
    const slots = payload['slots'] as unknown[];
    return {
      ok: true,
      output: {
        ...payload,
        slots: slots.slice(0, 12),
        slotsTruncated: slots.length > 12,
      },
    };
  }

  if (tool === 'get_booking_plan') {
    return {
      ok: true,
      output: {
        nights: payload['nights'],
        permits: payload['permits'],
        vehicle_type: payload['vehicle_type'],
        accommodation_refs: payload['accommodation_refs'],
        vehicle_refs: payload['vehicle_refs'],
        driver_refs: payload['driver_refs'],
        guide_refs: payload['guide_refs'],
      },
    };
  }

  return output;
}

export function serialiseToolOutputForLlm(record: ToolCallRecord, maxChars = 4_000): string {
  const compacted = compactToolOutputForTranscript(record.tool, record.output);
  const json = JSON.stringify(compacted) ?? 'null';
  return json.length > maxChars ? `${json.slice(0, maxChars)}…` : json;
}
