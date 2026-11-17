# VERIFY — unverified assumptions in `@safarios/agents`

Every assumption this package makes that could not be confirmed from the repo, the installed SDK or
the official docs, in the form prompt.md §18 asks for. Each entry says **what is assumed**, **why it
matters**, and **how to confirm it**.

Legend: 🔴 blocks the demo if wrong · 🟠 degrades a feature · 🟢 cosmetic / already handled defensively.

---

## V1 🟠 — A Workers bundle needs a `Text` rule for `.md` (or the generated prompt modules)

- **Assumption.** The backend bundles `@safarios/agents` with esbuild (Wrangler). Importing a `.md`
  file as text needs `rules: [{ "type": "Text", "globals": ["**/*.md"] }]` in `wrangler.jsonc`.
- **What we did instead.** No `.md` is imported by `src/`. `scripts/gen-prompts.ts` generates
  `prompt.generated.ts` (a string literal) next to every `prompt.md`, and `index.ts` imports that.
  This works in esbuild, Vite (Vitest) and Node ESM (`tsx`) with no bundler rule at all.
- **Why it matters.** If someone later "simplifies" this back to `import ... from './prompt.md?raw'`,
  the Worker build breaks and `tsx` fails with `ERR_UNKNOWN_FILE_EXTENSION`.
- **Confirm.** `pnpm --filter @safarios/backend dry-run` after wiring the agents in; and
  `pnpm --filter @safarios/agents smoke` (which runs through `tsx`).
- **Guarded by.** `test/prompts.test.ts` asserts every `prompt.md` matches its generated module.

## V2 🔴 — OpenRouter tool-calling wire shape

- **Assumption.** `POST {baseUrl}/chat/completions` with `Authorization: Bearer`, body
  `{ model, messages, tools: [{ type: 'function', function: { name, description, parameters } }],
  tool_choice: 'auto' | 'none', temperature, stream: false }`, and a response whose
  `choices[0].message` carries `content` and/or `tool_calls[].function.{name,arguments}` where
  `arguments` is a **JSON string**.
- **Why it matters.** The whole loop depends on it.
- **Confirmed against.** https://openrouter.ai/docs (Chat Completions + Tool Calling), 17 Nov 2026.
  The shape is the OpenAI-compatible one OpenRouter documents.
- **Unverified details.** (a) whether `tool_choice: "none"` is accepted by every model — we only use
  it for the forced wrap-up turn, and a model that rejects it makes that turn fail, which the
  fallback absorbs; (b) whether `usage` is always present — it is treated as optional.
- **Confirm.** Run `pnpm --filter @safarios/agents smoke` with a real key.

## V3 🟠 — `Retry-After` semantics on 429

- **Assumption.** `Retry-After` is either a number of **seconds** or an HTTP date, and honouring it
  is safe.
- **Why it matters.** A rate limit during the demo must not stall the run.
- **Handled defensively.** `parseRetryAfter` accepts both forms and **caps** the wait at 2 000 ms
  (`RETRY_AFTER_MAX_MS`), so a `Retry-After: 120` costs 2 s, not 2 min. After the cap the client
  retries anyway; a second 429 moves on to the fallback model.
- **Confirm.** OpenRouter's rate-limit documentation (headers are not documented in detail).

## V4 🟢 — `HTTP-Referer` / `X-Title` attribution headers

- **Assumption.** These are the documented OpenRouter app-attribution headers and are optional.
- **Handled defensively.** They are only sent when `OPENROUTER_REFERER` is set, and they carry no
  secret. If the names are wrong the gateway ignores them.

## V5 🟠 — Which models support tool calling

- **Assumption.** Whatever `OPENROUTER_MODEL` / `OPENROUTER_MODEL_FALLBACK` name supports the
  `tools` parameter.
- **Why it matters.** A model without tool support returns prose, never a `tool_calls` array, and the
  Planner cannot build anything — the run degrades to the deterministic fallback.
- **Deliberately not hard-coded** (prompt.md §6.4: no model names in code). The host must pick from
  https://openrouter.ai/models?supported_parameters=tools.
- **Confirm.** At configuration time; the smoke script prints the model it used.

## V6 🟠 — `templates.json` is not a table, so the host must inject it

- **Assumption.** The backend loads `seed-data/data/templates.json` and passes it as
  `AgentContext.templates`. There is no `templates` table in `shared/src/schema/tables.ts` and the
  agents may not read files.
- **Why it matters.** Without templates the Planner refuses everything ("no itinerary template is
  configured"), by design rather than by inventing one (R12).
- **Confirm.** `backend` seeding code (it already generates `seed-tables.ts`); the templates file is
  a documented side-car there (`SIDE_CARS`).
- **Not a contract change request:** the four templates are operator data, and the contract
  deliberately has no table for them. If the lead wants them in the replica, that is a `shared/`
  change and needs their sign-off.

## V7 🟠 — `permit_inventory` has no `ref` in the agents' view

- **Assumption.** The Booker's "raise the held count" order can address an inventory row by its
  `permit_type_ref` rather than by a `ref`.
- **Why it matters.** The order is advisory: the operator page applies it. If the page requires a
  `ref`, the order will be rejected and the held count simply stays as the seed had it — bookings are
  still correct, the inventory tally is not.
- **Confirm.** With the Peg worker: `agent_orders.target_ref` for `permit_inventory` must resolve
  through the table's `via.key`. If not, the fix is to add `ref` to the projected
  `PermitAvailability`, which is a `shared/` change (see the handoff report).

## V8 🟠 — Availability must consider `trip_steps`, not only `bookings`

- **Assumption.** A driver or vehicle is busy when **another trip's `trip_steps`** assigns it, even
  if no `bookings` row covers that window. The demo's first incident depends on exactly this: after a
  4-hour delay Eric is on a walk-in job 13:00–19:00 with no booking row for it.
- **Why it matters.** Without it the Trip Monitor would conclude "the assigned driver is still free"
  and the demo would not reassign anybody.
- **Implemented.** `busyWindowsFor` reads both signals; `isResourceFree` compares a precise window
  against them. `test/tools.test.ts` and `test/demo-scenario.test.ts` pin the expected driver.
- **Risk.** If the backend's replica does not carry other trips' steps, this degrades to
  bookings-only. It reads the copy of the Tables, so it will.

## V9 🟢 — Timezone: Africa/Kigali is a fixed UTC+2

- **Assumption.** Rwanda has no daylight saving, so `KIGALI_OFFSET_MS = 2h` is exact.
- **Handled.** All local-time conversions go through `src/time.ts`; no `Intl`/timezone database is
  used, which also keeps the package free of ICU-dependent behaviour in Workers.

## V10 🟠 — The trip's itinerary is the source of truth for pricing, not the `trip_steps` rows

- **Assumption.** `trips.itinerary_json` is what Finance prices. `trip_steps` is what the Booker and
  the Trip Monitor read (assignments) and what orders target.
- **Why it matters.** The two are written by different steps; if the Planner's itinerary and the
  steps diverge, the quote and the booking plan describe different trips.
- **Mitigation.** The Planner writes the itinerary; deriving `trip_steps` from it is the backend's
  job (it owns the `trip_steps` rows). Recorded here so the backend owner knows the split.

## V11 🟢 — A `bookings` row uses two date conventions

- **Assumption.** A multi-day hold is `date_from` inclusive → `date_to` exclusive (shared's
  convention); a single-day permit/guide hold is a zero-length range `date → date`.
- **Evidence.** Both shapes exist in `seed-data/data/bookings.json`.
- **Handled.** `coversDay` accepts both; `coversDate` implements the shared convention. `bookingDays`
  documents the split.

## V12 🟠 — `agent_orders` risk classification is shared's, not the model's

- **Assumption.** `classifyRisk` from `shared/orders.ts` decides low/high. Any order touching a money
  column, a `quotes`/`invoices`/`payments` table, a delete or a cancellation is **high** risk.
- **Why it matters.** R6 human validation. A price change never applies itself.
- **Consequence.** The Trip Monitor's park-closure order on `trip_steps.activity_ref` is classified
  by that rule; the price change itself is a separate Finance order that is always high risk. This is
  intentional and tested.

## V13 🟢 — No streaming

- **Assumption.** The Worker drives step by step with alarms, so whole turns are what it wants.
- **Handled.** `stream: false` is always sent; no SSE parsing code exists to go wrong.

## V14 🟠 — The backend's `OrchestratorDO` must pass `step_kind` in the run facts

- **Assumption.** The Finance agent is routed three different jobs (price, invoice, record payment)
  by the same `agent` name, so the step tells it which one it is via a `step_kind` fact.
- **Why it matters.** Without it, `quote.accepted` would be answered with a *new quote* rather than a
  deposit invoice.
- **Handled in this package.** `factsFor(state, step)` always sets `step_kind`.
  `createStepRunner()` does it for the DO. If the DO builds its own facts, it must do the same.

## V15 🟢 — Idempotency is enforced in two places, both needed

- **Assumption.** The DO keeps `event_id UNIQUE`; `startRun()` here also consults a ledger.
- **Why it matters.** A retried webhook must not price or book twice.
- **Handled.** `EventLedger` is an injected interface; `createMemoryLedger()` exists for tests. The
  backend passes a SQLite-backed ledger. Both layers are idempotent on the same key, so neither is a
  single point of failure.
