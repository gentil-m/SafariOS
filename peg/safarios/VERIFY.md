# VERIFY(workpeg) — local checks are not live Workpeg verification

The package can be built locally, but the live Peg URL has not been verified. A live
check requires an approved release, installed tables, and an approved permission grant.
Do not treat a successful build or submit as proof that records reached Workpeg.

## A. Platform behaviour this Peg relies on but cannot confirm locally

| # | Item | What the Peg does | How to settle it |
|---|---|---|---|
| V1 | Workpeg grants the declared `agent_writes` inbound permission and sends the signed `permission.granted` callback. | The callback verifies the HMAC and confirms the grant key with Workpeg before storing it in KV. | Requires an approved Peg, registered callback, production secret, and a real granted permission. No manual key creation is supported. |
| V2 | `via.key = "ref"` widens the `id` argument of a `get`/`update` action to accept the exact value of `ref`. | All 6 `get_*`/`update_*` actions carry `"key": "ref"`. The key must also be one of the action's own `fields`, which is why `ref` is mapped on each one. | Needs Workpeg AI. Test: "open trip trp_…" in a new chat after the CDN upload. |
| V3 | `via.filters` narrows a `list` by a mapped field, with the argument named after the field. | 11 of the 22 actions declare filters (e.g. `list_invoices` filters by `status`, `list_permit_inventory` by `date`). | Build accepts them; only a live Workpeg AI call proves the platform offers them. |
| V4 | A 15-minute per-chat action cache. | Nothing in the Peg depends on it; noted so a demo session is restarted after a manifest change. | Open a new chat after `workpeg cdn submit`. |
| V5 | `workpeg.get_tables()` with no argument returns the active business's tables. | Every page calls it that way, then maps `alias → uuid` (a uuid belongs to one business, so it is never kept in `Store`). | Needs a signed-in dev page. |
| V6 | `add_rows(uuid, rows)` accepts a list of row payloads shaped as `{"data": {...}, "position": number}`; `data` is keyed by column id. | The development-only Admin loader wraps each literal seed row at the write boundary. The table schema uses stable snake_case column ids. | Confirmed against the current Workpeg Tables & Rows docs; the owner-only dev button still needs a successful live click to confirm the installed Peg's write permission. |
| V7 | A `number` column with `options: {"decimal_places": 0}` refuses fractions and accepts large integer amounts. | Money fields use integer cents. | Needs table creation and a controlled live write test. |
| V8 | `options: {"decimal_places": 6}` is accepted for a `number` column (used for `lat`/`lng`). | `locations.lat` / `locations.lng` are declared that way. | If the platform refuses 6, the two columns fall back to plain `number`. |
| V9 | `Table(toolbar=…, footer=…)` accepts a widget. | The trips and finance tables pass `footer=Text(…)`. | Local build accepts it; a render is only visible in a dev page. |
| V10 | `clock.now()` inside `dates.from_epoch(…, "UTC")` gives an ISO timestamp in the shape a `datetime` column wants. | `components.NewRecord.stamp()` builds `YYYY-MM-DDTHH:MM:SS.000Z` from it. | Needs a real `add_row` — that path only runs in a signed-in page. |

## B. Live activation prerequisites

The Peg does not store a backend URL, sync token, or inbound key in editable settings.
The backend writes only to the Peg's `intake` table, using the `agent_writes` grant (one
table); staff apply each envelope from the Intake page. The permission webhook stores a verified grant key in the Worker's KV binding. Therefore
the live path remains inactive until all of these are true:

1. The Worker, D1 and KV bindings exist in the production account and required secrets
   are configured there.
2. Workpeg approves the `agent_writes` permission and registers its signed callback at
   `/api/v1/workpeg/permissions`.
3. The submitted Peg version is approved, installed, and has its operator tables set up.
4. A consented tourist account is created or completes onboarding, then appears in the
   Workpeg `customers` table. Confirm the request in Workpeg's API Requests view.

An empty API Requests counter means the live write path has not been demonstrated.
Do not fill it with simulated calls or demo rows.

## C. Backend details the Peg assumes

| # | Assumption | Where |
|---|---|---|
| B1 | `POST /sync/orders/{ref}/claim` answers **409** when another session already claimed it, and the 409 body carries a message. | `pages/agent_orders.py` branches on `"409" in e.message` — the SDK's error message is `HTTP 409 …`, so this is the only signal available to a Peg. |
| B2 | `POST /sync/order-result` takes `{orderRef, status, error}` with status in `applied\|rejected\|failed`. | `pages/agent_orders.py` |
| B3 | The claim endpoint reads an optional session id. The Peg sends `{"session": "operator-page"}` in the body, because it cannot set the `x-sync-session` header. If the backend only reads the header, every tab is the same session and the 409 protection degrades to "whoever claims first wins" — which is still correct, just coarser. | `pages/agent_orders.py` |
| B4 | `GET /api/agent-logs` returns `{logs: [{logRef, runId, agent, tool, status, durationMs, tripRef, ts, …}], nextSince}`. The Peg reads exactly those fields and treats `nextSince` as the next `since`. | `pages/agent_log.py` |
| B5 | `GET /sync/status` returns `{tables: [{table, lastSyncAt, rows, lastMode}], now}`. | `pages/admin.py` |
| B9 | `POST /sync/snapshot` takes `{table, rows}` and answers `{ok, count, rejected}`. Admin pushes every table alias in definition order, each row being the Workpeg `data` dict without `sync_state`. | `pages/admin.py` `push_to_backend` |
| B10 | `POST /sync/delta` takes `{table, op: "upsert", row}` after the operator page applies a patch. | `pages/agent_orders.py` `push_delta` |
| B6 | Live writes add envelopes to `intake` with the active Workpeg grant key stored in KV; without a grant, writes fail closed. | `backend/src/workpeg/inbound-keys.ts`, `backend/src/agents/adapters/writer.ts` |

## D. Things deliberately not built, with the reason

| # | Not built | Why |
|---|---|---|
| D1 | A general-purpose `function/` half. | R5: the platform-side function listener may be off, so the UI-driven sync stays the only path the data flow relies on. The one function that exists (`function/app/main.py`) is a `post_save_hook` on `request_reviews` that only triggers the accepted-request email; if it never runs, no data is lost and the operator can still contact the tourist. It needs the deployed backend (`BACKEND_URL`) and an approved version. |
| D2 | A per-trip detail page with its own route (`/trips/[ref]`). | A Peg page gets one managed socket and one SSE stream, and the operator's work is list → inspect → change → back. A Modal does it with no navigation and no second subscription. The search manifest still links `/trips/{ref}`; that path renders the trips list (the `[ref]` is ignored), so a search hit still lands on the right page. |
| D3 | Realtime on the Agent log page. | One channel per page (R5); the page polls the backend every 20 seconds and never opens a socket. |
| D4 | `compose_reminder` as a Workpeg AI action. | `compose` needs an operator-minted abstract alias we cannot create (prompt.md §10.3). Reminders are drafted by the `remind-unpaid` skill instead, which reads `list_invoices` + `list_payments` and writes nothing. |
| D5 | Editing a money *amount* from any page. | R7: money is computed by `shared/pricing` in code. The Finance page edits statuses and due dates only; a wrong amount is answered with a new quote version. |

## E. Small platform behaviours confirmed by building

Recorded because they are easy to break later:

- A widget helper method (one whose every `return` is a widget) is **inlined**
  into `build()`, so it may contain only `if/elif/else` and `return`, and each
  argument is copied in literally — a call expression as an argument is refused.
  Every helper in `pages/` is written to that rule.
- A method that both a widget helper and a normal method call cannot exist: a
  page cannot use `self.x()` as a widget in one place and a value in another.
- `Tabs(value=…)` is a *controlled* strip. Passing a constant `0` there snaps the
  person back to the first tab on every re-render, so the pages that do not need
  a remembered tab pass no `value` at all.
- `DateInput(value=…)` refuses anything but an ISO date or `None` at **compile**
  time, and a row's date column may legitimately be empty, so date fields are a
  `TextInput` with a `YYYY-MM-DD` hint rather than a `DateInput`.
- A page field cannot be named after a method of the same class (`body`,
  `settings`), so the message text is `message_body` and the settings draft is
  `setting_draft`.
- `str.split()` does not exist in the subset (nor `.replace`, `.startswith`,
  `.format`), so a constant list of aliases is a method returning a literal list
  rather than a comma-separated string.
