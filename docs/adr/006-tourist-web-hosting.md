# ADR 006 — Hosting the tourist web app: Workers static assets

- **Date:** 17 Nov 2026
- **Status:** Proposed (one decision for Gentil to confirm; nothing is deployed and no account was created)
- **Deciders:** Gentil (owner), tourist-web worker (proposal)
- **Scope:** `tourist-web/` only. The backend Worker (`backend/`, no ADR) is unaffected.

## Context

`prompt.md` §6.5 leaves the tourist app's hosting open: *"Cloudflare (Workers static assets or Pages)
— choose one with the teammate and record it in an ADR"*. §4's architecture diagram already draws
`tourist-web` as "Cloudflare (static assets)", but that is a sketch, not a decision.

What the app actually needs from a host:

1. **Static SPA delivery.** Vite emits `index.html`, one JS bundle, one CSS file and hashed asset
   names. No server rendering, no edge compute, no request-time logic.
2. **SPA fallback.** React Router owns the URLs (`/chat`, `/quote`, `/pay`, `/trip`). A hard reload on
   `/quote` must return `index.html`, not a 404 — otherwise the demo dies on a refresh in front of
   the jury. This is the single most important requirement in this ADR.
3. **Two public env values.** `VITE_API_BASE_URL` and `VITE_WS_URL`, compiled into the bundle at build
   time. There is no server-side env at runtime, and there must never be a secret (§12).
4. **Cheap, boring, one-command deploys** during a 48 h hackathon, ideally by the same CLI that
   already deploys the backend.
5. **Preview deploys** would be nice while two people work on one app; not required for the demo.

The backend is a Hono Worker with Durable Objects, already deployed with Wrangler
(`backend/wrangler.jsonc`, `wrangler deploy`). Whatever we choose for the front end should not add a
second deployment mental model or a second set of credentials.

## Options

### Option A — Cloudflare Workers static assets (recommended)

The app becomes a Workers project whose only job is to serve `./dist`:

```jsonc
// tourist-web/wrangler.jsonc
{
  "name": "safarios-tourist-web",
  "compatibility_date": "2026-11-16",
  "assets": {
    "directory": "./dist",
    "not_found_handling": "single-page-application"
  }
}
```

**Build output.** `vite build` → `dist/`. Wrangler uploads those files as static assets; there is no
Worker script, no bundle to keep under a size limit, and no cold start for an asset hit.

**Routing / SPA fallback.** `not_found_handling: "single-page-application"` is exactly the behaviour
the app needs: any request that does not match a file returns `index.html` with a 200, so React
Router resolves `/quote` on a hard reload. Assets keep their own paths and their immutable cache
headers. (Verified locally: `wrangler deploy --dry-run` reads `dist/` and exits cleanly.)

**Env handling.** Because there is no runtime server, the only env is the build-time `VITE_*` set,
which is public by definition. Production values come from `tourist-web/.env.production` (or the CI
environment) at build time. There is nothing to leak and nothing to bind.

**Preview deploys.** `wrangler versions upload` produces a preview URL for a version without shifting
traffic; `wrangler deploy` promotes it. For a hackathon, `wrangler dev` locally plus one staging name
is usually enough.

**Cost.** Workers Free plan: static asset requests are unmetered on a static-assets-only Worker, so
the app is well inside it. Paid is $5/month if we ever want more. Pages is also free at this scale,
so **cost does not separate the two options.**

**Pairing with the Hono Worker.** Same CLI, same account, same auth (`wrangler login`), same
`wrangler.jsonc` idiom, one `pnpm --filter` command per app. Two Workers, one mental model. CORS is
already handled: `backend/src/middleware/auth.ts` allows configured origins, `localhost` and the
Workpeg origins.

**Downsides.**
- One Worker per app: two deploys, two names, instead of one project with environments.
- Git-integrated previews per branch are a Pages feature; on Workers it is `versions upload` plus a
  small CI step, not a checkbox.
- The `assets` block is newer than Pages, so fewer Stack Overflow answers exist (the docs are good,
  though). This is a real, if minor, risk on a hackathon schedule.

### Option B — Cloudflare Pages

`wrangler pages deploy dist --project-name safarios-tourist-web`.

**Build output.** Same `dist/`. Pages builds it (or accepts a prebuilt directory).

**Routing / SPA fallback.** Automatic for a single-page app: Pages serves `index.html` for unmatched
paths when there is no `404.html`. Equivalent behaviour, reached differently (and one more piece of
implicit magic: `_redirects`, `_headers` and `404.html` can change it).

**Env handling.** Build-time env vars are set in the Pages project settings and injected at build.
Same public-only story, but configured in a dashboard rather than a committed file — which means the
build is not reproducible from the repo alone.

**Preview deploys.** This is Pages' strongest card: every branch/PR gets its own URL automatically,
plus aliases. Genuinely better than Workers here.

**Cost.** Free at this scale, same as Workers.

**Pairing with the Hono Worker.** A second product, a second dashboard, a second CLI subcommand, and
project settings that live outside the repo. It also nudges toward Functions (a `functions/`
directory) we do not want.

**Downsides.** Dashboard-configured builds; SPA behaviour depends on implicit conventions rather than
one explicit key; a second Cloudflare product for a two-person team to remember.

## Decision

**Host `tourist-web` as Cloudflare Workers static assets** (Option A), with
`tourist-web/wrangler.jsonc` committed and ready.

Why, in order of weight:

1. **One deployment model.** The backend is already a Worker deployed by Wrangler. A second Worker
   means one CLI, one login, one config file format, one `pnpm --filter <app> deploy` per app. A
   second product means two dashboards at 2 a.m. on day two.
2. **The SPA fallback is explicit.** `not_found_handling: "single-page-application"` is one key whose
   effect is exactly "reload on `/quote` works". Pages' behaviour is a convention that two other
   files (`_redirects`, `404.html`) can silently change.
3. **The build is reproducible from the repo.** Env values are committed (they are public) and the
   config is committed. Nothing essential lives in a dashboard.
4. **It costs nothing and is not slower.** Both are free at demo scale; a static asset hit has no
   cold start either way.

**What we give up:** automatic per-branch preview URLs. Accepted: the demo needs one URL, and
`wrangler versions upload` covers a preview when we want one.

The architecture diagram in `prompt.md` §4 ("Cloudflare (static assets)") and the brief's suggestion
of Workers assets both agree with this, so no decision in `PLAN.md` is contradicted. **Gentil still
formally confirms** — §6.5 gives the choice to the teammate, and the final say on `PLAN.md` decisions
is his.

## Consequences

**Ready now, nothing deployed:**

- `tourist-web/wrangler.jsonc` — assets config + SPA fallback (dry-run verified locally).
- `pnpm --filter @safarios/tourist-web build` → `dist/` (476 kB JS / 142 kB gzipped, 23 kB CSS).
- `pnpm --filter @safarios/tourist-web deploy:assets` — build, then `wrangler deploy`.
- `pnpm --filter @safarios/tourist-web dry-run:assets` — build, then a no-account validation.

**Before the demo (Gentil's actions, in this order):**

1. `wrangler login` (same account as the backend).
2. Create `tourist-web/.env.production` with the **public** production values:
   `VITE_API_BASE_URL=https://api.<domain>` and `VITE_WS_URL=wss://api.<domain>`.
3. Deploy the backend first (its `ALLOWED_ORIGINS` must list the tourist app's origin).
4. `pnpm --filter @safarios/tourist-web deploy:assets`.
5. Add the deployed tourist origin to the backend's `ALLOWED_ORIGINS` and redeploy the backend.
6. Open the app and hard-reload `/quote` once — the SPA fallback is the thing to verify by hand.

**Risks and notes:**

- `not_found_handling` is a Workers-assets key; if Cloudflare renames it, the symptom is a 404 on a
  hard reload of a deep link. The manual step 6 exists to catch exactly that.
- The same-origin fallback in `src/lib/config.ts` (`API_BASE_URL === ''` → the page's own origin)
  means a future "serve the app and the API from one host" setup needs no code change. Recorded so
  nobody re-adds a hard-coded localhost.
- If automatic preview URLs later become worth more than the single-CLI benefit, moving to Pages is
  a `wrangler pages deploy dist` — the app has no Workers-specific code, so the decision is cheap to
  reverse. That reversibility is why this ADR is "Proposed" and not "Accepted".
