/**
 * Orchestrator routing table (prompt.md §10.1).
 *
 * The mapping is data, not code, so a test can assert it exhaustively and the DO can log which route
 * it took. It mirrors `backend/src/orchestrator/port.ts`'s `OrchestratorTrigger` union exactly — the
 * backend owns the trigger names, this package owns what each one does.
 *
 * | trigger                        | agents, in order                     | outcome               |
 * |--------------------------------|--------------------------------------|-----------------------|
 * | `trip.requested`               | planner → finance                    | trip `quoted`         |
 * | `trip.message`                 | planner (revise) → finance           | new quote version     |
 * | `channel.message_received`     | planner → finance                    | trip draft → quoted   |
 * | `quote.accepted`               | finance (deposit invoice)            | invoice issued        |
 * | `payment.succeeded`            | finance (record) → booker            | trip `accepted` (holds pending supplier confirmation) |
 * | `payment.failed`               | finance (note)                       | trip stays `accepted` |
 * | `incident.*`                   | trip_monitor                         | incident closed       |
 * | `operator.command`             | operator_assistant                   | answer                |
 * | `order.applied`/`order.rejected` | trip_monitor (state only)          | run state updated     |
 * | `tourist.question`             | travel_assistant                     | answer                |
 */

/** The triggers this package understands — identical to the backend's union. */
export const ORCHESTRATOR_TRIGGERS = [
  'trip.requested',
  'trip.message',
  'channel.message_received',
  'quote.accepted',
  'payment.succeeded',
  'payment.failed',
  'incident.flight_delay',
  'incident.vehicle_breakdown',
  'incident.park_closed',
  'operator.command',
  'order.applied',
  'order.rejected',
  'tourist.question',
] as const;

export type OrchestratorTrigger = (typeof ORCHESTRATOR_TRIGGERS)[number];

/** The six agents, as their canonical names. */
export const AGENT_NAMES = [
  'planner',
  'booker',
  'finance',
  'trip_monitor',
  'operator_assistant',
  'travel_assistant',
] as const;

export type AgentName = (typeof AGENT_NAMES)[number];

export function isOrchestratorTrigger(value: unknown): value is OrchestratorTrigger {
  return typeof value === 'string' && (ORCHESTRATOR_TRIGGERS as readonly string[]).includes(value);
}

export function isAgentName(value: unknown): value is AgentName {
  return typeof value === 'string' && (AGENT_NAMES as readonly string[]).includes(value);
}

/** One event, as it arrives from a webhook, a simulator or a route handler. */
export interface OrchestratorEvent {
  /** Stable id used for idempotency (a webhook id, a message ref, a simulator call id…). */
  readonly eventId: string;
  readonly trigger: OrchestratorTrigger;
  readonly tripRef: string | null;
  readonly payload: Readonly<Record<string, unknown>>;
}

/** What a step in a run does. One step is one agent invocation, or a pure bookkeeping one. */
export type StepKind =
  | 'plan'
  | 'quote'
  | 'invoice_deposit'
  | 'record_payment'
  | 'book'
  | 'monitor'
  | 'assistant'
  | 'travel_answer'
  | 'note_payment_failure'
  | 'record_order_result';

export interface RoutedStep {
  readonly kind: StepKind;
  readonly agent: AgentName;
  /** Short label for the action log and the tests. */
  readonly label: string;
}

/** One entry of the routing table. */
export interface Route {
  readonly trigger: OrchestratorTrigger;
  /** The steps, in order. */
  readonly steps: readonly RoutedStep[];
  /** What the trip status becomes when every step succeeds; `null` leaves it alone. */
  readonly resultingTripStatus: 'quoted' | 'confirmed' | 'accepted' | null;
  /** `true` when the run is driven by an incident payload (the monitor's facts). */
  readonly needsIncidentFacts: boolean;
}

const step = (kind: StepKind, agent: AgentName, label: string): RoutedStep => ({
  kind,
  agent,
  label,
});

/**
 * The routing table. One entry per trigger, so `route()` is a lookup and a missing trigger is a
 * compile error rather than a runtime surprise.
 */
export const ROUTES: Readonly<Record<OrchestratorTrigger, Route>> = {
  'trip.requested': {
    trigger: 'trip.requested',
    steps: [step('plan', 'planner', 'Plan the itinerary'), step('quote', 'finance', 'Price it')],
    resultingTripStatus: 'quoted',
    needsIncidentFacts: false,
  },
  'trip.message': {
    trigger: 'trip.message',
    steps: [
      step('plan', 'planner', 'Revise the itinerary'),
      step('quote', 'finance', 'Price the new version'),
    ],
    resultingTripStatus: 'quoted',
    needsIncidentFacts: false,
  },
  'channel.message_received': {
    trigger: 'channel.message_received',
    steps: [step('plan', 'planner', 'Plan from the message'), step('quote', 'finance', 'Price it')],
    resultingTripStatus: 'quoted',
    needsIncidentFacts: false,
  },
  'quote.accepted': {
    trigger: 'quote.accepted',
    steps: [step('invoice_deposit', 'finance', 'Issue the deposit invoice')],
    resultingTripStatus: 'accepted',
    needsIncidentFacts: false,
  },
  'payment.succeeded': {
    trigger: 'payment.succeeded',
    steps: [
      step('record_payment', 'finance', 'Record the payment'),
      step('book', 'booker', 'Hold rooms, permits and resources'),
    ],
    resultingTripStatus: 'accepted',
    needsIncidentFacts: false,
  },
  'payment.failed': {
    trigger: 'payment.failed',
    steps: [step('note_payment_failure', 'finance', 'Note the failed payment')],
    resultingTripStatus: 'accepted',
    needsIncidentFacts: false,
  },
  'incident.flight_delay': {
    trigger: 'incident.flight_delay',
    steps: [step('monitor', 'trip_monitor', 'Reorganise for the flight delay')],
    resultingTripStatus: null,
    needsIncidentFacts: true,
  },
  'incident.vehicle_breakdown': {
    trigger: 'incident.vehicle_breakdown',
    steps: [step('monitor', 'trip_monitor', 'Reorganise around the breakdown')],
    resultingTripStatus: null,
    needsIncidentFacts: true,
  },
  'incident.park_closed': {
    trigger: 'incident.park_closed',
    steps: [step('monitor', 'trip_monitor', 'Replace the closed activity')],
    resultingTripStatus: null,
    needsIncidentFacts: true,
  },
  'operator.command': {
    trigger: 'operator.command',
    steps: [step('assistant', 'operator_assistant', 'Answer the operator')],
    resultingTripStatus: null,
    needsIncidentFacts: false,
  },
  'order.applied': {
    trigger: 'order.applied',
    steps: [step('record_order_result', 'trip_monitor', 'Record the applied order')],
    resultingTripStatus: null,
    needsIncidentFacts: false,
  },
  'order.rejected': {
    trigger: 'order.rejected',
    steps: [step('record_order_result', 'trip_monitor', 'Record the rejected order')],
    resultingTripStatus: null,
    needsIncidentFacts: false,
  },
  'tourist.question': {
    trigger: 'tourist.question',
    steps: [step('travel_answer', 'travel_assistant', 'Answer the tourist')],
    resultingTripStatus: null,
    needsIncidentFacts: false,
  },
};

/** The route for a trigger. Total by construction: every trigger has an entry. */
export function route(trigger: OrchestratorTrigger): Route {
  return ROUTES[trigger];
}

/**
 * The agent a trigger is routed to first (prompt.md §10.1 "event → agent").
 * `trip.requested` starts with the Planner; the booking happens later, on payment.
 */
export function primaryAgent(trigger: OrchestratorTrigger): AgentName {
  const first = ROUTES[trigger].steps[0];
  // Every route has at least one step; `noUncheckedIndexedAccess` only needs the widening here.
  return first === undefined ? 'planner' : first.agent;
}

/** Every agent a trigger involves, in order, without duplicates. */
export function agentsFor(trigger: OrchestratorTrigger): AgentName[] {
  const seen: AgentName[] = [];
  for (const entry of ROUTES[trigger].steps) {
    if (!seen.includes(entry.agent)) seen.push(entry.agent);
  }
  return seen;
}
