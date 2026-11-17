/**
 * Worker bindings and runtime configuration.
 *
 * `wrangler.jsonc` declares the variables and the required secret names; secrets themselves
 * are never in code or in the repo (`.dev.vars` locally, `wrangler secret put` in prod).
 *
 * Every value is decoded once, here, into a typed `Config` so no route or service ever reads
 * a raw string binding and re-implements a fallback.
 */

/** Raw bindings, exactly as declared in `wrangler.jsonc`. */
export interface Env {
  /* Durable Objects ------------------------------------------------------- */
  REPLICA: DurableObjectNamespace;
  HUB: DurableObjectNamespace;
  ORCHESTRATOR: DurableObjectNamespace;

  /* Vars (non-secret) ----------------------------------------------------- */
  VERSION?: string;
  /** `local-seed` (demo without a Peg) or `workpeg` (Tables are the source of truth). */
  DATA_MODE?: string;
  /** `true` enables the simulator endpoints and the demo shortcuts. */
  DEMO_MODE?: string;
  /** `simulator` or `flutterwave`. */
  PAYMENT_PROVIDER?: string;
  /** Comma-separated list of allowed browser origins. */
  ALLOWED_ORIGINS?: string;
  WORKPEG_INBOUND_URL?: string;
  /**
   * `openai/gpt-4o-mini`-style model ids of the old OpenRouter wiring. Kept because a deployment
   * may still set them; `LLM_MODEL` (below) wins when both are present.
   */
  OPENROUTER_MODEL?: string;
  OPENROUTER_MODEL_FALLBACK?: string;
  /** Public origin of this Worker, used for Flutterwave redirects. */
  PUBLIC_BASE_URL?: string;

  /* Agent runner (prompt.md §4, §10.1) ------------------------------------ */
  /** `real` (the agents in `agents/`) or `stub` (the deterministic Phase-1 runner). */
  AGENT_RUNNER?: string;
  /**
   * OpenAI-compatible chat-completions root, without `/chat/completions`.
   * The demo points at DeepSeek (`https://api.deepseek.com/v1`); OpenRouter works unchanged.
   */
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  LLM_MODEL_FALLBACK?: string;
  /** Per-run token budget: the runner logs a warning (with numbers) when a run exceeds it. */
  AGENT_TOKEN_BUDGET?: string;
  /** `debug` | `info` | `warn` | `error`. */
  AGENT_LOG_LEVEL?: string;
  /** `local` applies low-risk orders itself (no Peg); `operator` leaves them for the Peg. */
  ORDER_APPLIER?: string;

  /* Secrets --------------------------------------------------------------- */
  OPENROUTER_API_KEY?: string;
  /** Key of the configured LLM provider. Absent ⇒ the agents take the deterministic path. */
  LLM_API_KEY?: string;
  /** JSON map `{ "<table alias>": "wpin_..." }`. */
  WORKPEG_INBOUND_KEYS?: string;
  SYNC_TOKEN?: string;
  FLW_PUBLIC_KEY?: string;
  FLW_SECRET_KEY?: string;
  FLW_WEBHOOK_HASH?: string;
}

export type DataMode = 'local-seed' | 'workpeg';
export type PaymentProviderName = 'simulator' | 'flutterwave';

/** An LLM provider configuration, as the agents' `OpenRouterConfig` needs it. */
export interface LlmConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly fallbackModel: string | null;
  readonly tokenBudget: number;
}

export type AgentRunnerName = 'real' | 'stub';

/** Typed, defaulted view of the bindings. */
export interface Config {
  readonly version: string;
  readonly dataMode: DataMode;
  readonly demoMode: boolean;
  readonly paymentProvider: PaymentProviderName;
  readonly allowedOrigins: readonly string[];
  readonly workpegInboundUrl: string;
  readonly openrouterModel: string;
  readonly openrouterModelFallback: string;
  readonly publicBaseUrl: string | null;
  readonly syncToken: string | null;
  readonly flutterwave: FlutterwaveConfig | null;
  /* Agent runner ---------------------------------------------------------- */
  readonly agentRunner: AgentRunnerName;
  /** `null` when no key is configured: the runner then uses the deterministic path. */
  readonly llm: LlmConfig | null;
  readonly agentLogLevel: string;
  readonly orderApplier: 'operator' | 'local';
}

export interface FlutterwaveConfig {
  readonly secretKey: string;
  readonly publicKey: string | null;
  readonly webhookHash: string;
}

export const DEFAULT_WORKPEG_INBOUND_URL = 'https://api.workpeg.com/v1/inbound/rows/';

/** Default LLM root when `LLM_BASE_URL` is absent: the documented OpenRouter gateway (§6.4). */
export const DEFAULT_LLM_BASE_URL = 'https://openrouter.ai/api/v1';

/**
 * Default per-run token budget.
 *
 * **Measured, not guessed:** one real demo run against `deepseek-flash` — Sarah's request through
 * Planner + Finance, 13 LLM calls, the model comparing three comfort tiers before validating —
 * consumed **106 904 tokens** (102 647 prompt + 4 257 completion). The first version of this
 * constant was 20 000, which warned on every single real run and was therefore useless.
 *
 * 150 000 leaves room for a run that iterates a little more, and still fires on a genuine runaway
 * (a tool loop that never converges costs multiples of this). It is a warning, never a hard stop:
 * stopping mid-run would trade a cost problem for a broken demo.
 */
export const DEFAULT_AGENT_TOKEN_BUDGET = 150_000;

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  const normalised = value?.trim().toLowerCase();
  if (normalised === undefined || normalised === '') return fallback;
  if (['true', '1', 'yes', 'on'].includes(normalised)) return true;
  if (['false', '0', 'no', 'off'].includes(normalised)) return false;
  return fallback;
}

function parseDataMode(value: string | undefined): DataMode {
  return value?.trim().toLowerCase() === 'workpeg' ? 'workpeg' : 'local-seed';
}

function parsePaymentProvider(value: string | undefined): PaymentProviderName {
  return value?.trim().toLowerCase() === 'flutterwave' ? 'flutterwave' : 'simulator';
}

function parseOrigins(value: string | undefined): readonly string[] {
  if (value === undefined) return [];
  return value
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '');
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? null : trimmed;
}

function parseAgentRunner(value: string | undefined): AgentRunnerName {
  return value?.trim().toLowerCase() === 'stub' ? 'stub' : 'real';
}

/**
 * Parses the per-run token budget.
 *
 * Deliberately **not** fed through `nonEmpty` + a truthiness test: a numeric budget of `0` is a
 * legitimate (if odd) value, and a `??` fallback on a number would have silently meant "no budget"
 * for `0` instead of "the default". Numbers are parsed once, here, and validated explicitly.
 */
function parseTokenBudget(value: string | undefined): number {
  const raw = value?.trim() ?? '';
  if (raw === '') return DEFAULT_AGENT_TOKEN_BUDGET;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_AGENT_TOKEN_BUDGET;
}

/**
 * Decodes the LLM bindings. `LLM_*` wins over the legacy `OPENROUTER_*` names so a deployment can
 * switch provider (DeepSeek today, OpenRouter tomorrow) with an env change and no code change
 * (prompt.md §6.4). No key ⇒ `null`, which is what makes a keyless CI run the deterministic path
 * instead of failing every agent step.
 */
function readLlmConfig(env: Env): LlmConfig | null {
  const apiKey = nonEmpty(env.LLM_API_KEY) ?? nonEmpty(env.OPENROUTER_API_KEY);
  const model = nonEmpty(env.LLM_MODEL) ?? nonEmpty(env.OPENROUTER_MODEL);
  if (apiKey === null || model === null) return null;
  const explicitFallback =
    nonEmpty(env.LLM_MODEL_FALLBACK) ?? nonEmpty(env.OPENROUTER_MODEL_FALLBACK);
  return {
    apiKey,
    baseUrl: (nonEmpty(env.LLM_BASE_URL) ?? DEFAULT_LLM_BASE_URL).replace(/\/+$/, ''),
    model,
    // A fallback equal to the primary is pointless and would double the cost of a failure.
    fallbackModel:
      explicitFallback === null || explicitFallback === model ? null : explicitFallback,
    tokenBudget: parseTokenBudget(env.AGENT_TOKEN_BUDGET),
  };
}

/** Decodes the bindings into `Config`. Never throws: a missing secret yields `null`. */
export function readConfig(env: Env): Config {
  const flutterwaveSecret = nonEmpty(env.FLW_SECRET_KEY);
  const flutterwaveHash = nonEmpty(env.FLW_WEBHOOK_HASH);
  return {
    version: nonEmpty(env.VERSION) ?? '0.1.0',
    dataMode: parseDataMode(env.DATA_MODE),
    demoMode: parseBoolean(env.DEMO_MODE, false),
    paymentProvider: parsePaymentProvider(env.PAYMENT_PROVIDER),
    allowedOrigins: parseOrigins(env.ALLOWED_ORIGINS),
    workpegInboundUrl: nonEmpty(env.WORKPEG_INBOUND_URL) ?? DEFAULT_WORKPEG_INBOUND_URL,
    openrouterModel: nonEmpty(env.OPENROUTER_MODEL) ?? 'openai/gpt-4o-mini',
    openrouterModelFallback: nonEmpty(env.OPENROUTER_MODEL_FALLBACK) ?? 'openai/gpt-4.1-mini',
    publicBaseUrl: nonEmpty(env.PUBLIC_BASE_URL),
    syncToken: nonEmpty(env.SYNC_TOKEN),
    flutterwave:
      flutterwaveSecret !== null && flutterwaveHash !== null
        ? {
            secretKey: flutterwaveSecret,
            publicKey: nonEmpty(env.FLW_PUBLIC_KEY),
            webhookHash: flutterwaveHash,
          }
        : null,
    agentRunner: parseAgentRunner(env.AGENT_RUNNER),
    llm: readLlmConfig(env),
    agentLogLevel: nonEmpty(env.AGENT_LOG_LEVEL) ?? 'info',
    orderApplier: env.ORDER_APPLIER?.trim().toLowerCase() === 'local' ? 'local' : 'operator',
  };
}

/** Parses `WORKPEG_INBOUND_KEYS`; malformed JSON yields an empty map (nothing is sent). */
export function readInboundKeys(env: Env): ReadonlyMap<string, string> {
  const raw = nonEmpty(env.WORKPEG_INBOUND_KEYS);
  if (raw === null) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return new Map();
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return new Map();
  const map = new Map<string, string>();
  for (const [alias, key] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof key === 'string' && key.trim() !== '') map.set(alias, key.trim());
  }
  return map;
}
