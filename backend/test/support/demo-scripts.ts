/**
 * The demo scripts for the scripted model (brief §C/§D).
 *
 * Each script is a pure function of the transcript (`ScriptContext`), so the model can never rely on
 * hidden state and a test can assert exactly what the model "decided". Every ref and number a script
 * passes to a tool comes from the request text or from an earlier tool result — see the header of
 * `scripted-model.ts` for why that is the point.
 *
 * The scripts are deliberately *thin* where the product must be robust. In particular the flight
 * delay script never closes the incident: the Trip Monitor's own deterministic path does, which is
 * what makes the demo's most visible outcome independent of the model.
 */
import {
  budgetCentsFromText,
  daysFromText,
  findInResults,
  paxFromText,
  refsWithPrefix,
  type Script,
  type ScriptContext,
  startDateFromText,
  type Turn,
} from './scripted-model';

/** The year the demo runs in; used when the tourist names a month without one. */
export const DEMO_YEAR = 2026;

/* ------------------------------------------------------------------------- */
/* Small transcript readers                                                  */
/* ------------------------------------------------------------------------- */

/** The `steps` array of a `get_trip_schedule` result, when one is in the transcript. */
function scheduleSteps(context: ScriptContext): { stepRef: string; kind: string; day: number }[] {
  for (const result of context.results) {
    const steps = digKey(result, 'steps');
    if (Array.isArray(steps)) {
      return steps.flatMap((entry) => {
        if (entry === null || typeof entry !== 'object') return [];
        const record = entry as { stepRef?: unknown; kind?: unknown; day?: unknown };
        if (typeof record.stepRef !== 'string') return [];
        return [
          {
            stepRef: record.stepRef,
            kind: typeof record.kind === 'string' ? record.kind : '',
            day: typeof record.day === 'number' ? record.day : 0,
          },
        ];
      });
    }
  }
  return [];
}

function digKey(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = digKey(entry, key);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, key)) return record[key];
  for (const entry of Object.values(record)) {
    const found = digKey(entry, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The trip ref the run is about: the run's facts echo it into the first `tool` results. */
function tripRefOf(context: ScriptContext): string | null {
  const fromResults = findInResults(context.results, 'tripRef');
  if (typeof fromResults === 'string') return fromResults;
  const fromUser = /\b(trp_[0-9A-HJKMNP-TV-Z]{26})\b/.exec(context.userText);
  return fromUser?.[1] ?? null;
}

/* ------------------------------------------------------------------------- */
/* Planner                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Plan: extract the request → rank the templates → validate the best one → answer in prose.
 *
 * The `validate_itinerary` call uses the template the ranking returned (never a hard-coded ref), so
 * the script cannot drift from the seed's templates.
 */
const GomaRefusalText =
  'The route from Kigali to Goma is not offered yet. Please contact the operator to discuss it.';

export const plannerScript: Script = (context) => {
  const text = context.userText;

  // R8 (prompt.md §8): name the missing leg in the tool log, not only in the trip projection.
  if (/\bgoma\b/i.test(text)) {
    if (!context.toolsOffered) {
      return { text: GomaRefusalText };
    }
    if (context.rounds === 0) {
      return {
        toolCalls: [
          { name: 'extract_request', arguments: { text } },
          {
            name: 'get_trajet',
            arguments: { from: 'Kigali', to: 'Goma', vehicle_type: '4x4' },
          },
        ],
      };
    }
    return { text: GomaRefusalText };
  }

  const days = daysFromText(text);
  const pax = paxFromText(text) ?? 2;
  const startDate = startDateFromText(text, DEMO_YEAR) ?? '2026-12-05';
  const budgetCents = budgetCentsFromText(text);
  // A revision ("cheaper hotel", "moins cher") is what the `tier` argument of the tool exists for:
  // forcing one comfort tier for every night is the only lever the Planner has to answer it, and it
  // is a lever the *tool* applies — the model chooses it, `buildItinerary` does the arithmetic.
  const cheaper =
    /\b(cheaper|cheap|moins cher|economique|économique|reduce the price|budget)\b/i.test(text);

  if (context.rounds === 0) {
    // Two calls in one turn: the real model often batches them, and the loop must handle that.
    return {
      toolCalls: [
        { name: 'extract_request', arguments: { text } },
        {
          name: 'list_itinerary_templates',
          arguments: { text, ...(days === null ? {} : { days }) },
        },
      ],
    };
  }

  if (context.rounds === 1) {
    // The ranking came back: validate the first template it returned.
    const templates = refsWithPrefix(context.results, 'tpl_');
    const templateRef = templates[0];
    if (templateRef === undefined) return null;
    return {
      toolCalls: [
        {
          name: 'validate_itinerary',
          arguments: {
            template_ref: templateRef,
            start_date: startDate,
            pax,
            ...(budgetCents === null ? {} : { budget_cents: budgetCents }),
            ...(cheaper ? { tier: 'budget' } : {}),
          },
        },
      ],
    };
  }

  // No figures in the prose: the price the tourist reads comes from the quote rows, not from here.
  return {
    text: cheaper
      ? 'I have rebuilt your itinerary with the cheaper rooms and revalidated it against the operator rules. The new quote is below.'
      : 'I have built your itinerary from the operator prepared template and checked it against their rules. Your quote is below.',
  };
};

/* ------------------------------------------------------------------------- */
/* Finance                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Price: `compute_quote` → `create_quote_draft` → prose.
 *
 * The invoice and payment steps of Finance never reach a model at all (the agent runs them
 * deterministically by design, R7), so this script only ever serves the `quote` step.
 */
export const financeScript: Script = (context) => {
  const tripRef = tripRefOf(context);
  if (tripRef === null) return null;

  if (context.rounds === 0) {
    return { toolCalls: [{ name: 'compute_quote', arguments: { trip_ref: tripRef } }] };
  }
  if (context.rounds === 1) {
    return {
      toolCalls: [
        {
          name: 'create_quote_draft',
          arguments: { trip_ref: tripRef, status: 'sent', supersede_previous: true },
        },
      ],
    };
  }
  return {
    text: 'Your quote is ready. Every line comes from the operator fixed rates for your itinerary; the total and the deposit are shown with it.',
  };
};

/* ------------------------------------------------------------------------- */
/* Booker                                                                    */
/* ------------------------------------------------------------------------- */

export const bookerScript: Script = () => ({
  text: 'Rooms, permits, the vehicle and the driver are held for your dates. Your programme is unchanged.',
});

/* ------------------------------------------------------------------------- */
/* Trip Monitor                                                              */
/* ------------------------------------------------------------------------- */

/**
 * Flight delay: read the schedule, move the pickup, then stop.
 *
 * The incident is closed by `reorganiseDeterministically`, which also checks the driver at the new
 * time, finds the free one, notifies the hotel and the tourist. That is the honest split: the model
 * does the mechanical step it is good at, the code does the decisions the demo asserts on.
 */
export const flightDelayScript: Script = (context) => {
  const steps = scheduleSteps(context);
  if (context.rounds === 0) {
    return { toolCalls: [{ name: 'get_trip_schedule', arguments: {} }] };
  }
  if (context.rounds === 1) {
    const transfer =
      steps.find((step) => step.kind === 'transfer' && step.day === 1) ??
      steps.find((step) => step.kind === 'transfer');
    if (transfer === undefined) return null;
    return {
      toolCalls: [
        {
          name: 'shift_transfer',
          arguments: {
            step_ref: transfer.stepRef,
            delay_minutes: 240,
            reason: 'Flight QR 1385 is 4 hours late.',
          },
        },
      ],
    };
  }
  return { text: 'The airport pickup has been moved to the new arrival time.' };
};

/** Vehicle breakdown: the model reads the schedule and leaves the reassignment to the code path. */
export const breakdownScript: Script = (context): Turn | null => {
  if (context.rounds === 0) {
    return { toolCalls: [{ name: 'get_trip_schedule', arguments: {} }] };
  }
  return { text: 'A replacement vehicle is being assigned to every step of the trip.' };
};

/** Park closed: the model proposes the replacement activity; the code path closes the incident. */
export const parkClosedScript: Script = (context) => {
  const steps = scheduleSteps(context);
  if (context.rounds === 0) {
    return { toolCalls: [{ name: 'get_trip_schedule', arguments: {} }] };
  }
  if (context.rounds === 1) {
    const activity = steps.find((step) => step.kind === 'activity');
    if (activity === undefined) return null;
    return {
      toolCalls: [
        {
          name: 'propose_alternative_activity',
          arguments: {
            step_ref: activity.stepRef,
            reason: 'Heavy rain flooded the northern loop track.',
          },
        },
      ],
    };
  }
  return { text: 'The closed activity has been replaced by another one in the same area.' };
};

/* ------------------------------------------------------------------------- */
/* The router                                                                */
/* ------------------------------------------------------------------------- */

/** Every script, by canonical agent name. */
export const DEMO_SCRIPTS: Readonly<Record<string, Script>> = {
  planner: plannerScript,
  finance: financeScript,
  booker: bookerScript,
  trip_monitor: (context) => {
    // One agent, three incidents: the incident type is in the run facts the tools echo back, and in
    // the user message when the orchestrator phrases it.
    const text = context.userText.toLowerCase();
    if (text.includes('park') || text.includes('closed') || text.includes('akagera')) {
      return parkClosedScript(context);
    }
    if (text.includes('broke') || text.includes('breakdown') || text.includes('vehicle')) {
      return breakdownScript(context);
    }
    if (text.includes('flight') || text.includes('delay') || text.includes('late')) {
      return flightDelayScript(context);
    }
    return null;
  },
};

/**
 * The `scriptFor` the e2e test passes to `createScriptedModel`: an unknown agent (operator
 * assistant, travel assistant) answers nothing, which makes those runs take their deterministic
 * path — documented behaviour, and one more thing the test observes rather than assumes.
 */
export function demoScriptFor(context: ScriptContext): Script | null {
  return DEMO_SCRIPTS[context.agent] ?? null;
}
