# Backend — verification log

What is proven, how, and what is still assumed. Kept honest: a green test is listed as a green test,
and anything that only *looks* verified says so.

## Automated

| Command | Result (17 Nov 2026) |
|---|---|
| `pnpm -r typecheck` | 6 packages, all clean |
| `pnpm test` | 709 tests, 42 files, all passing (shared 201, seed-data 93, agents 162, tourist-web 67, backend 186) |
| `pnpm lint` | 0 errors, 40 warnings (all `noExcessiveCognitiveComplexity`, all pre-existing) |

The backend suite includes `test/demo-e2e.test.ts`, which is the integration proof:

- it runs in workerd against the **real** Durable Objects, the real agents, the real tools and the
  real pricing, with only the model replaced at the `fetch` boundary;
- it walks the whole demo: request → quote v1 → revision → quote v2 → accept → invoice → pay →
  booking → flight delay → reassignment → resolved incident → the Kigali→Goma refusal;
- it asserts that every price in the quote came from a `compute_quote` tool result;
- it asserts the incident is resolved with the one free driver named (`Alice Mukamana`) and the
  hotel and tourist notified.

## Live model (not in CI)

`pnpm --filter @safarios/scripts demo:smoke -- --full` boots the real Worker with `wrangler dev`,
points it at **Amazon Bedrock** (Mistral via Converse, credentials from `.env` / `backend/.dev.vars`)
and replays the demo. It needs Bedrock auth (`AWS_BEARER_TOKEN_BEDROCK` or IAM keys), costs real
tokens, and is never part of `pnpm test`.

A passing run (verbatim, 17 Nov 2026) is in the integration report; the numbers that matter:

- ~240 000 tokens for the three runs of the demo, ≈ $0.07;
- the largest single run was ~126 000 tokens against a 150 000 per-run budget;
- the incident resolved, with the driver reassigned and the hotel and tourist notified.

## Still assumed, not verified

- **The Peg is not in any of these paths.** `ORDER_APPLIER=local` applies low-risk orders because no
  operator page is open. With the Peg open, that applier must be off (`ORDER_APPLIER=operator`, the
  default) or two appliers race.
- **Workpeg inbound writes are not exercised live.** `WorkpegWriterAdapter` builds the request and
  the shared `WorkpegWriter` has its own tests against a fake endpoint, but no run in this log sent a
  row to `api.workpeg.com`.
- **The `agent_logs` mirror to Workpeg is untested live** for the same reason.
- **The model's judgement is non-deterministic.** Two live runs of the same request produced
  $5,183.74 and $5,278.73 (both tool-computed); a third produced the deterministic $5,889.38. Any
  expectation pinned to one total is wrong for a live model — the invariant is "the tool computed
  it", which is what both the e2e test and the smoke script assert.
- **Latency.** A planning step against Bedrock Mistral Large takes 30–45 s; the full `--full` demo takes ~3 min.
  That is inside the demo script's five minutes only because the quote half is what is shown live.
