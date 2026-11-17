/**
 * Test-wide LLM default: **no test reaches a provider by accident**.
 *
 * The Workers test runtime has real `fetch`, and the test bindings configure a key, so without this
 * every test that starts an orchestrator run would open a TCP connection to a model: slow, flaky,
 * and occasionally expensive. This setup file installs a "model is unavailable" fetch that answers
 * `503` immediately, which is exactly the degraded path the agents must survive — they fall back
 * deterministically in milliseconds.
 *
 * A test that wants a *working* model installs its own scripted fetch
 * (`setScriptedLlm()` / `createBudgetedLlm({ fetchImpl })`), which takes precedence because it
 * replaces this one.
 */
import { setScriptedLlm } from '../src/agents/test-seams';

/** Immediate, unambiguous "no model here" answer. Never a 200: a fake model would hide bugs. */
setScriptedLlm(async () => ({
  ok: false,
  status: 503,
  headers: { get: () => null },
  text: async () => '{"error":{"message":"No model is scripted for this test."}}',
}));
