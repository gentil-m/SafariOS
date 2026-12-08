# @safarios/tourist-web

The tourist-facing app. A tourist describes a trip in their own words; the agents build a
day-by-day itinerary, price it, and then follow the trip live while it happens.

React 19 · Vite · TypeScript (strict) · React Router · TanStack Query · Tailwind v4.

## Run it

From the repo root (npm workspaces):

```bash
npm install
npm run dev          # API (wrangler :8787) + web (:5173) together
```

Or run them in two terminals:

```bash
npm run dev:api      # backend — wrangler dev, default http://127.0.0.1:8787
npm run dev:web      # tourist app — http://localhost:5173
```

(`pnpm` works too: `pnpm --filter @safarios/backend dev` and `pnpm --filter @safarios/tourist-web dev`.)

**Do not set `VITE_API_BASE_URL` for normal local dev.** Leave `.env.local` empty (see
`.env.example`): the browser calls same-origin `/api` and `/ws` on port 5173, and Vite proxies them
to the Worker. Pointing the bundle at `http://localhost:8787` skips the proxy and spams
`ERR_CONNECTION_REFUSED` when wrangler is not running.

Without a backend the app still renders: every page shows a "we cannot reach Safari OS" banner and
keeps whatever it already had, instead of flashing empty.

## Checks

```bash
pnpm --filter @safarios/tourist-web test          # Vitest + Testing Library, fetch mocked
pnpm --filter @safarios/tourist-web typecheck     # tsc, strict
pnpm --filter @safarios/tourist-web build         # tsc + vite build -> dist/
pnpm lint                                         # Biome, repo-wide
```

## The pages and what each one calls

| Route | Page | Endpoints |
|---|---|---|
| `/` | Home — the promise, one CTA | none |
| `/chat` | Describe the trip, then adjust it in conversation | `POST /api/trips/request`, `POST /api/trips/:ref/messages`, `GET /api/trips/:ref`, `GET /api/agent-logs` |
| `/quote` | Day-by-day itinerary + priced quote, tourist notes, accept | `GET /api/trips/:ref`, `POST /api/trips/:ref/quote/accept` |
| `/pay` | Deposit: Mobile Money or card, simulator included | `GET /api/trips/:ref`, `POST /api/trips/:ref/payments` |
| `/trip` | My Trip: today's programme, alerts, contacts, assistant | `GET /api/trips/:ref`, `GET /api/trips/:ref/today`, `POST /api/trips/:ref/assistant`, `GET /api/agent-logs` |
| live | WebSocket `GET /ws?room=trip:<ref>&token=<tripToken>` | via `src/lib/ws.ts` |

## The three rules worth knowing before you edit anything

**1. The contract is `@safarios/shared`. Never re-declare a shape.**
`src/lib/api.ts` parses every response with its shared zod schema. If the backend drifts, the app
fails loudly in `api.ts` (`invalid_response`) instead of rendering `undefined` three components
later. The test fixtures are built by parsing through those same schemas, so a contract change
breaks the tests — deliberately.

**2. Money is integer US cents. Always `formatUsd`.**
A `4000` on the wire is $40.00. `src/lib/format.ts#money` is the only formatter; the one place a
human types dollars is the budget field in the chat, converted with `usdToCents` in
`buildRequestBody`. `src/pages/quote.test.tsx` asserts that `588938` never appears on screen.

**3. Two credentials: Google account + trip token.**
Tourist shell routes require a JWT from **Google OAuth** (`/api/auth/google/*`) and a completed
five-step onboarding (`/onboarding/*`). The trip flow still uses `POST /api/trips/request`, which
returns `{ tripRef, tripToken }`; `TripSessionProvider` stores both in `localStorage`
(`safarios.trip`) and per-trip calls send `x-trip-token`. A 401/403/404 on trip routes is not
retryable: `TripError` renders `components/invalid-link.tsx`.

Configure Google OAuth in `backend/.dev.vars` (see `.dev.vars.example`). The Vite dev server proxies
`/api/auth/google/callback` to the Worker; set the Google Cloud redirect URI to
`http://localhost:5173/api/auth/google/callback`.

## How realtime degrades

`src/lib/ws.ts` runs two transports and tells you which one is live (`status`, shown in the pages
and in the agent panel):

- **WebSocket** — frames are parsed with `eventEnvelopeSchema`; malformed frames and the hub's
  `hello` greeting are dropped. Reconnects with exponential backoff (0.5 s -> 15 s, capped).
- **Polling fallback** — starts on the **first** socket failure, not after a timeout:
  `GET /api/agent-logs?since=` every 2 s. It stops when the socket comes back.

`src/hooks/use-trip-realtime.ts` maps events to cache invalidations: `trip_updated`, `quote_ready`,
`payment_updated`, `booking_updated` refetch the trip; `incident_opened` / `incident_resolved`
refetch the trip **and** today. A poll tick is treated as "something may have changed" and refetches
the trip, which is what makes a flight delay show up in My Trip with the socket dead. That is
covered by `src/pages/my-trip.test.tsx` ("reacts to an incident that arrives through the polling
fallback") and by the whole-demo test (`src/test/demo-path.test.tsx`), both of which run with a
WebSocket that always fails.

## Layout

```
src/
  main.tsx                  providers: session -> realtime -> TanStack Query -> routes
  app.tsx                   route table
  pages/                    home, chat, quote, pay, my-trip, not-found (+ tests beside them)
  components/               ui primitives, app shell, agent panel, step list, error states
  hooks/                    trip queries/mutations, realtime wiring, connection store
  lib/
    api.ts                  one function per endpoint, schema-parsed, typed ApiError
    ws.ts                   socket + polling fallback
    session.ts              tripRef/tripToken in localStorage
    chat-log.ts             local transcript, persisted per trip
    format.ts               money(), dates in Africa/Kigali
    config.ts               VITE_* values, same-origin fallback
    connection.ts           "is the backend answering?" store
    trip-session-context.tsx  the session context
    realtime-context.tsx      one socket for the whole app
  test/                     fixtures (schema-built), fetch mock, provider harness, demo path
```

## Deliberate choices a reviewer might question

- **The chat transcript is client-side.** There is no endpoint that returns the tourist's own
  messages, so `lib/chat-log.ts` keeps them in `localStorage` per trip ref. They are a local record
  only; losing them cannot affect the trip, the quote or the payment.
- **`/quote` and `/pay` are not route-guarded with a redirect.** They render a specific empty state
  ("no trip on this device", "accept the quote first"). A redirect would lose the reason.
- **The payment page polls while a payment is pending.** There is no `GET /payments/:ref` in the
  contract, so settlement is observed through the trip's own status. Polling stops as soon as the
  trip is confirmed, and the realtime event normally gets there first.
- **No component library.** A button, a field, a card, a pill and a few states — Tailwind alone.

## Deploying

Workers static assets; see `docs/adr/006-tourist-web-hosting.md`.

```bash
pnpm --filter @safarios/tourist-web dry-run:assets   # build + wrangler dry run, no account
pnpm --filter @safarios/tourist-web deploy:assets    # build + wrangler deploy
```

`wrangler.jsonc` sets `not_found_handling: "single-page-application"` so a hard reload on `/quote`
returns `index.html`. Verify that by hand once on the deployed URL — it is the one thing that breaks
a demo.
