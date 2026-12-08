# `@safarios/agents`

The AI agent layer of Safari OS: the OpenRouter tool-calling client, the six agents, the ports the
backend implements, and the orchestrator state machine.

**Pure TypeScript.** No Worker API, no Node-only API, no `process.env` read, no ambient clock, no
randomness. It runs inside the backend's Cloudflare Worker and it tests with no Worker, no network
and a fixed clock. `test/purity.test.ts` enforces that, so it cannot quietly rot.

```
src/
  config.ts             injected configuration (models, timeout, iteration cap) — never env reads
  ports.ts              ReplicaReader · WorkpegWriter · EventBus · Clock · PaymentProvider · Logger
  time.ts               pure date/time helpers (Africa/Kigali = fixed UTC+2)
  errors.ts             typed tool failures, LLM failure reasons
  llm/openrouter.ts     fetch client + tool loop: 45 s timeout, 1 retry, fallback model, max 8 iterations
  tools/define.ts       zod tool declaration → JSON Schema + context-bound handler
  data/rows.ts          typed replica reads; skips and counts a malformed row
  domain/
    request.ts          deterministic request parsing (pax, days, budget, dates, interests, language)
    templates.ts        the four templates; ranking against a request
    itinerary-builder.ts builds an Itinerary from a template (the Planner's only source)
    quote.ts            computeQuote over an itinerary; deterministic explanation; R8 refusal text
    availability.ts     rooms/permits/vehicles/drivers/guides, from bookings *and* trip steps
    catalogue.ts        one loader for the catalogue and for a trip bundle
  agents/
    harness.ts          the shared run: prompt → tool loop → deterministic fallback → typed result
    <agent>/prompt.md   the system prompt (versioned, source of truth)
    <agent>/prompt.generated.ts  generated from prompt.md (see src/agents/README.md)
    <agent>/tools.ts    zod tools + deterministic handlers
    <agent>/index.ts    the agent + its deterministic core/fallback
  orchestrator/
    routing.ts          the event → agent routing table (§10.1)
    state-machine.ts    serialisable RunState, nextStep, applyStep, effects, idempotency
    runner.ts           the port that replaces backend/orchestrator/stub-runner.ts
  index.ts              the public surface
scripts/
  gen-prompts.ts        prompt.md → prompt.generated.ts (run by typecheck and test)
  smoke.ts              live LLM smoke, manual, not in CI
```

## The six agents and their tools

| Agent | Tools | Handler |
|---|---|---|
| **Planner** | `extract_request`, `list_itinerary_templates`, `search_locations`, `search_activities`, `search_accommodations`, `search_route_services`, `get_trajet`, `check_permit_availability`, `validate_itinerary` | all real (replica reads + `shared/itinerary.ts`); `search_route_services` reads the demo route catalogue |
| **Booker** | `check_availability`, `hold_room`, `hold_permit`, `assign_vehicle`, `assign_driver`, `assign_guide`, `release_hold` | real: availability in code, holds as new `bookings` rows, assignments as orders |
| **Finance** | `compute_quote`, `create_quote_draft`, `explain_quote`, `create_invoice`, `record_payment`, `compute_commissions`, `list_unpaid` | real: `shared/pricing` for every number |
| **Trip Monitor** | `get_trip_schedule`, `shift_transfer`, `find_free_driver`, `find_free_vehicle`, `reassign_driver`, `reassign_vehicle`, `notify_hotel`, `notify_tourist`, `propose_alternative_activity`, `mark_incident_resolved`, `escalate_to_operator` | real: orders + simulated notifications |
| **Operator Assistant** | `who_is_free`, `list_unpaid`, `draft_reminders`, `generate_report` | real: read-only plus drafts, never sends |
| **Travel Assistant** | `get_trip`, `get_today_schedule`, `get_contacts`, `get_tourist_notes`, `search_route_services` | real: read-only by construction (no write port reached) |

Every write goes through `WorkpegWriter`, which has **no update and no delete**: an agent that needs
to change a row appends an `agent_orders` row (R4).

## Money, and the two rules the suite pins

- **All money is integer cents**, computed by `shared/pricing`. The LLM never produces a number that
  reaches a quote; `Finance` reads its figures back from the tool results.
- **A route not in `trajets` is not offered.** `get_trajet` answers `offered: false` with
  `pricePerVehicleCents: null`, and a test asserts that **no `$` appears** in the refusal text.
- **A budget overrun is reported, never optimised away.** The demo's gorilla permits are $3 000 of a
  $4 000 request; the agent says it is $1 889.38 over and why.

## Running it

```bash
pnpm --filter @safarios/agents typecheck   # generates the prompts, then tsc
pnpm --filter @safarios/agents test        # 160 tests, mocked LLM, real seed data
pnpm --filter @safarios/agents gen:prompts # after editing a prompt.md
pnpm --filter @safarios/agents smoke       # LIVE model; needs OPENROUTER_API_KEY; not CI
```

## Wiring it into the backend

`createStepRunner()` returns an object with the same shape as
`backend/src/orchestrator/stub-runner.ts`'s `AgentRunner`, so `OrchestratorDO` swaps one
constructor argument:

```ts
const runner = createStepRunner();          // agents/src/orchestrator/runner.ts
const agents = createAgents(llm);           // one OpenRouterClient per request
await runner.nextStep({ state, context, agents, now: () => new Date().toISOString() });
```

The context needs the six ports, plus the templates (`seed-data/data/templates.json`) — they are
data, not a table. See `VERIFY.md` V6 and V14 for the two facts the DO must supply.

## Reading order

1. `src/agents/README.md` — why the prompts are generated modules.
2. `docs/adr/005-agent-architecture.md` — the decisions and their costs.
3. `VERIFY.md` — every unverified assumption, with how to confirm it.
