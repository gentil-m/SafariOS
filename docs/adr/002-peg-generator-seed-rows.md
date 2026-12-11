# ADR 002 — Historical: the Peg generator emitted `seed_rows()` methods

- **Date:** 17 Nov 2026
- **Status:** Superseded for the recruiter-facing Peg (9 Dec 2026)
- **Deciders:** Gentil (owner), lead agent (proposal)
- **Supersedes:** `prompt.md` §5's original plan of `ui/generated/schema.py` + `ui/generated/seed.py`
  holding column definitions and seed rows as module-level structures

## Context

The original plan was that `pnpm gen` emits Python modules (`ui/generated/schema.py`,
`ui/generated/seed.py`) containing column definitions and seed rows, so that the TypeScript backend and
the Python Peg share one schema.

A 17 Nov audit built more than 25 throwaway Pegs with the real `workpeg 0.167.0` compiler and
established that the Peg UI's Python subset **only allows module-level constants whose value is a
string, number or boolean**. Every other form fails. Verified results:

| Pattern | Result |
|---|---|
| `COLUMNS = [{...}]` then `columns=COLUMNS` | ❌ `Unknown name in expression: 'COLUMNS'` |
| `from generated.schema import COLUMNS` | ❌ same |
| `from schema import LIMIT, LABEL` (scalars!) | ❌ same — imports of any name are invisible |
| `import schema` + `schema.columns()` | ❌ `Unknown name in expression: 'schema'` |
| `SEED = [...]` iterated in `on_mount` | ❌ same |
| a helper method returning a literal list | ✅ builds |
| a literal list as a `State([...])` default (300 nested rows) | ✅ builds |
| `public/seed.json` + `await http.get("/seed.json")` | ✅ builds, 250 rows shipped to `dist/` |
| `from components import EmptyState` (a `Component`) | ✅ builds |

So the "one schema, two languages" premise as written was **false**: the generated file could not compile.
This is the exact failure the Peg's own `AGENTS.md` warns about — *"A module-level list or dict → a
literal inline, or a `State([...])` default"*.

## Decision at acceptance (17 Nov 2026; no longer the live Peg design)

`pnpm gen` (source of truth: `seed-data/`, generator: `seed-data/src/gen-peg.ts`) emits:

1. **Column definitions stay inline.** The tables are created from inline literal dicts in the Peg's
   Admin page code. There is no generated schema module.
2. **At that time**, `peg/safarios/ui/generated/seed.py` contained a page class with
   `def seed_rows(self): return [...]` methods. The Admin page mounted a demo-data button.
3. Only scalar (string / number / boolean) module constants are allowed in generated Python, and only
   if genuinely needed.

The historical rationale for the method form over `public/seed.json` + `http.get`: the seed load has no runtime
dependency on a same-origin fetch, works identically in `ui build` output and in `--fake-cloud`, and the
demo's most fragile step (loading demo data in front of a jury) involves no network call.

### Operational update — 9 Dec 2026

The generated loader is now written to `seed-data/generated/seed.py`, outside
`peg/safarios/ui/`, and is not shipped with the recruiter-facing Peg. This preserves the local
seed tooling for tests while preventing sample tourist records or the old simulator from
appearing in Workpeg.

The current Admin page has no sample-row loader. Do not seed the live Workpeg business; real
tourist records are mirrored only after onboarding and the approved inbound connection is active.

### Development preview exception — 10 Dec 2026

The owner explicitly requested non-empty development screens and approved synthetic data for
that purpose. `pnpm gen` now also emits `peg/safarios/ui/demo_seed.py`, which the Admin page
mounts as a manual, owner-only action. Every row is marked `source=seed`; a persistent warning
identifies the whole workspace as demo data. The loader is idempotent, refuses to proceed if
non-demo operational rows exist (operator-created default settings are preserved), and does not
delete or rewrite existing rows. Admin also blocks pushing any seeded snapshot to the backend.

This exception is for the isolated development business only. It does not activate website
sync, create real tourist accounts, authorize a production seed, or permit submission of a
package with demo data to the production business.

## Historical consequences at acceptance

**Good**
- The generated artifact actually compiles and passes `workpeg ui build` and `ui verify`.
- The former "Load demo data" button was a pure, synchronous, offline operation.
- One source of truth still holds: `seed-data/data/*.json` is validated by zod and is the only input.

**Bad / accepted costs**
- The seed rows are inlined into the compiled `app.js`, so `ui/dist` grows (roughly 40 KB for the
  demo dataset). Acceptable.
- `ref` uniqueness now matters twice: `via.key = "ref"` addressing is **refused** on ambiguity, so the
  loader must never create duplicate `ref` values (see `prompt.md` §8, §10.3).
- Future contributors may "improve" this back into a module constant and break the build. `prompt.md`
  §5 carries an explicit blockquote forbidding it, listing the verified-safe forms and the exact error.

## Alternatives considered

1. **`ui/public/seed.json` + `http.get`.** Works (verified) and keeps data fully out of Python, but adds a
   fetch to every Admin mount and a file that must be shipped next to `dist/`. Kept as the fallback if the
   inlined seed ever exceeds a size we are comfortable with.
2. **Generate one Python function per row.** Works but multiplies the method count by the row count
   (250+ methods); no benefit over one method returning a list.
3. **Have the backend push the seed over HTTP at first boot.** Rejected: depends on the backend being
   deployed and reachable during Peg setup, and on `sync_token` being configured first, which inverts the
   bootstrap order.
