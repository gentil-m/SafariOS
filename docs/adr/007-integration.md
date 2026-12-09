# ADR 007 — Wiring the real agents into the orchestrator

**Status:** accepted (17 Nov 2026)
**Context:** `backend/src/orchestrator/stub-runner.ts` fabricated tool calls. The six agents in
`agents/` were complete and tested but nothing called them. This ADR records the seam that now
connects them, what it deliberately does not do, and the four bugs the connection exposed.

## Decision 1 — the runner is a translation, not a second orchestrator

`agents/orchestrator/` already owns the run state machine: `nextStep(state)` → one agent →
`applyStep`. `OrchestratorDO` already owns the platform: SQLite persistence, one step per alarm,
idempotency per event id, the iteration cap, the step timeout, effects.

`RealAgentRunner` (`backend/src/agents/real-runner.ts`) therefore does exactly four things:

1. keeps the agents' serialisable `RunState` inside the DO's `scratch` column;
2. resolves the facts a run needs before its first step (`resolveRunFacts` from `agents/`);
3. hands Finance the correlation refs the `payment.succeeded` payload carries (see bug 2);
4. translates `{steps, effects}` into the DO's `StepOutcome`.

It computes nothing. Every number in a table came from a tool handler.

## Decision 2 — `AGENT_RUNNER` selects the runner; `stub` is kept

`AGENT_RUNNER=real` (default) builds the graph; `AGENT_RUNNER=stub` keeps the Phase-1 runner, which
the backend's own suite still asserts against because those tests are about the DO's *scheduling*
rules, not agent behaviour. The stub is never deleted.

The backend test suite pins `AGENT_RUNNER=stub` in `vitest.config.ts` so no unrelated test depends on
a model; `test/demo-e2e.test.ts` switches it to `real` before any DO is constructed.

## Decision 3 — templates are a generated module

`backend/scripts/gen-templates.mjs` compiles `seed-data/data/templates.json` into
`backend/src/generated/templates.ts`, mirroring `gen-seed-index.mjs`. A Worker cannot read the seed
folder at runtime, and a Planner run that silently sees zero templates would refuse every request.
`loadTemplates()` parses them once per isolate and throws at startup on a malformed row.

## Decision 4 — the platform projects the plan; the agents do not

`agents/` may only *add* rows (R4). A finished plan therefore arrives as validated JSON in the run's
carry, and `backend/src/agents/materialise.ts` writes `trip_steps` + `trips.itinerary_json`. Without
it a trip had a quote but no steps — nothing to book, nothing to shift, nothing on "today".

It is idempotent and **replaces the itinerary on every plan step** while leaving step rows alone: a
revision must re-price (Finance reads `trips.itinerary_json`), but rewriting steps would need
operator-approved orders.

## Decision 5 — Historical: `ORDER_APPLIER=local` closed the loop without a Peg

`agent_orders` rows are normally applied by the open operator page. In `local-seed` mode there is
none, so incidents stayed `open` forever. `backend/src/services/orders.ts` applies the orders the
contract already allows to be applied without a human — low risk *and*
`settings.auto_apply_low_risk_orders === true`. High-risk orders (anything on quotes, invoices,
payments) stay `pending`: the demo shows the operator approving a supersede, which is the truth.

The applier runs after **every** step, not only those with tool calls: the final step of a run
returns no tool call yet is the one whose effect creates the trip-status order.

**Current Workpeg-facing configuration (9 Dec 2026):** `ORDER_APPLIER=operator` and
`auto_apply_low_risk_orders=false`. Agent orders require an explicit operator approval; the
historical local demo behavior above is not enabled for the recruiter-facing Peg.

## Decision 6 — the model is stubbed at the fetch boundary

`test/demo-e2e.test.ts` replaces the model with `test/support/scripted-model.ts`, which speaks the
OpenAI-compatible chat-completions contract and is a pure function of the transcript. Everything
above it is real: the client's retry ladder, the tool loop, zod validation of every argument, the
handlers, both DOs, the pricing code.

`test/setup-llm.ts` installs an immediate `503` for the whole suite, so no test can reach a provider
by accident.

## Bugs this integration exposed (all fixed here)

1. **The iteration cap was cumulative per run.** prompt.md §4 caps one *agent run*; a step is one
   agent invocation. Against live Bedrock Mistral the Planner legitimately used its eight iterations to
   compare three comfort tiers, and the run died before Finance could price the itinerary it had
   just produced. The cap is now per step, keyed to the step index in the scratch.

2. **`payment.succeeded` never reached the Booker.** `resolveRunFacts` does not copy the payment and
   invoice refs out of the payload, so Finance looked for an *open* invoice, found none (the payment
   service had already settled it), and failed the run. `RealAgentRunner.correlationFacts` now hands
   those refs over.

3. **The step timeout was the LLM timeout.** The DO wrapped a whole step in 45 s — the budget of a
   *single* LLM call — so any step making two calls was killed and retried forever. `STEP_TIMEOUT_MS`
   (150 s) is now distinct from `LLM_TIMEOUT_MS`.

4. **Historical simulator bug:** a flight delay was applied to "now" when `arrival_at` was null. A trip created from the web
   form has no `arrival_at`; the simulator fell back to `now`, dating the delay eighteen days before
   the trip. The model read that correctly and refused to move a pickup no delay touched. The
   simulator then took the arrival from the itinerary's day-1 transfer and stopped pre-shifting the
   steps (the Trip Monitor owns that). The old simulator is no longer shipped in the Workpeg Peg.

## Decision 7 — `toolChoice: any` for Mistral Large on Converse (1 Dec 2026)

Measured on `mistral.mistral-large-2402-v1:0` in `eu-west-3`: with only `toolConfig.tools`
(`tool_choice: auto` equivalent), the model answers in prose (`stopReason=end_turn`) and sometimes
embeds faux OpenAI-style JSON tool calls in the text. Neither produces a Converse `toolUse` block, so
the harness falls back deterministically.

`BedrockClient` therefore sends `toolChoice: { any: {} }` whenever tools are offered. Because `any`
forces a tool on every turn until tools are removed, the loop ends the tool phase as soon as a
**terminal** tool succeeds (`validate_itinerary` for the planner, `create_quote_draft` for finance
once `compute_quote` has already run, and the equivalents for the other agents), then runs one final turn **without**
`toolConfig` for the wrap-up prose. A safety net still parses embedded `[{"name", "arguments"}]`
arrays in the text when they name declared tools.

## Consequences

- A live demo run costs on the order of ~230–300 k tokens on Bedrock Mistral Large
  (`mistral.mistral-large-2402-v1:0`, Converse API, typically `eu-west-3`). At on-demand list prices
  used for display in `scripts/demo-smoke.ts` (~$8/M input, ~$24/M output), budget roughly **$1–$3**
  per three-run smoke and more for a full four-run rehearsal — higher than the historic DeepSeek
  measure (~$0.07–0.10). The per-run budget warning is calibrated on measurements, not guesses.
- `AGENT_TOKEN_BUDGET` warns; it never stops a run. Stopping mid-run trades a cost problem for a
  broken demo.
- The itinerary projection is the one place the platform writes agent output as rows. Any future
  artefact an agent produces (a rebooking, a permit hold) should follow the same rule: the agent
  proposes, the platform persists, the operator approves what the contract marks as high risk.
