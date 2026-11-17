/**
 * The scripted-LLM seam (prompt.md §14 "mocked LLM", brief §D).
 *
 * The end-to-end test must run the **whole** demo — routes, Durable Objects, the real agents, the
 * real tools, the real pricing — with only the model replaced. Replacing it at the `LlmRunner`
 * seam would skip the client's retry ladder and the tool-call loop; replacing it at the **fetch**
 * boundary keeps everything above it real and sends zero bytes to a provider. That is what this
 * module is: a module-level slot the test fills with a scripted `FetchLike`.
 *
 * It is a deliberate test seam, in the same spirit as `OrchestratorDO`'s injected `AgentRunner`:
 *
 *  - it defaults to `null`, and a production deployment never writes it, so the real `fetch` is used;
 *  - it is set and cleared by one test file, which also asserts it is cleared afterwards;
 *  - nothing about it is reachable from an HTTP route, so a request cannot install a model.
 *
 * It lives in `src/` rather than `test/` only because the wiring that consumes it is in `src/`; the
 * functions are exercised exclusively by `test/demo-e2e.test.ts`.
 */
import type { FetchLike } from '@safarios/agents';

let override: FetchLike | null = null;

/** Installs the scripted model. Pass `null` to restore the real `fetch`. */
export function setScriptedLlm(fetchImpl: FetchLike | null): void {
  override = fetchImpl;
}

/** The scripted model, when a test installed one. */
export function scriptedLlm(): FetchLike | null {
  return override;
}

/** `true` while a test owns the model — asserted by the e2e test's cleanup. */
export function isModelScripted(): boolean {
  return override !== null;
}
