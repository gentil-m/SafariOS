# ADR 004 — How the operator Peg is structured

- **Date:** 17 Nov 2026
- **Status:** Accepted
- **Deciders:** Peg subagent (proposal), lead (review)
- **Related:** ADR 001 (money in integer cents), ADR 002 (no module-level data)

## Context

`peg/safarios/` had to hold twelve operator pages, twenty-two tables, a seed
loader, three admin concerns and a Workpeg AI manifest of twenty-two actions
plus four skills. The Peg compiler accepts a strict subset of Python, and its
refusals are load-bearing rather than stylistic: a module-level list fails the
build, a widget helper method is *inlined* rather than called, a page field
cannot share a method's name, and a Component's `__init__` may only assign
`self.<field> = <expr>`.

Four structural questions came up while building, and each one had a plausible
alternative that the compiler refused or that the platform makes unsafe.

## Decisions

### 1. One page file per page, and no shared page base class

Twelve files in `ui/pages/`, one `App` class each, all routed from `main.py`.

**Rejected:** a `BasePage(App)` holding `load()`, `fetch()`, `tables`, `error`.
The compiler resolves `self.x()` against the *current class only* — "self.load()
is not a method or prop of this class" — so an inherited method is invisible.
A mixin has the same problem. The consequence is honest duplication: each page
carries its own `load()` / `fetch()` / `setting_map()`. That is roughly 25 lines
repeated twelve times, and it is the only shape that compiles.

### 2. The read-modify-write rule lives in one Component, not in each page

`components.RowEditor` owns the whole update path: it takes a *draft* the page
built by copying the row's `data`, overlays the edited columns, and sends the
result. `components.NewRecord` owns creation, including the `ref` and the two
timestamps.

**Why it matters:** `update_row` replaces the `data` payload whole. A page that
sent only the changed column would wipe every other one. Putting the copy loop
in a shared Component means a page *cannot* forget it, and the one place that
does arithmetic on money (`as_cents`, `money_raw`) is beside the one place that
formats it (`MoneyText`).

**Rejected:** a per-page `save()` like the SDK starter's `CustomerPage`. It works
once and is copied with the copy loop missing, which is a data-loss bug that
looks like a successful save.

### 3. Every table definition is an inline literal on the Admin page

`AdminPage.table_definitions()` returns twenty-two literal dicts. There is no
generated schema module.

This follows ADR 002. It also means the Admin page is the single source of truth
for the Workpeg side of the schema, while `shared/src/schema/tables.ts` stays the
source for TypeScript, the seed generator and the backend. The two are held
equal by inspection: 22 aliases, identical column order, identical required
flags, and every `*_usd` column `number` + `decimal_places: 0`.

**Cost:** a new column is a two-file change. Accepted, because a generated
Python schema does not compile at all.

### 4. The trip detail is a Modal, not a second route

`/trips/[ref]` was considered (and the search manifest still links there). It is
a Modal instead, for two reasons. A Peg page gets **one** managed WebSocket and
**one** SSE stream, so a detail page could not subscribe to a per-trip room
*and* the operator room — and R5 says pick one channel per page. And the actual
work is list → inspect → fix a step → back to the list, which a dialog does
without a navigation and without losing the list's scroll position.

The cost: `/trips/{ref}` renders the trips list with the `[ref]` ignored, so a
search hit lands on the right page but not on the row. Acceptable for the
hackathon; a route would be the upgrade.

## Consequences

**Good**
- Twelve pages, one writer path, one formatter. A money bug can only be in
  `MoneyText`, and a payload-wipe bug can only be in `RowEditor`.
- Nothing in `ui/` is generated except `generated/seed.py`, so a reader can trust
  every `.py` file to be hand-written and meaningful.
- The build is green and `ui verify` passes all eleven checks.

**Bad / accepted**
- About 25 lines of `load()` / `fetch()` duplicated per page.
- `table_definitions()` is 500 lines of literal dicts in the middle of a page.
  It is the only place that can hold them.
- A page cannot call its own widget helper with a computed argument, so several
  helpers take the whole `data` dict instead of two strings.

## Alternatives considered

1. **Generated `ui/generated/schema.py`.** Refused by the compiler (ADR 002).
2. **`public/seed.json` + `http.get`.** Works, and kept as the fallback if the
   inlined seed ever grows past comfort. Rejected for now because the demo's most
   fragile step (loading demo data on stage) then depends on a same-origin fetch.
3. **One page with tabs for all twelve jobs.** A single 4 000-line `App`; the
   rail would lose its per-job navigation and every page would mount every read.
4. **A `function/` half with a `post_save_hook`.** R5: the platform-side function
   listener may be off, so the hook path may be untestable. The UI-driven sync is
   the only path we may rely on, and a hook that silently never fires is worse
   than no hook.
