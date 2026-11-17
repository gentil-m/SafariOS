/**
 * Deterministic stub agent runner (prompt.md §4, §10.1).
 *
 * It does NOT talk to an LLM: `agents/` owns the prompts and the OpenRouter client. What it does
 * is exercise the real orchestration loop — routing a trigger to an agent, emitting tool-call
 * logs, publishing notifications, and finishing — so the DO, the realtime hub, the agent log and
 * the alarm-driven continuation can all be built and tested now.
 *
 * The plan per trigger mirrors the demo path of §10.1, which makes the backend's behaviour
 * inspectable before the agents exist:
 *   trip.requested    → planner extracts, picks a template, validates
 *   trip.message      → planner revises
 *   quote.accepted    → finance raises the deposit invoice
 *   payment.succeeded → finance records it, booker holds the resources
 *   incident.*        → trip monitor proposes and applies a fix
 *   operator.command  → operator assistant answers
 */
import type {
  AgentName,
  AgentRunner,
  NextStepInput,
  OrchestratorTrigger,
  RunnerToolCall,
  RunState,
  StepOutcome,
} from './port';

/** Trigger → agent, exactly the routing table of prompt.md §10.1. */
const ROUTES: Record<OrchestratorTrigger, AgentName> = {
  'trip.requested': 'planner',
  'trip.message': 'planner',
  'channel.message_received': 'planner',
  'quote.accepted': 'finance',
  'payment.succeeded': 'finance',
  'payment.failed': 'finance',
  'incident.flight_delay': 'trip_monitor',
  'incident.vehicle_breakdown': 'trip_monitor',
  'incident.park_closed': 'trip_monitor',
  'operator.command': 'operator_assistant',
  'order.applied': 'trip_monitor',
  'order.rejected': 'trip_monitor',
  'tourist.question': 'travel_assistant',
};

/** The deterministic tool plan per agent, one entry per step. */
const PLANS: Record<AgentName, readonly string[]> = {
  planner: ['extract_request', 'list_itinerary_templates', 'validate_itinerary'],
  finance: ['compute_quote', 'create_quote_draft', 'explain_quote'],
  booker: ['check_availability', 'hold_room', 'assign_vehicle', 'assign_driver'],
  trip_monitor: ['get_trip_schedule', 'find_free_driver', 'reassign_driver', 'notify_hotel'],
  operator_assistant: ['who_is_free'],
  travel_assistant: ['get_today_schedule'],
};

function toolDuration(tool: string): number {
  // Deterministic but distinct per tool, so a log list is readable in the demo.
  let sum = 0;
  for (let index = 0; index < tool.length; index += 1) sum += tool.charCodeAt(index);
  return 20 + (sum % 180);
}

export class StubAgentRunner implements AgentRunner {
  readonly name = 'stub';

  route(trigger: OrchestratorTrigger): AgentName {
    return ROUTES[trigger];
  }

  async nextStep(input: NextStepInput): Promise<StepOutcome> {
    const { state } = input;
    const plan = PLANS[state.agent];
    const tool = plan[state.stepIndex];

    if (tool === undefined) {
      // The plan is exhausted: the run is done.
      return {
        kind: 'done',
        status: 'succeeded',
        iterations: 0,
        scratch: state.scratch,
        toolCalls: [],
        effects: [],
        message: null,
        usedFallback: false,
      };
    }

    const call: RunnerToolCall = {
      tool,
      input: { trigger: state.event.trigger, runId: state.runId },
      output: { ok: true, stub: true },
      status: 'ok',
      durationMs: toolDuration(tool),
    };

    const isLast = state.stepIndex + 1 >= plan.length;
    return {
      kind: isLast ? 'done' : 'continue',
      status: isLast ? 'succeeded' : 'running',
      iterations: 1,
      scratch: { ...state.scratch, lastTool: tool, stepsDone: state.stepIndex + 1 },
      toolCalls: [call],
      effects:
        isLast && state.tripRef !== null
          ? [
              {
                kind: 'notify_tourist',
                level: 'info',
                title: 'Your trip is being prepared',
                body: `${state.agent.replace(/_/g, ' ')} finished its checks.`,
              },
            ]
          : [],
      message: null,
      usedFallback: false,
    };
  }
}

/** A runner that always fails after N steps, used to test the failure and fallback paths. */
export class FailingAgentRunner implements AgentRunner {
  readonly name = 'failing';

  private readonly failAtStep: number;

  constructor(failAtStep = 1) {
    this.failAtStep = failAtStep;
  }

  route(): AgentName {
    return 'planner';
  }

  async nextStep(input: NextStepInput): Promise<StepOutcome> {
    if (input.state.stepIndex >= this.failAtStep) {
      return {
        kind: 'fail',
        status: 'failed',
        iterations: 0,
        scratch: input.state.scratch,
        toolCalls: [],
        effects: [],
        message: 'Simulated failure.',
        usedFallback: false,
      };
    }
    return {
      kind: 'continue',
      status: 'running',
      iterations: 1,
      scratch: input.state.scratch,
      toolCalls: [],
      effects: [],
      message: null,
      usedFallback: false,
    };
  }
}

/** Builds a fresh run state for an event; exported for the tests. */
export function initialRunState(input: {
  runId: string;
  agent: AgentName;
  event: RunState['event'];
}): RunState {
  return {
    runId: input.runId,
    tripRef: input.event.tripRef,
    agent: input.agent,
    event: input.event,
    stepIndex: 0,
    iterations: 0,
    scratch: {},
    status: 'running',
  };
}
