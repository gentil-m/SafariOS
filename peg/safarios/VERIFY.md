# VERIFY(workpeg) — unconfirmed platform behaviour, and the contract gaps found

Every item below is either something this Peg assumes without being able to test
it, or a mismatch with the backend contract that the backend owner has to settle.
Nothing here is a silent workaround: each one names what the Peg does today.

## A. Platform behaviour this Peg relies on but cannot confirm locally

| # | Item | What the Peg does | How to settle it |
|---|---|---|---|
| V1 | `create_inbound_key` needs the `inbound` **scope granted to the business**, not just declared. | `workpeg.json` declares `"scopes": ["inbound"]`. The Admin page calls `create_inbound_key` and, on any refusal, shows a message naming the grant. | Needs an approved Peg + the business grant. Test: Admin → Inbound keys → Create key. A 403 with "lacks the inbound scope" means the grant is missing, not the code. |
| V2 | `via.key = "ref"` widens the `id` argument of a `get`/`update` action to accept the exact value of `ref`. | All 6 `get_*`/`update_*` actions carry `"key": "ref"`. The key must also be one of the action's own `fields`, which is why `ref` is mapped on each one. | Needs Workpeg AI. Test: "open trip trp_…" in a new chat after the CDN upload. |
| V3 | `via.filters` narrows a `list` by a mapped field, with the argument named after the field. | 11 of the 22 actions declare filters (e.g. `list_invoices` filters by `status`, `list_permit_inventory` by `date`). | Build accepts them; only a live Workpeg AI call proves the platform offers them. |
| V4 | A 15-minute per-chat action cache. | Nothing in the Peg depends on it; noted so a demo session is restarted after a manifest change. | Open a new chat after `workpeg cdn submit`. |
| V5 | `workpeg.get_tables()` with no argument returns the active business's tables. | Every page calls it that way, then maps `alias → uuid` (a uuid belongs to one business, so it is never kept in `Store`). | Needs a signed-in dev page. |
| V6 | `add_rows(uuid, rows)` inserts a literal list of dicts, each dict being one row's `data`, and the list form is not wrapped in `{"data": …}`. | `generated/seed.py` passes its own `seed_rows_*()` lists straight to `add_rows`. | Needs a signed-in dev page with the tables created. |
| V7 | A `number` column with `options: {"decimal_places": 0}` refuses a fractional value and accepts a 13-digit integer. | Money columns are `min: 0, decimal_places: 0`; a demo quote is up to 7 digits of cents. | Needs table creation on the platform. |
| V8 | `options: {"decimal_places": 6}` is accepted for a `number` column (used for `lat`/`lng`). | `locations.lat` / `locations.lng` are declared that way. | If the platform refuses 6, the two columns fall back to plain `number`. |
| V9 | `Table(toolbar=…, footer=…)` accepts a widget. | The trips and finance tables pass `footer=Text(…)`. | Local build accepts it; a render is only visible in a dev page. |
| V10 | `clock.now()` inside `dates.from_epoch(…, "UTC")` gives an ISO timestamp in the shape a `datetime` column wants. | `components.NewRecord.stamp()` builds `YYYY-MM-DDTHH:MM:SS.000Z` from it. | Needs a real `add_row` — that path only runs in a signed-in page. |

## B. Backend contract gap — the one thing that blocks the sync pages

**The Peg cannot send `X-Sync-Token`.** The SDK's `http.*` accepts exactly two
keywords, `auth=` and `credentials=`, and `auth=` is emitted as
`Authorization: Bearer <value>` (verified in `workpeg-runtime.js`,
`guardedRequest`). A widget cannot set a custom header, and the manifest has no
place to declare one.

The backend (`backend/src/middleware/auth.ts`) reads the header `x-sync-token`,
and its CORS answer allows only `content-type, x-sync-token, verif-hash`.

So, for these four calls to work from the Peg, the backend needs both:

1. `requireSyncToken` to accept `Authorization: Bearer <SYNC_TOKEN>` as an
   alternative to `X-Sync-Token` (either credential, same constant-time compare);
2. `access-control-allow-headers` to include `authorization`.

Affected calls — every one is written today with `auth=self.token()`, i.e.
`Authorization: Bearer <value from settings.sync_token>`:

| Page | Call |
|---|---|
| Inbox | `POST {backend_url}/api/sim/channel-message` |
| Agent log | `GET {backend_url}/api/agent-logs?limit=100&since=` |
| Agent orders | `POST {backend_url}/sync/orders/{ref}/claim`, `POST {backend_url}/sync/order-result`, `POST {backend_url}/sync/delta` (after apply) |
| Admin | `GET {backend_url}/sync/status`, `POST {backend_url}/sync/snapshot` (Push to backend) |

Until the backend accepts it, those four pages render and explain the refusal
(`failure.message` is shown as-is) instead of failing silently. Nothing else in
the Peg depends on the token.

**Decision needed from the lead/backend owner**, not from the Peg side.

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
| B6 | `POST /api/sim/*` answers with `runId` (nullable) so the page can tell the operator what to watch. Answers without it still render. | `pages/simulator.py`, `pages/inbox.py` |
| B7 | `POST /api/sim/flight-delay` takes `hours` as a **number**, not a string. The page converts the text field with `float()`. | `pages/simulator.py` |
| B8 | `POST /api/sim/park-closed` takes an ISO `date`. | `pages/simulator.py` |

## D. Things deliberately not built, with the reason

| # | Not built | Why |
|---|---|---|
| D1 | A `function/` half and a `post_save_hook`. | R5: the platform-side function listener may be off, so the UI-driven sync is the only path we may rely on. A hook that silently never runs is worse than no hook. The deliverable is optional. |
| D2 | A per-trip detail page with its own route (`/trips/[ref]`). | A Peg page gets one managed socket and one SSE stream, and the operator's work is list → inspect → change → back. A Modal does it with no navigation and no second subscription. The search manifest still links `/trips/{ref}`; that path renders the trips list (the `[ref]` is ignored), so a search hit still lands on the right page. |
| D3 | Realtime on the Agent log page. | One channel per page (R5), and the backend exposes polling (`?since=`) as the documented fallback. The page polls every 2 s and never opens a socket. |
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
