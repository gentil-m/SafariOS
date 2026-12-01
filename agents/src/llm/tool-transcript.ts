/**
 * Shrinks tool results in the LLM transcript to cut token use on long runs (demo-smoke budget).
 * Always produces JSON **objects** valid for Bedrock Converse `toolResult.json`.
 */
import type { ToolCallRecord } from './openrouter';

function envelopeOutput(output: unknown): unknown {
  if (typeof output !== 'object' || output === null) return null;
  const envelope = output as { ok?: boolean; output?: unknown };
  if (envelope.ok !== true || envelope.output === undefined) return null;
  return envelope.output;
}

function truncateArray<T>(items: readonly T[], keep: number): { slice: T[]; truncated: number } {
  if (items.length <= keep) return { slice: [...items], truncated: 0 };
  return { slice: items.slice(0, keep), truncated: items.length - keep };
}

/** Compact a tool result before it is serialised into the Converse / OpenRouter transcript. */
export function compactToolOutputForTranscript(tool: string, output: unknown): unknown {
  const payload = envelopeOutput(output);
  if (payload === null) return output;

  if (tool === 'list_itinerary_templates' && Array.isArray(payload)) {
    const templates = payload as Record<string, unknown>[];
    const { slice, truncated } = truncateArray(templates, 6);
    return {
      ok: true,
      output: {
        templates: slice.map((row) => ({
          ref: row['ref'],
          name: row['name'],
          days: row['days'],
          score: row['score'],
        })),
        templatesTruncated: truncated,
        count: templates.length,
      },
    };
  }

  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return output;
  const record = payload as Record<string, unknown>;

  if (tool === 'validate_itinerary' || tool === 'revise_itinerary') {
    const itinerary = record['itinerary'];
    const dayCount =
      typeof itinerary === 'object' &&
      itinerary !== null &&
      Array.isArray((itinerary as { days?: unknown }).days)
        ? (itinerary as { days: unknown[] }).days.length
        : null;
    const compact: Record<string, unknown> = {
      valid: record['valid'],
      templateRef: record['templateRef'],
      templateName: record['templateName'],
      totalCents: record['totalCents'],
      violations: record['violations'],
      plannerHints: record['plannerHints'],
      unpricedLegs: record['unpricedLegs'],
      itineraryDayCount: dayCount,
    };
    if (record['valid'] === true) compact['itinerary'] = itinerary;
    return { ok: true, output: compact };
  }

  if (tool === 'get_trip_schedule' && Array.isArray(record['steps'])) {
    const steps = record['steps'] as Record<string, unknown>[];
    const { slice, truncated } = truncateArray(steps, 16);
    return {
      ok: true,
      output: {
        ...record,
        steps: slice.map((step) => ({
          stepRef: step['stepRef'],
          kind: step['kind'],
          startAt: step['startAt'],
          endAt: step['endAt'],
          driverRef: step['driverRef'],
          vehicleRef: step['vehicleRef'],
        })),
        stepsTruncated: truncated,
      },
    };
  }

  if (tool === 'check_availability' && Array.isArray(record['slots'])) {
    const slots = record['slots'] as unknown[];
    const { slice, truncated } = truncateArray(slots, 12);
    return {
      ok: true,
      output: {
        ...record,
        slots: slice,
        slotsTruncated: truncated,
      },
    };
  }

  if (tool === 'get_booking_plan') {
    return {
      ok: true,
      output: {
        nights: record['nights'],
        permits: record['permits'],
        vehicle_type: record['vehicle_type'],
        accommodation_refs: record['accommodation_refs'],
        vehicle_refs: record['vehicle_refs'],
        driver_refs: record['driver_refs'],
        guide_refs: record['guide_refs'],
      },
    };
  }

  return output;
}

function asJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return { value };
}

/** Progressively remove bulky fields until the serialised object fits the byte cap. */
export function shrinkJsonObject(root: Record<string, unknown>): Record<string, unknown> {
  const next = { ...root };
  if ('itinerary' in next) {
    delete next['itinerary'];
    next['itineraryOmitted'] = true;
    return next;
  }
  if ('output' in next && typeof next['output'] === 'object' && next['output'] !== null) {
    const inner = { ...(next['output'] as Record<string, unknown>) };
    if ('itinerary' in inner) delete inner['itinerary'];
    if ('steps' in inner && Array.isArray(inner['steps'])) {
      const steps = inner['steps'] as unknown[];
      inner['steps'] = steps.slice(0, Math.max(4, Math.floor(steps.length / 2)));
      inner['stepsTruncated'] = steps.length - (inner['steps'] as unknown[]).length;
    }
    if ('templates' in inner && Array.isArray(inner['templates'])) {
      const rows = inner['templates'] as unknown[];
      inner['templates'] = rows.slice(0, 4);
      inner['templatesTruncated'] = rows.length - 4;
    }
    if ('slots' in inner && Array.isArray(inner['slots'])) {
      const slots = inner['slots'] as unknown[];
      inner['slots'] = slots.slice(0, 6);
      inner['slotsTruncated'] = slots.length - 6;
    }
    if ('violations' in inner && Array.isArray(inner['violations'])) {
      inner['violations'] = (inner['violations'] as unknown[]).slice(0, 8);
    }
    return { ...next, output: inner };
  }
  if ('violations' in next && Array.isArray(next['violations'])) {
    next['violations'] = (next['violations'] as unknown[]).slice(0, 6);
    return next;
  }
  return { truncated: true, keys: Object.keys(next).slice(0, 20) };
}

/** Object guaranteed to serialise as JSON and fit Bedrock Converse limits. */
export function toBoundedJsonObject(value: unknown, maxChars: number): Record<string, unknown> {
  let current = asJsonObject(compactToolOutputForTranscript('', value) ?? value);
  current = asJsonObject(current);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const serialised = JSON.stringify(current);
    if (serialised.length <= maxChars) return current;
    current = shrinkJsonObject(current);
  }
  return {
    truncated: true,
    note: 'tool result shortened for the model',
    preview: JSON.stringify(current).slice(0, Math.min(500, maxChars - 120)),
  };
}

export function serialiseToolOutputForLlm(record: ToolCallRecord, maxChars = 8_000): string {
  const compacted = compactToolOutputForTranscript(record.tool, record.output);
  const bounded = toBoundedJsonObject(compacted, maxChars);
  return JSON.stringify(bounded);
}

/** Parsed tool result for Bedrock Converse: always a JSON object, else wrap as text elsewhere. */
export function parseToolResultForConverse(
  content: string | null,
):
  | { readonly kind: 'json'; readonly value: Record<string, unknown> }
  | { readonly kind: 'text'; readonly value: string } {
  if (content === null || content.trim() === '') {
    return { kind: 'json', value: { empty: true } };
  }
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return { kind: 'json', value: parsed as Record<string, unknown> };
    }
  } catch {
    /* fall through to text */
  }
  return {
    kind: 'text',
    value: content.length > 12_000 ? `${content.slice(0, 12_000)}…` : content,
  };
}
