# VERIFY(workpeg) — unverified platform assumptions collected in `shared/`

Every entry is an assumption the contract relies on that could NOT be confirmed from the
installed SDK source (`.venv/lib/python3.14/site-packages/workpeg/`) or from the docs available
at the time of writing. Nothing here blocks Phase 0: each item has a documented workaround, and
each one is marked in the code with a `// VERIFY(workpeg): ...` comment.

Rule: when an item is confirmed, update this file and the code comment in the same commit.
`shared/` never invents a Workpeg API: it only describes rows and columns, never calls one.

---

## Still open

### V5 — replica-only `sync_state` must not be pushed to Workpeg

- **Assumption**: sending an extra `sync_state` column to a Workpeg table that does not declare
  it fails the write (or is silently ignored).
- **Why unverified**: undocumented for the inbound-row endpoint.
- **Workaround**: `workpegColumns()` filters `replicaOnly` columns out, and `TABLES` metadata
  marks `sync_state` as replica-only, so the generator never emits it for the Peg.
- **Code**: `shared/src/schema/common.ts` (`COMMON_COLUMNS`, `workpegColumns`).

### V7 — default tax rate and Rwanda VAT scope

- **Assumption**: `tax_pct` defaults to 18 % (Rwanda VAT) and applies to
  `(partner costs + margin)`.
- **Why unverified**: the applicable rate for tourism services and the taxable base (does the
  margin carry VAT, are park permits VAT-exempt?) must be confirmed by the operator/accountant.
- **Workaround**: the rate is a `settings` row, not a constant; the default only applies when
  the operator has not set one.
- **Code**: `shared/src/settings.ts` (`DEFAULT_TAX_PCT`).

### V8 — Flutterwave webhook shape (backend boundary, listed for completeness)

- **Assumption**: header `verif-hash`, body `{ event, data: { id, tx_ref, flw_ref, amount,
  currency, status } }`.
- **Why unverified**: Flutterwave's current docs were not consulted in this phase.
- **Workaround**: `shared/src/api/tourist.ts` declares the schema we will validate against; the
  backend must re-verify the transaction server-side before marking a payment paid.
- **Code**: `shared/src/api/tourist.ts` (`flutterwaveWebhookSchema`).

### V9 — `number` ranges are enforced by Workpeg, so metadata must match the zod rules

- **Assumption**: `number` columns accept `options: {min, max, decimal_places}` and the platform
  rejects out-of-range values, so declaring `decimal_places: 0` on money columns means a
  fractional cent can never reach the table.
- **Why unverified**: the rejection behaviour is documented for the platform but we have not
  exercised it on a `dv-` table; a silent coercion (rounding instead of rejecting) would be
  invisible from TypeScript.
- **Workaround**: `shared/` validates every amount with `centsSchema` (`.int()`) before writing,
  so a fractional value is caught in our code even if Workpeg tolerated it. The metadata is a
  second line of defence, never the only one.
- **Code**: `shared/src/schema/common.ts` (`defaultNumberOptions`, `ColumnMeta.numberOptions`).

### V10 — `datetime` `metadata` refine for date-only and time-of-day columns
- **Assumption**: `datetime` is an ISO 8601 string, optionally refined with
  `metadata: {datatype: "date" | "time"}`.
- **Why unverified**: our contract stores calendar dates (`YYYY-MM-DD`) and schedule times
  (`HH:MM`) in plain `text` columns instead, exactly as §7 lists them. If the Peg later wants
  real `datetime` columns for those fields, the metadata key must be checked against the SDK.
- **Workaround**: `ColumnMeta.datetimeMetadata` exists in the metadata model but no table sets
  it; a date/time column stays `text` + a zod `isoDateSchema` / `timeOfDaySchema`.
- **Code**: `shared/src/schema/common.ts` (`ColumnMeta.datetimeMetadata`).

---

## Resolved by the verified facts of prompt.md §7 (SDK 0.167.0)
These were open in the first draft of the contract and are now settled; the notes are kept so
the reasoning is not lost.

| # | Assumption | Resolution |
|---|---|---|
| V1 | `currency` column type holds an amount | **`currency` is an ISO-4217 code (`"USD"`), never an amount.** Money is `number` + integer cents with `decimal_places: 0`. `ColumnUnit` still carries `cents`, and no table declares a `currency` column. |
| V2 | `mutable_select` config unknown | Config is `options: {choices: [{ref, tag}]}`, the row stores the `ref`, non-ref values are rejected. We still prefer `text` + zod enums (portable, unit-testable), and `enumValues` in the metadata lets the Peg render a dropdown. |
| V3 | `datetime` write format unknown | `datetime` is an ISO 8601 string, optionally refined by `metadata` to `date`/`time`/`deadline`. All our datetimes are ISO strings end to end. |
| V4 | inbound-row payload shape unknown | `POST /v1/inbound/rows/`, `Authorization: Bearer wpin_<key>`, body **exactly** `{"data": {<column id>: <value>}}`, optional `Idempotency-Key` (the only crash-safe retry), 256 KiB cap, `201 {id, business, table}`, never echoes row data; a request carrying an `Origin` header is refused. |
| V6 | `create_table` signature unknown | `workpeg.create_table({name, alias, namespace, permission, columns: [{id, name, type, position, required}]})`, idempotent on Admin mount; `add_rows` exists for bulk seeding; `update_row` **replaces** the whole `data` payload (never a merge). |

---

## Not assumed (deliberately absent from `shared/`)

- No Workpeg read API, no long-lived server key, no `WORKPEG_PK` usage: §7 states the Tables API
  refuses both. `shared/` never models a read path from Workpeg.
- No outbound host declaration and no CSP `connect-src`: there is none in the manifest, so
  `http.*` can reach any backend host (it only refuses Workpeg hosts). The backend's CORS
  headers are the whole contract.
- No generated Python: in this phase `pnpm gen` only prints a TODO. The generator will emit
  `seed.py` (page class with `seed_rows()` methods returning literal lists), never module-level
  data structures, because the Peg's Python subset only allows string/number/boolean constants.
