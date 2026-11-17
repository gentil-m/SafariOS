# ADR 001 — Money is stored as integer US cents

- **Date:** 17 Nov 2026
- **Status:** Accepted
- **Deciders:** Gentil (owner), lead agent (proposal)
- **Supersedes:** the open wording in `prompt.md` §7 (`prix_usd` "per vehicle, cents or USD — fix one and document")

## Context

`prompt.md` §7 left the unit of `trajets.prix_usd` undecided while §9, R7 and §18 all required integer cents.
An audit on 17 Nov found this would have produced two incompatible implementations: the Peg's only
build-validated example wrote `120` (dollars, `docs/04-guide-workpeg.md`), while the pricing engine reads
`12000` (cents). A quote would have been off by a factor of 100 in the demo.

Nine more columns carry the same `_usd` suffix (`entry_fee_usd`, `price_usd_foreign`,
`price_per_night_usd`, `daily_rate_usd`, `amount_usd`, `subtotal_usd`, `margin_usd`, `tax_usd`,
`total_usd`, `deposit_usd`, `partner_cost_usd`, `commission_usd`), so the ambiguity was systemic.

Workpeg's `currency` column type is **not** a money type — it holds an ISO-4217 currency *code*
(`"USD"`), never an amount. So the platform offers no help here.

## Decision

Every column whose name ends in `_usd` (including `_usd_per_person`, `_usd_per_night`,
`_usd_foreign`) stores an **integer number of US cents**.

- Column **names do not change**. No `_cents` suffix is added.
- The rule is documented once in `prompt.md` §7 (bolded note) and referenced from §9 and §18.
- In Workpeg the columns are `number` with `options: { "decimal_places": 0 }`.
- The Peg and the tourist app render `amount / 100`; input widgets work in dollars and convert on save.
- `seed-data/**.json` contains cents.
- `docs/04-guide-workpeg.md`'s example now stores `12000` and displays `$120.00`.
- `@safarios/shared` exports a branded `Cents` type and `usdToCents` / `centsToUsd` / `formatUsd`.

## Consequences

**Good**
- One rule everywhere; no conversion at any boundary (Peg → sync → replica → agent → quote → invoice).
- Exact arithmetic: every amount is an integer, so sums and comparisons never drift.
- Rounding happens in exactly three documented places (margin, tax, deposit) with `Math.round`.

**Bad / accepted costs**
- A human reading the Workpeg table directly sees `12000`, not `120`. Mitigated by rendering `/100`
  in every operator view and by the column display names ("Price (US cents)").
- Any seed JSON copied from an external source in dollars must be multiplied by 100. The zod
  validator rejects non-integers, so a dollar value fails loudly instead of silently.

## Alternatives considered

1. **Decimal dollars as floats.** Rejected: binary floating point cannot represent cents exactly, and
   the whole project rule (R7) is that money is computed in code and must be defensible to a jury.
2. **`currency` column type.** Rejected: it stores a currency *code*, not an amount (verified in the
   SDK and the Tables docs).
3. **Rename to `prix_usd_cents`.** Rejected: the `trajets` field names are frozen by the decision log
   and a build-validated manifest example; renaming would break the only tested Peg example.
4. **Integer dollars.** Rejected: cannot express `$12.50` per night, which real hotels need.
