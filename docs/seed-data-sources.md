# Seed data — content, shape and what must be verified

`seed-data/data/*.json` is the synthetic demo dataset: realistic-looking Rwanda tourism records,
loaded into Workpeg only through the explicit owner action in the isolated development Peg, and
into the replica in `DATA_MODE=local-seed`. Never load these records into the production business.
This page records what the data is, why it is shaped that way, and every value a human must
confirm before the demo.

Run `pnpm --filter seed-data validate` after any edit; `pnpm gen` rewrites the generated Python,
and `pnpm --filter seed-data test` re-checks the invariants below.

---

## 1. Files

### 1.1 One file per contract table (22)

Each file is a JSON array of rows, validated against `TABLES[alias].rowSchema` in
`shared/src/schema/tables.ts` (the frozen contract — nothing is re-declared in `seed-data/`).

| File | Rows | What it holds |
|---|---:|---|
| `locations.json` | 10 | Kigali, KGL airport, Musanze, Volcanoes NP, Rubavu, Karongi, Nyungwe NP, Akagera NP, Huye, Rubavu–Goma border |
| `trajets.json` | 22 | 11 fixed routes × 2 vehicle types, with `notes_touriste` on every row |
| `parks.json` | 3 | Volcanoes, Nyungwe, Akagera |
| `permit_types.json` | 3 | Gorilla, golden monkey, chimpanzee |
| `permit_inventory.json` | 15 | Permits per date; one day intentionally sold out |
| `activities.json` | 11 | Treks, canopy walk, game drive, boat trips, city tour, Memorial, coffee visit |
| `accommodations.json` | 17 | Fictional partners, budget/mid/luxury per area |
| `vehicles.json` | 5 | 4 × 4x4 (one in maintenance) + 1 minibus |
| `drivers.json` | 5 | Rwandan names, EN/FR/RW/SW, statuses |
| `guides.json` | 4 | Certified per park, day rates |
| `customers.json` | 8 | The demo tourist plus seven others |
| `trips.json` | 8 | All seven statuses, all four channels |
| `trip_steps.json` | 64 | Transfers, activities, nights with rooms |
| `quotes.json` | 8 | Quote versions, money computed by `shared/src/pricing.ts` |
| `bookings.json` | 10 | Room / permit / vehicle / driver / guide holds |
| `invoices.json` | 8 | Two unpaid (one overdue) for the "remind unpaid" demo |
| `payments.json` | 6 | Succeeded, failed and pending |
| `channel_messages.json` | 8 | WhatsApp / email / web / phone inbox |
| `incidents.json` | 3 | One per incident type |
| `agent_orders.json` | 5 | Pending, applied, failed; low and high risk |
| `agent_logs.json` | 8 | Audit trail incl. one timeout |
| `settings.json` | 8 | The eight known settings |

**237 rows** across the 22 contract tables (the brief's budget was ~250). The Peg loader also
adds three synthetic internal request-review rows when that optional table exists.

### 1.2 Three ancillary files that are not table rows

| File | Contents |
|---|---|
| `templates.json` | 4 itinerary templates. **There is no contract table for these** — see §3.1 |
| `demo-scenario.json` | The demo fixtures the incident scenario tests read. Documented in the file itself and in §4 |
| `_sources.json` | Machine-readable list of every `_verify: true` value (107 entries). This document summarises it; the file is what the validator checks |

### 1.3 `_verify` annotations

A row whose price, duration or rate needs confirming carries `"_verify": true`. The contract's
row schemas are `z.strictObject`, so **annotation keys are stripped at load time** (they are never
columns, never reach zod, never reach the generated Python). `_sources.json` must contain an entry
for every annotated row; the validator enforces both directions.

---

## 2. Rules the data follows

### 2.1 Money is integer US cents

Every `*_usd`, `*_usd_per_person`, `*_usd_per_night`, `*_usd_foreign` and `trajets.prix_usd` value
is an integer number of cents (`12000` = $120.00). See `docs/adr/001-money-integer-cents.md`. The
validator rejects a non-integer, and the generator emits bare integers (`"prix_usd": 12000`), so
the value cannot acquire a decimal point on the way to Python.

**Quote arithmetic is computed, not typed.** `subtotal`, `margin`, `tax`, `total` and `deposit` in
`quotes.json` come from `computeQuote` in `shared/src/pricing.ts` with the seeded settings
(15 % / 18 % / 30 %). The tests re-derive `margin = round(subtotal × 15 %)`,
`tax = round((subtotal + margin) × 18 %)` and `deposit = round(total × 30 %)` from the stored
numbers, so a hand edit that breaks the chain fails a test.

### 2.2 Refs

Every row carries `ref = <prefix>_<ULID>` using the per-entity prefixes from
`shared/src/ids.ts` (`trp`, `cus`, `quo`, `inv`, `pay`, `bkg`, `inc`, `msg`, `stp`, `ord`)
and the table-level prefixes the contract's `TABLE_REF_GENERATORS` uses (`loc`, `tjt`, `prk`,
`pmt`, `pin`, `act`, `acc`, `veh`, `drv`, `gde`, `log`, `set`). Refs are **unique per table**:
Workpeg's `via.key = "ref"` addressing refuses an ambiguous value, so a duplicate would break
the operator's `get_trip` / `update_vehicle` actions rather than merely look untidy.

### 2.3 Cross-references

Every column the contract declares with `references` resolves to a real row of that table:
`trajets.depart/arrivee → locations`, `parks.location_ref → locations`,
`permit_types.park_ref → parks`, `activities.park_ref/location_ref/permit_type_ref`,
`trips.customer_ref`, `trip_steps.*`, `quotes.trip_ref`, `invoices.quote_ref`,
`payments.invoice_ref`, … `bookings.resource_ref` has no declarative target (it depends on
`kind`), so it is checked against `kind` instead: a `room` booking must point at an
accommodation, a `permit` at a permit type, and so on.

`payments.provider_tx_ref` is a provider id (`FLW-…`, `SIM-…`), not one of our refs.

### 2.4 Night steps carry `rooms`

`trip_steps.rooms` is set on every `kind = "night"` step and `null` everywhere else, because the
pricing formula multiplies `price_per_night_usd` by it (a family of 4 may need 2 rooms; four
singles need 4). The validator enforces both halves.

### 2.5 Itineraries pass the contract's own validator

Every `trips.itinerary_json` is parsed with `parseItinerary` and run through
`validateItinerary` against a context built from the seed itself
(`test/itineraries.test.ts`). That is what keeps the seed honest about the rules the product
enforces: daily driving budget, a night in the park's location before a dawn trek, permit
availability for the date and pax, room availability, and the budget ceiling.

Consequences worth knowing if you edit the data:

- `parks.location_ref` points at **the place where trekkers sleep**, not the polygon of the park:
  Volcanoes → Musanze, Nyungwe → Nyungwe, Akagera → Akagera. The `night_not_near_park` rule
  compares `parks.location_ref` with `accommodations.location_ref`, so a park pointing at its own
  `kind = park` location would make every gorilla itinerary invalid.
- A step the operator explicitly cancelled stays in `trip_steps` (the operator must see the
  cancellation) but is **left out of `itinerary_json`**: the itinerary is the plan currently
  being executed and priced. A whole-trip cancellation keeps its plan intact.
- `permit_inventory` covers every date the seeded trips need, except `2026-12-21`, which is
  deliberately sold out so the Planner can demonstrate `permit_unavailable`.

### 2.6 Accommodation names are fictional

Every partner is suffixed `" (demo)"` — `Volcano View Lodge (demo)` — because we must never
publish a wrong price against a real business name. This is a decided rule, not a placeholder.

---

## 3. Contract gaps found (reported, not patched)

### 3.1 No itinerary-template table

prompt.md §8 requires four itinerary templates ("Gorillas + Lake Kivu" 6 days, "Safari OS Travel"
3 days, "Nyungwe Forest" 4 days, "Complete Rwanda" 10 days), and `shared/src/itinerary.ts` has an
`ItineraryTemplate` *type* (`ref`, `name`, `days`, `locationRefs`) that `validateItinerary`
consumes through `ItineraryContext.templates` — but **`shared/src/schema/tables.ts` has no table
for them**, so there is nowhere in the 22-table contract to store them.

`shared/` is frozen, so this is reported rather than patched. The templates live in
`seed-data/data/templates.json` with a documented shape:

```jsonc
{
  "ref": "tpl_<ULID>",          // matches the ItineraryTemplate.ref the validator looks up,
                                // and trips.itinerary_json.templateRef points at it
  "name": "Gorillas + Lake Kivu",
  "days": 6,
  "summary": "…",                // one paragraph for the operator
  "location_refs": ["loc_…"],    // ordered visit, maps to ItineraryTemplate.locationRefs
  "activity_refs": ["act_…"],    // the activities the template prices
  "nights": [{ "day": 2, "location_ref": "loc_…", "tier": "mid" }],
  "transfers": [{ "day": 2, "from": "loc_…", "to": "loc_…" }],
  "notes": "…"
}
```

The template's own zod schema lives in `seed-data/src/validate.ts` (local on purpose: it is not a
contract). It checks that every `location_ref` / `activity_ref` resolves, that each template
transfer has an **active `trajets` row** (so a template can always be priced), and that every
`trips.itinerary_json.templateRef` names a template whose `days` equals the itinerary's day count —
which is the `template_day_mismatch` rule `validateItinerary` enforces.

**What the lead should decide:** add an `itinerary_templates` table to the contract (then this
file becomes a normal table file), or keep templates in the backend as code
(`agents/src/planner/templates.ts`) and drop the file. Until then the Peg does not load them.

### 3.2 Nothing else

Every other seed file maps 1:1 to a table in `TABLE_ALIASES`.

---

## 4. `demo-scenario.json`

The fixtures the incident scenario tests (and the demo) read. Every ref resolves against the
files in §1.1, and the validator proves the three preconditions in §4.1–4.3 on every run.

| Section | Contents |
|---|---|
| `tourist` | Sarah & Tom Miller (USA), 2 pax, 6 days, gorillas + Lake Kivu, flight QR 1385 landing 2026-12-05 11:20 UTC |
| `budget_note` | Why the trip stores $6,000 while the request says $4,000 |
| `flight_delay` | Incident 1: +4 h, driver availability snapshot, expected answer |
| `vehicle_breakdown` | Incident 2: vehicle availability snapshot, spare + free driver |
| `park_closure` | Incident 3: Akagera game drive → Lake Ihema boat trip |
| `route_not_offered` | Kigali → Rubavu–Goma border, which no `trajet` prices |

### 4.1 Incident 1 — flight delayed 4 hours

QR 1385 was due 11:20 UTC (13:20 in Kigali); with a 4-hour delay it lands 15:20 UTC. The airport
transfer is assigned to **Eric Habimana** (`drivers.eric`) in **RAD 123 A**. The fixture's
`driver_availability` snapshot says Eric is booked 13:00–19:00 (a walk-in Kigali → Musanze), so he
is no longer free. Exactly one other driver is free at 15:20 — **Alice Mukamana**. Jean-Baptiste is
on a city tour until 18:00, Claudine is `on_trip`, Patrick is `off_duty`.

The tests recompute "who is free" from the snapshot instead of reading the `expected` block, so
the answer and the fixture cannot drift apart. Note the seed carries no timesheet rows (the
contract has no table for them), which is why the snapshot lives in this file.

### 4.2 Incident 2 — vehicle breakdown

RAD 123 A breaks down at 09:20 on 6 December near Musanze. `cruiser2` (RAC 456 B) is the spare and
is `available`; RAD 654 E is the one already in `maintenance` (so "the spare is available" is a
real choice, not an artefact). At that instant exactly one driver is free —
**Jean-Baptiste Nkurunziza** — because Eric is on the Miller trip, Alice is on a Lake Muhazi day
trip, and Claudine and Patrick are `off_duty`.

### 4.3 Incident 3 — park closed by weather

Akagera's northern loop is closed by rain on 2026-11-03 (the Hassan trip). The closed activity is
the **dawn game drive** (07:00… but 06:00, 240 min); the alternative is the **Lake Ihema boat trip**
at 15:00, in the same park, same day, and it needs no 4x4 game-drive vehicle. It is *cheaper* by
$35 per person, so the replacement moves money: per prompt.md §14 the change is a **high-risk
order** that needs operator approval, which is what `agent_orders.json` shows pending.

### 4.4 Two incidents share the Miller trip

Incidents 1 and 2 both act on the Miller trip (the one the jury follows). Run them from a fresh
demo reset, or the second one starts from the first one's state. This is written in the file's
`_doc` array as well.

### 4.5 The $4,000 → $6,000 budget

Sarah says $4,000 for 2 pax. Two gorilla permits at the RDB foreign non-resident rate are $3,000
before any lodge, vehicle or guide, so a 6-day trip cannot fit. `trips.request_text` keeps her
words verbatim; `trips.budget_usd` stores the $6,000 she agreed to after Finance explained it, and
`demo-scenario.json` records both figures plus the explanation. The demo script should show the
gap being explained — it is the strongest evidence that the Finance agent computes rather than
invents.

---

## 5. Everything marked `_verify: true` (107 entries)

Grouped by what to check; `data/_sources.json` has the per-row detail (ref, column, value).

| # | What to check | Where | Rows |
|---:|---|---|---:|
| 1 | **Fixed route prices** per vehicle (4x4 and minibus) for all 11 routes | A Kigali operator's price list, or two competitor quotes | 22 |
| 2 | **Nominal drive times** for the 11 routes | A driver who runs them weekly; Google Maps dry-season estimate as a floor | 22 |
| 3 | **Gorilla permit price** — RDB foreign non-resident rate per permit | RDB tourism desk (`rdb.rw`) or the Volcanoes park office | 1 |
| 4 | **Gorilla daily quota** — permits released per day | RDB tourism desk | 1 |
| 5 | **Golden monkey permit price + quota** | RDB tourism desk | 2 |
| 6 | **Chimpanzee permit price + quota** (Nyungwe) | RDB tourism desk | 2 |
| 7 | **Park entry fees** per person, per park | RDB / park gate | 3 |
| 8 | **Opening hours and trek departure times** | Park office | 3 |
| 9 | **Activity partner costs** per participant (11 activities; the trek prices mirror the permit prices) | RDB / activity operator | 11 |
| 10 | **Net room rates** per night, 17 demo partners | Partner rate sheet | 17 |
| 11 | **Commission percentages** per partner | Partner contract | 17 |
| 12 | **Guide day rates**, 4 guides | Guide agreement | 4 |
| 13 | **Arrival flight** QR 1385 (Doha → Kigali) time on 2026-12-05 | Qatar Airways schedule | 1 |
| 14 | **Rwanda VAT rate** applied to tourism services (currently 18 %) | Rwanda Revenue Authority | 1 |

### 5.1 Notes on individual rows

- **Route prices** are per vehicle, not per person, and are *demo* levels: `$40` airport transfer,
  `$120` Kigali → Musanze, `$220` Nyungwe → Kigali. The relative order is plausible; the absolute
  numbers need an operator's confirmation.
- **Drive times** assume dry-season tarmac. The Nyungwe legs are slower after rain; the
  `notes_touriste` say so.
- **Gorilla permit** is seeded at `$1,500` per foreign non-resident. This is the figure the RDB
  has charged for years and is the number the demo's economics rest on — verify it first, because
  a change there changes every quote.
- **VAT 18 %** is stored in `settings.tax_pct`, not in code, so correcting it needs no rebuild.
- **Accommodation rates and commissions** are invented for fictional partners. If Gentil replaces
  them with real partners, the `(demo)` suffix must go **and** the rates must come from the
  partner's sheet in the same commit.

### 5.2 Values that are *not* uncertain

`locations` (names, regions, coordinates), `vehicles` (plates are of the Rwandan `RAD 123 A`
shape; model and seat counts are typical), `drivers`/`guides` (names and phone numbers are
fictional), `customers` and `trips` (fictional people and their money) and the `settings` other
than the VAT rate are demo values by construction, not claims about the world.

---

## 6. Regenerating and checking

```bash
pnpm --filter seed-data validate   # schema + integrity report; exits 1 on any error
pnpm gen                           # write seed-data/generated/seed.py (local-only)
pnpm gen --check                   # exit 1 if the committed seed.py is stale (CI guard)
pnpm --filter seed-data test       # 93 tests: contract, integrity, itineraries, faults, generator
```

The generated Python is local tooling only and is not included in the Workpeg package.
`--check` and the `committed file` test make a hand-edited or forgotten `seed.py` fail CI.
