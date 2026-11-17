/**
 * Agent runtime configuration (prompt.md §4, §10.1, §18).
 *
 * **No `process.env` read happens in this package.** It runs inside a Cloudflare Worker, where
 * configuration arrives as bindings; the host (the Worker, or `scripts/smoke.ts`) maps its
 * environment onto `OpenRouterConfig` and passes it in. `readOpenRouterConfig` below is that
 * mapping, kept pure so it is testable and so a missing key fails loudly and early.
 *
 * Model ids are NEVER hard-coded: they come from `OPENROUTER_MODEL` and
 * `OPENROUTER_MODEL_FALLBACK` (prompt.md §6.4).
 */

/** Per-LLM-call timeout: 45 s (prompt.md §4). */
export const LLM_TIMEOUT_MS = 45_000;
/** Maximum tool-calling iterations of one agent run (prompt.md §4). */
export const MAX_TOOL_ITERATIONS = 8;
/** Retries after a timeout, before switching to the fallback model (prompt.md §4). */
export const LLM_TIMEOUT_RETRIES = 1;
/** Upper bound on a `Retry-After` wait: the demo must never stall for minutes. */
export const RETRY_AFTER_MAX_MS = 2_000;

/** Default OpenRouter gateway root; `POST {baseUrl}/chat/completions`. */
export const DEFAULT_OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';

export interface OpenRouterConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
  /** Second model tried after `model` timed out / errored. `null` disables the fallback. */
  readonly fallbackModel: string | null;
  readonly timeoutMs: number;
  readonly maxIterations: number;
  readonly maxLlmCallsPerRun: number;
  readonly retryAfterMaxMs: number;
  readonly temperature: number;
  /** Optional OpenRouter attribution headers (never secrets). */
  readonly referer: string | null;
  readonly appTitle: string;
}

export interface AgentRuntimeConfig {
  readonly openrouter: OpenRouterConfig;
  /** Bumped whenever a `prompt.md` changes, so logs say which prompt produced a run. */
  readonly promptVersion: string;
}

export interface ConfigReadFailure {
  readonly ok: false;
  /** Names of the missing variables — never their values. */
  readonly missing: readonly string[];
  readonly message: string;
}

export type ConfigReadResult =
  | { readonly ok: true; readonly config: OpenRouterConfig }
  | ConfigReadFailure;

export interface ReadOpenRouterOptions {
  readonly timeoutMs?: number;
  readonly maxIterations?: number;
  readonly maxLlmCallsPerRun?: number;
  readonly temperature?: number;
}

function readString(
  source: Readonly<Record<string, string | undefined>>,
  key: string,
): string | null {
  const raw = source[key];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Maps an environment-like record onto `OpenRouterConfig`.
 *
 * Fails (rather than falling back to a guessed model or a placeholder key) when the key or the
 * primary model is absent: an agent silently running on the wrong model is worse than a clear
 * configuration error.
 */
export function readOpenRouterConfig(
  source: Readonly<Record<string, string | undefined>>,
  options: ReadOpenRouterOptions = {},
): ConfigReadResult {
  const apiKey = readString(source, 'OPENROUTER_API_KEY');
  const model = readString(source, 'OPENROUTER_MODEL');
  const missing: string[] = [];
  if (apiKey === null) missing.push('OPENROUTER_API_KEY');
  if (model === null) missing.push('OPENROUTER_MODEL');
  if (apiKey === null || model === null) {
    return {
      ok: false,
      missing,
      message: `Missing configuration: ${missing.join(', ')}. The agents cannot run without an OpenRouter key and a primary model.`,
    };
  }
  const baseUrl = readString(source, 'OPENROUTER_BASE_URL') ?? DEFAULT_OPENROUTER_BASE_URL;
  const fallbackModel = readString(source, 'OPENROUTER_MODEL_FALLBACK');
  const referer = readString(source, 'OPENROUTER_REFERER');
  const appTitle = readString(source, 'OPENROUTER_APP_TITLE') ?? 'Safari OS';

  return {
    ok: true,
    config: {
      apiKey,
      baseUrl: baseUrl.replace(/\/+$/, ''),
      model,
      fallbackModel: fallbackModel === model ? null : fallbackModel,
      timeoutMs: options.timeoutMs ?? LLM_TIMEOUT_MS,
      maxIterations: options.maxIterations ?? MAX_TOOL_ITERATIONS,
      maxLlmCallsPerRun: options.maxLlmCallsPerRun ?? MAX_TOOL_ITERATIONS + 2,
      retryAfterMaxMs: RETRY_AFTER_MAX_MS,
      temperature: options.temperature ?? 0.2,
      referer,
      appTitle,
    },
  };
}
