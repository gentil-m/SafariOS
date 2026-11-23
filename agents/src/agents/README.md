# Prompts and their generated modules

`prompt.md` is the **source of truth** for every system prompt (prompt.md §18: "prompts in
`prompt.md` (English, versioned)"). It is reviewed like code and its first line carries the
version the action log reports:

```
<!-- prompt: planner@2 -->
```

## Why a generated module

The prompt text has to reach three runtimes:

| Runtime | How it consumes the package |
|---|---|
| Cloudflare Workers (esbuild via `wrangler`) | bundled by esbuild — **no** `?raw` support, a `Text` rule would be needed for `.md` |
| Vitest | Vite — `?raw` would work, but only here |
| `tsx` (`scripts/smoke.ts`, manual runs) | Node ESM — an unknown-extension error on a `.md` import |

Importing `prompt.md?raw` therefore works in exactly one of the three. Instead,
`scripts/gen-prompts.ts` writes a sibling `prompt.generated.ts` holding the same text as a string
literal, and `index.ts` imports **that**. No bundler rule, no loader, no `node:fs` at runtime.

## Keeping them in sync

The generator runs in `typecheck` and `test` (the same pattern `backend/package.json` uses for its
seed index):

```bash
pnpm --filter @safarios/agents gen:prompts
```

`test/prompts.test.ts` re-reads every `prompt.md` and asserts the generated module matches it byte
for byte, so a stale or hand-edited generated file fails the suite rather than shipping an outdated
prompt. **Never edit `prompt.generated.ts` by hand** — edit `prompt.md` and re-run the generator.
