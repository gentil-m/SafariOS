/**
 * Agent runtime configuration (prompt.md §4, §10.1, §18).
 *
 * **No `process.env` read happens in this package.** It runs inside a Cloudflare Worker, where
 * configuration arrives as bindings; the host maps them onto `BedrockConfig` (production) or
 * `OpenRouterConfig` (legacy tests) and passes them in.
 *
 * Production uses Amazon Bedrock Converse (`BEDROCK_MODEL_ID`): xAI Grok (default) or Mistral.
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

/**
 * Default Bedrock region for xAI Grok cross-Region inference profiles on `bedrock-runtime`
 * (`global.xai.grok-*`, `us.xai.grok-*`).
 */
export const DEFAULT_AWS_REGION = 'us-east-1';

/** Default fallback profile when the primary model is throttled (optional `BEDROCK_MODEL_ID_FALLBACK`). */
export const DEFAULT_BEDROCK_FALLBACK_MODEL_ID = 'global.xai.grok-4.6';

/**
 * Default primary model: xAI Grok 4.7 via global inference profile — Converse + tool use.
 * @see https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-xai-grok-4-7.html
 */
export const DEFAULT_BEDROCK_MODEL_ID = 'global.xai.grok-4.7';

export type BedrockReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';

export interface BedrockConfig {
  readonly region: string;
  readonly model: string;
  readonly fallbackModel: string | null;
  readonly bearerToken: string | null;
  readonly accessKeyId: string | null;
  readonly secretAccessKey: string | null;
  readonly sessionToken: string | null;
  readonly timeoutMs: number;
  readonly maxIterations: number;
  /** Per-model call retries. Defaults to two attempts; slow one-shot drafting may choose one. */
  readonly maxAttempts?: number;
  /** Restricts model fallback to empty responses, avoiding a second long wait after timeouts. */
  readonly fallbackOnEmptyResponseOnly?: boolean;
  /** Do not switch to `fallbackModel` after a full request timeout (e.g. long single-shot drafts). */
  readonly skipFallbackOnTimeout?: boolean;
  readonly maxLlmCallsPerRun: number;
  readonly retryAfterMaxMs: number;
  readonly temperature: number;
  /** xAI Grok on Converse: `additionalModelRequestFields.reasoning_effort`. `null` = omit (Mistral). */
  readonly reasoningEffort: BedrockReasoningEffort | null;
  readonly maxOutputTokens: number;
}

export type BedrockConfigReadResult =
  | { readonly ok: true; readonly config: BedrockConfig }
  | ConfigReadFailure;

/** `true` when `modelId` is an on-demand Mistral id or a regional Mistral inference profile. */
export function isMistralBedrockModelId(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  if (id.startsWith('mistral.')) return true;
  return /^[a-z]{2}\./.test(id) && id.includes('mistral');
}

/** `true` when `modelId` is an xAI Grok inference profile or on-demand id supported on Bedrock. */
export function isGrokBedrockModelId(modelId: string): boolean {
  const id = modelId.trim().toLowerCase();
  return id.includes('.xai.grok') || id.startsWith('xai.grok');
}

/** Production-allowed Bedrock model ids (Grok or Mistral). */
export function isAllowedBedrockModelId(modelId: string): boolean {
  return isGrokBedrockModelId(modelId) || isMistralBedrockModelId(modelId);
}

function parseReasoningEffort(raw: string | null): BedrockReasoningEffort | null {
  if (raw === null) return null;
  const normalised = raw.trim().toLowerCase();
  if (
    normalised === 'low' ||
    normalised === 'medium' ||
    normalised === 'high' ||
    normalised === 'xhigh'
  ) {
    return normalised;
  }
  return null;
}

function defaultMaxOutputTokens(modelId: string): number {
  return isMistralBedrockModelId(modelId) ? 4_096 : 8_192;
}

function defaultReasoningEffort(modelId: string): BedrockReasoningEffort | null {
  return isGrokBedrockModelId(modelId) ? 'high' : null;
}

export interface ReadBedrockOptions {
  readonly timeoutMs?: number;
  readonly maxIterations?: number;
  readonly maxLlmCallsPerRun?: number;
  readonly temperature?: number;
}

/**
 * Maps an environment-like record onto `BedrockConfig`. Requires a supported model id and either a
 * Bedrock API key bearer token or IAM access keys for SigV4.
 */
export function readBedrockConfig(
  source: Readonly<Record<string, string | undefined>>,
  options: ReadBedrockOptions = {},
): BedrockConfigReadResult {
  const region = readString(source, 'AWS_REGION') ?? DEFAULT_AWS_REGION;
  const model = readString(source, 'BEDROCK_MODEL_ID') ?? DEFAULT_BEDROCK_MODEL_ID;
  const fallbackRaw = readString(source, 'BEDROCK_MODEL_ID_FALLBACK');
  const fallbackDisabled =
    fallbackRaw !== null && ['none', 'off', 'false'].includes(fallbackRaw.toLowerCase());
  const resolvedFallbackRaw = fallbackDisabled ? null : fallbackRaw;

  if (!isAllowedBedrockModelId(model)) {
    return {
      ok: false,
      missing: ['BEDROCK_MODEL_ID'],
      message: `BEDROCK_MODEL_ID must be an xAI Grok profile (e.g. global.xai.grok-4.7) or a Mistral on-demand / inference id; got "${model}".`,
    };
  }
  if (resolvedFallbackRaw !== null && !isAllowedBedrockModelId(resolvedFallbackRaw)) {
    return {
      ok: false,
      missing: ['BEDROCK_MODEL_ID_FALLBACK'],
      message: `BEDROCK_MODEL_ID_FALLBACK must be a supported Grok or Mistral model id when set; got "${resolvedFallbackRaw}".`,
    };
  }

  const bearerToken = readString(source, 'AWS_BEARER_TOKEN_BEDROCK');
  const accessKeyId = readString(source, 'AWS_ACCESS_KEY_ID');
  const secretAccessKey = readString(source, 'AWS_SECRET_ACCESS_KEY');
  const sessionToken = readString(source, 'AWS_SESSION_TOKEN');

  const hasBearer = bearerToken !== null;
  const hasSigV4 = accessKeyId !== null && secretAccessKey !== null;
  if (!hasBearer && !hasSigV4) {
    return {
      ok: false,
      missing: ['AWS_BEARER_TOKEN_BEDROCK'],
      message:
        'Missing Bedrock credentials: set AWS_BEARER_TOKEN_BEDROCK (Bedrock API key) or AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY for SigV4.',
    };
  }

  const defaultFallback =
    !fallbackDisabled &&
    isGrokBedrockModelId(model) &&
    model.toLowerCase() !== DEFAULT_BEDROCK_FALLBACK_MODEL_ID
      ? DEFAULT_BEDROCK_FALLBACK_MODEL_ID
      : null;
  const fallbackModel =
    resolvedFallbackRaw === null
      ? defaultFallback
      : resolvedFallbackRaw === model
        ? null
        : resolvedFallbackRaw;
  const maxOutputRaw = readString(source, 'BEDROCK_MAX_OUTPUT_TOKENS');
  const maxOutputParsed = maxOutputRaw === null ? null : Number.parseInt(maxOutputRaw, 10);
  const maxOutputTokens =
    maxOutputParsed !== null && Number.isInteger(maxOutputParsed) && maxOutputParsed > 0
      ? maxOutputParsed
      : defaultMaxOutputTokens(model);
  const reasoningRaw = parseReasoningEffort(readString(source, 'BEDROCK_REASONING_EFFORT'));
  const reasoningEffort = reasoningRaw ?? defaultReasoningEffort(model);

  return {
    ok: true,
    config: {
      region,
      model,
      fallbackModel,
      bearerToken,
      accessKeyId: hasSigV4 ? accessKeyId : null,
      secretAccessKey: hasSigV4 ? secretAccessKey : null,
      sessionToken,
      timeoutMs: options.timeoutMs ?? LLM_TIMEOUT_MS,
      maxIterations: options.maxIterations ?? MAX_TOOL_ITERATIONS,
      maxLlmCallsPerRun: options.maxLlmCallsPerRun ?? MAX_TOOL_ITERATIONS + 2,
      retryAfterMaxMs: RETRY_AFTER_MAX_MS,
      temperature: options.temperature ?? 0.2,
      reasoningEffort,
      maxOutputTokens,
    },
  };
}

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
