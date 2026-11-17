# ADR 005 — The agent layer: prompts, tools, ports and a resumable orchestrator

- **Date:** 17 Nov 2026
- **Status:** Accepted
- **Deciders:** the agents worker (proposal); the lead owns `shared/` and the merge
- **Related:** ADR 001 (money in integer cents), `prompt.md` §4, §9, §10, §14, §18

## Context

`prompt.md` asks for six AI agents that plan, book, price and follow trips, with three hard rules:

- **R7** — the AI never invents a price, a booking or an availability: the model proposes, code
  validates and executes, and all money is computed in integer cents by `shared/pricing`;
- **R4** — agents change existing rows **only** by adding `agent_orders` rows, which the open
  operator page applies;
- **R8** — a route missing from `trajets` is never priced: the agent says it is not offered.

It also imposes Worker limits: a request must stay short, so a multi-step run lives in
`OrchestratorDO`, one step per alarm, with **max 8 tool iterations**, a **45 s timeout with one
retry**, a **fallback model**, and a **deterministic fallback** so the demo never blocks (§4, §10.1).

Three problems have to be solved at once:

1. **The model cannot be trusted with money.** Any design where the LLM's text carries the price is
   disqualified, and any design where the LLM *computes* a total is worse.
2. **A Worker is not a process.** A run cannot be an `await` that takes a minute; it must be a
   serialisable state machine that survives eviction and resumes on an alarm.
3. **The demo must not depend on the network.** A hackathon demo with a flaky LLM is a failed demo.

## Decision

### 1. Prompts and tools are data; the model only chooses among them

Each agent is one `prompt.md` (versioned, first line `<!-- prompt: <name>@<n> -->`) plus one
`tools.ts` of zod-declared tools with **deterministic handlers**. Handlers are the only place that
touches the ports. The model's entire contribution is: which tool to call, with what arguments, and
what prose to write at the end.

Every structured result is read **from a tool result, never from prose**:

- the Planner's itinerary comes from the `validate_itinerary` tool, i.e. from an itinerary
  `shared/itinerary.ts` accepted — a prose answer with a nice itinerary but no validating call is
  discarded and the deterministic path runs instead;
- the Finance numbers come from `compute_quote` / `create_quote_draft` results;
- the Trip Monitor's decisions come from the orders it actually created.

### 2. Every agent has a deterministic fallback that is the *same code* as its core

This is the decision that makes both R7 and problem 3 disappear:

| Agent | Deterministic core (also its fallback) |
|---|---|
| Planner | `planDeterministically` — rank templates, adapt dates/pax, validate, lower the tier, drop options |
| Finance | `financeDeterministically` — `computeQuote` in code; the explanation is formatted from the quote lines |
| Booker | `bookDeterministically` — hold rooms, hold permits, assign the first free vehicle/driver/guide |
| Trip Monitor | `reorganiseDeterministically` — the three incident recipes, step by step |
| Operator Assistant | `answerCommandWithClock` — the three MVP commands from the replica |
| Travel Assistant | `answerTourist` — today's programme, contacts, price, dates |

Because the fallback *is* the core, the two paths cannot disagree: the LLM path is the fallback plus
the model's choice of arguments and its prose. A test asserts the same total (588 938 cents) from
both paths.

### 3. Budget overrun is reported, never optimised away

`budget_exceeded` is deliberately **not** a blocking violation. The demo's gorilla permits are $3 000
of a $4 000 request, and the honest answer is "this is $1 889.38 over; here is why". Blocking would
make the agent refuse a perfectly good trip; silently downgrading would be worse.

Blocking codes are the structural ones: `route_not_offered`, `permit_unavailable`,
`rooms_unavailable`, `night_not_near_park`, `max_driving_exceeded`, `activity_overlaps_transfer`,
`dates_inconsistent`, `unknown_reference`.

### 4. The orchestrator is a pure state machine, and idempotency is per event id

`RunState` is plain JSON (no class instances, no functions). `nextStep(state)` returns either
`run_step` (one agent, one alarm) or `done`/`wait`. `applyStep` folds the outcome back in. The DO
persists the state, performs the effects, and re-arms its alarm.

`startRun(event, deps)` consults an injected `EventLedger` and returns the existing run for an
`eventId` it has already seen, with `deduplicated: true`. The backend's `event_id UNIQUE` column is
the second layer; neither is a single point of failure.

### 5. Availability reads two signals, not one

A resource is busy when either a live `bookings` row covers the day **or** another trip's
`trip_steps` assigns it in an overlapping window. The demo's first incident depends on the second
signal: after the delay Eric is on a walk-in job with no booking row for it. `isResourceFree`
compares a **precise window** when the caller has one, which is what makes "the driver is free at
15:20" answerable at all.

### 6. No `process.env`, no Node API, no `.md` import

Configuration arrives as an explicit `OpenRouterConfig` (`readOpenRouterConfig` maps the host's
environment onto it and fails loudly on a missing key/model). Prompts are generated into
`prompt.generated.ts` by `scripts/gen-prompts.ts` so the same code path works in Workers (esbuild),
Vitest (Vite) and `tsx` — see `src/agents/README.md` and VERIFY V1.

## Consequences

**Good**

- R7 is structural: there is no code path where a model-produced number can reach a quote. The
  Finance explanation is the only model-authored text near money, and it is checked against the quote
  by construction (it is written from the quote's own lines on the fallback path).
- R8 is testable at the tool boundary: `get_trajet` returns `offered: false` with
  `pricePerVehicleCents: null`, and a test asserts that **no `$` appears** in the refusal text.
- The demo cannot be blocked by the LLM: every agent has a deterministic path, each of which writes
  the same rows and emits the same events as the LLM path.
- The package has no platform dependency at all: 149 tests run with no Worker, no network and a
  fixed clock.
- The DO integration is a port (`OrchestratorStepRunner`), not a rewrite: `createStepRunner()`
  replaces `StubAgentRunner`.

**Bad / accepted costs**

- Two code paths per agent (LLM and deterministic) must both be tested — the suite does, and the
  deterministic path is the one the incident scenarios exercise.
- The deterministic Planner cannot invent a new itinerary; it can only adapt the four templates.
  That is R12, but it does mean a genuinely novel request ends in "not offered" rather than a
  creative answer.
- An over-budget trip is shown with its overrun rather than quietly made cheaper, which is right for
  the demo and arguably right for the business, but it does mean Finance must explain rather than
  solve.
- The `prompt.generated.ts` step is a build step that can go stale; `test/prompts.test.ts` compares
  every prompt byte for byte, so staleness fails the suite rather than shipping.

## Alternatives considered

1. **Let the model produce the itinerary JSON and validate afterwards only.** Rejected: it makes the
   model the author of the prices and the availability, which R7 forbids, and a malformed itinerary
   would reach validation as a crash rather than a typed violation.
2. **One long `await` per run inside the request.** Rejected: prompt.md §4 requires step-by-step
   execution in `OrchestratorDO` with alarms, because a run can exceed the request limit.
3. **The OpenRouter SDK.** Rejected: it adds weight to the Worker bundle for one POST, and a plain
   `fetch` client makes the retry/timeout/fallback ladder explicit and testable against a fake
   `fetch`.
4. **Idempotency only in the DO.** Rejected: `startRun` must be safe even when called from a
   different entry point (a test, a script, a future route), and a ledger interface costs nothing.
5. **Treating `budget_exceeded` as blocking.** Rejected: it would make the agent refuse the demo's
   trip rather than explain the permits (see §3 above).
6. **Importing `prompt.md?raw`.** Rejected: works in Vite only; see VERIFY V1.
