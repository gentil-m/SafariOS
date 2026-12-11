/**
 * Worker bindings and runtime configuration.
 *
 * `wrangler.jsonc` declares the variables and the required secret names; secrets themselves
 * are never in code or in the repo (`.dev.vars` locally, `wrangler secret put` in prod).
 *
 * Every value is decoded once, here, into a typed `Config` so no route or service ever reads
 * a raw string binding and re-implements a fallback.
 */

import {
  type BedrockReasoningEffort,
  DEFAULT_AWS_REGION,
  DEFAULT_BEDROCK_MODEL_ID,
  readBedrockConfig,
} from '@safarios/agents';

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
  /** `development`, `test`, or `production`. In production DEMO_MODE never bypasses auth. */
  ENVIRONMENT?: string;
  /** `true` enables the simulator endpoints and the demo shortcuts in non-production envs. */
  DEMO_MODE?: string;
  /** Comma-separated Google-authenticated operator admin allowlist. */
  OPERATOR_ADMIN_EMAILS?: string;
  /** `simulator`, `flutterwave` or `saspay`. */
  PAYMENT_PROVIDER?: string;
  /**
   * `true` enables outbound partner payouts. Off by default: payouts move real money and SasPay
   * live payouts require a whitelisted fixed egress IP.
   */
  PAYOUTS_ENABLED?: string;
  /** Explicitly selects `sandbox` or `live`; unset/invalid fails closed. */
  PAYOUTS_MODE?: string;
  /** Fixed outbound IP provisioned for live payouts, when applicable. */
  PAYOUTS_FIXED_EGRESS_IP?: string;
  /** Explicit operator confirmation that SasPay has allowlisted the fixed egress IP. */
  PAYOUTS_SASPAY_IP_WHITELISTED?: string;
  /** Comma-separated list of allowed browser origins. */
  ALLOWED_ORIGINS?: string;
  WORKPEG_INBOUND_URL?: string;
  /** Comma-separated Workpeg business UUIDs whose request-review hooks may enqueue mail. */
  WORKPEG_BUSINESS_IDS?: string;
  /** Signing secret for Workpeg permission webhooks (platform-provided once). */
  WORKPEG_PERMISSION_SECRET?: string;
  /** 32-byte hex key for encrypting Workpeg inbound keys before persisting in KV. */
  WORKPEG_KEY_ENCRYPTION_KEY?: string;
  /** Stores encrypted inbound grants and delivery idempotency. */
  WORKPEG_KV?: KVNamespace;
  /** Public origin of this Worker, used for Flutterwave redirects. */
  PUBLIC_BASE_URL?: string;
  /** Root hostname used for the shared `assistant.<domain>` workspace and CORS. */
  PUBLIC_ROOT_DOMAIN?: string;
  /** Comma-separated Google-authenticated admin email allowlist for assistant review. */
  ASSISTANT_ADMIN_EMAILS?: string;
  /** Automatically approve assistants after a valid identity document is stored. */
  ASSISTANT_AUTO_APPROVE?: string;
  /** Private R2 bucket for sensitive assistant identity documents; no public URLs are issued. */
  IDENTITY_DOCS?: R2Bucket;
  /** Private R2 bucket for blog images; served through a public Worker route by opaque media ref. */
  BLOG_MEDIA?: R2Bucket;
  /** Optional Geoapify API key; kept server-side for tourist-site search only. */
  GEOAPIFY_API_KEY?: string;
  /** `test` or `production`; production must be enabled explicitly. */
  AMADEUS_ENVIRONMENT?: string;
  /** `sandbox` or `production`; defaults to Booking.com's live Demand API. */
  BOOKING_DEMAND_ENVIRONMENT?: string;

  /* Agent runner (prompt.md §4, §10.1) ------------------------------------ */
  /** `real` (the agents in `agents/`) or `stub` (the deterministic Phase-1 runner). */
  AGENT_RUNNER?: string;
  /** AWS Region for Bedrock `bedrock-runtime` (e.g. `eu-west-3`). */
  AWS_REGION?: string;
  /** Primary Bedrock model id (Converse), e.g. `global.xai.grok-4.7`. */
  BEDROCK_MODEL_ID?: string;
  BEDROCK_MODEL_ID_FALLBACK?: string;
  /** Private Node gateway that can hold Bedrock's HTTP/2 bidirectional Sonic stream. */
  BEDROCK_VOICE_GATEWAY_URL?: string;
  BEDROCK_REASONING_EFFORT?: string;
  BEDROCK_MAX_OUTPUT_TOKENS?: string;
  /** Per-run token budget: the runner logs a warning (with numbers) when a run exceeds it. */
  AGENT_TOKEN_BUDGET?: string;
  /** `debug` | `info` | `warn` | `error`. */
  AGENT_LOG_LEVEL?: string;
  /** `local` applies low-risk orders itself (no Peg); `operator` leaves them for the Peg. */
  ORDER_APPLIER?: string;

  /* Secrets --------------------------------------------------------------- */
  /** Bedrock API key (bearer). Alternative to IAM keys below. */
  AWS_BEARER_TOKEN_BEDROCK?: string;
  AWS_ACCESS_KEY_ID?: string;
  AWS_SECRET_ACCESS_KEY?: string;
  AWS_SESSION_TOKEN?: string;
  /** Shared signing secret for short-lived voice-gateway session tokens. */
  VOICE_SESSION_SIGNING_SECRET?: string;
  /** Optional static fallback for isolated tests; production grants arrive through the callback. */
  WORKPEG_INBOUND_KEYS?: string;
  SYNC_TOKEN?: string;
  FLW_PUBLIC_KEY?: string;
  FLW_SECRET_KEY?: string;
  FLW_WEBHOOK_HASH?: string;
  /** SasPay secret key (sk_test_... in development, sk_live_... in production). */
  SASPAY_API_KEY?: string;
  /** SasPay webhook signing secret (X-Webhook-Signature HMAC-SHA256). */
  SASPAY_WEBHOOK_SECRET?: string;
  /** Optional Booking.com Demand API bearer token; never expose to the browser. */
  BOOKING_DEMAND_API_TOKEN?: string;
  /** Booking.com affiliate ID sent in the backend-only X-Affiliate-Id header. */
  BOOKING_AFFILIATE_ID?: string;

  /* Tourist auth (D1 + JWT + SMTP) ---------------------------------------- */
  AUTH_DB: D1Database;
  AUTH_JWT_SECRET?: string;
  /** Tourist web origin for links in emails (e.g. http://localhost:5173). */
  PUBLIC_APP_ORIGIN?: string;
  MAIL_HOST?: string;
  MAIL_PORT?: string;
  MAIL_USERNAME?: string;
  MAIL_PASSWORD?: string;
  MAIL_FROM_ADDRESS?: string;
  MAIL_FROM_NAME?: string;

  /* Google OAuth (tourist sign-in + Calendar) -------------------------------- */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;
  GOOGLE_TOKEN_ENCRYPTION_KEY?: string;

  /* Optional flight search provider --------------------------------------- */
  AMADEUS_CLIENT_ID?: string;
  AMADEUS_CLIENT_SECRET?: string;

  /* Telegram bot (optional; the webhook stays dark until both are set) ------- */
  TELEGRAM_BOT_TOKEN?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** Public @username, without secrets. Used to build the Settings deep link. */
  TELEGRAM_BOT_USERNAME?: string;

  /**
   * Green API WhatsApp instance (optional). All four are required to open
   * `POST /api/whatsapp/webhook`. The token is a secret: `.dev.vars` or `wrangler secret put`.
   */
  GREEN_API_URL?: string;
  GREEN_API_ID_INSTANCE?: string;
  GREEN_API_TOKEN?: string;
  /** Compared with the `Authorization: Bearer` value Green API sends for `webhookUrlToken`. */
  GREEN_API_WEBHOOK_SECRET?: string;
}

export type DataMode = 'local-seed' | 'workpeg';
export type PaymentProviderName = 'simulator' | 'flutterwave' | 'saspay';

/** Amazon Bedrock configuration for the agents' `BedrockClient`. */
export interface LlmConfig {
  readonly region: string;
  readonly model: string;
  readonly fallbackModel: string | null;
  readonly bearerToken: string | null;
  readonly accessKeyId: string | null;
  readonly secretAccessKey: string | null;
  readonly sessionToken: string | null;
  readonly tokenBudget: number;
  readonly reasoningEffort: BedrockReasoningEffort | null;
  readonly maxOutputTokens: number;
}

export type AgentRunnerName = 'real' | 'stub';

/** Typed, defaulted view of the bindings. */
export interface Config {
  readonly version: string;
  readonly environment: string;
  readonly isProduction: boolean;
  readonly dataMode: DataMode;
  readonly demoMode: boolean;
  readonly paymentProvider: PaymentProviderName;
  /** Outbound payouts are off unless explicitly enabled; see `PayoutService.gatewayStatus()`. */
  readonly payoutsEnabled: boolean;
  /** An explicit provider mode is required so test keys cannot be used in a live deployment. */
  readonly payoutsMode: 'sandbox' | 'live' | null;
  readonly payoutsFixedEgressIp: string | null;
  readonly payoutsSasPayIpWhitelisted: boolean;
  readonly allowedOrigins: readonly string[];
  readonly workpegInboundUrl: string;
  readonly workpegBusinessIds: readonly string[];
  readonly publicBaseUrl: string | null;
  readonly publicRootDomain: string | null;
  readonly assistantAdminEmails: readonly string[];
  readonly operatorAdminEmails: readonly string[];
  readonly assistantAutoApprove: boolean;
  readonly publicAppOrigin: string | null;
  readonly geoapifyApiKey: string | null;
  readonly syncToken: string | null;
  readonly flutterwave: FlutterwaveConfig | null;
  readonly saspay: SasPayConfig | null;
  readonly amadeus: AmadeusConfig | null;
  readonly bookingDemand: BookingDemandConfig | null;
  /* Agent runner ---------------------------------------------------------- */
  readonly agentRunner: AgentRunnerName;
  /** `null` when no Bedrock credentials or model are configured: deterministic path only. */
  readonly llm: LlmConfig | null;
  /** Safe setup guidance from readBedrockConfig; never contains credential values. */
  readonly llmConfigurationIssue?: string | null;
  readonly voiceGatewayUrl: string | null;
  readonly voiceSessionSigningSecret: string | null;
  readonly agentLogLevel: string;
  readonly orderApplier: 'operator' | 'local';
  /** Both secrets are required. Missing either one leaves the webhook unmounted in practice (404). */
  readonly telegram: TelegramConfig | null;
  /** All four Green API values are required. Missing any one leaves the webhook dark (404). */
  readonly whatsapp: WhatsAppConfig | null;
}

export interface TelegramConfig {
  readonly botToken: string;
  readonly webhookSecret: string;
  /** Without the leading @. Null until getMe or TELEGRAM_BOT_USERNAME fills it. */
  readonly botUsername: string | null;
}

/** Green API instance used to send text. The token is never logged; it only appears in the request path. */
export interface WhatsAppConfig {
  /** `https://<host>` origin only, for example `https://7107.api.greenapi.com`. */
  readonly apiUrl: string;
  readonly idInstance: string;
  readonly apiToken: string;
  readonly webhookSecret: string;
}

export interface FlutterwaveConfig {
  readonly secretKey: string;
  readonly publicKey: string | null;
  readonly webhookHash: string;
}

export interface SasPayConfig {
  readonly apiKey: string;
  readonly webhookSecret?: string | null;
}

export interface AmadeusConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly environment: 'test' | 'production';
}

export interface BookingDemandConfig {
  readonly apiToken: string;
  readonly affiliateId: string;
  readonly environment: 'sandbox' | 'production';
}

export const DEFAULT_WORKPEG_INBOUND_URL = 'https://api.workpeg.com/v1/inbound/rows/';

export { DEFAULT_AWS_REGION, DEFAULT_BEDROCK_MODEL_ID };

/**
 * Default per-run token budget.
 *
 * **Measured, not guessed:** one real demo run against Bedrock (Mistral Large, later Grok 4.7) — Sarah's request through
 * Planner + Finance, 13 LLM calls, the model comparing three comfort tiers before validating —
 * consumed **106 904 tokens** (102 647 prompt + 4 257 completion). The first version of this
 * constant was 20 000, which warned on every single real run and was therefore useless.
 *
 * 150 000 leaves room for a run that iterates a little more, and still fires on a genuine runaway
 * (a tool loop that never converges costs multiples of this). It is a warning, never a hard stop:
 * stopping mid-run would trade a cost problem for a broken demo.
 */
export const DEFAULT_AGENT_TOKEN_BUDGET = 250_000;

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
  const provider = value?.trim().toLowerCase();
  if (provider === 'flutterwave' || provider === 'saspay') return provider;
  return 'simulator';
}

function parsePayoutsMode(value: string | undefined): 'sandbox' | 'live' | null {
  const mode = value?.trim().toLowerCase();
  return mode === 'sandbox' || mode === 'live' ? mode : null;
}

function parseOrigins(value: string | undefined): readonly string[] {
  if (value === undefined) return [];
  return value
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '');
}

function parseWorkpegBusinessIds(value: string | undefined): readonly string[] {
  if (value === undefined) return [];
  return [...new Set(value.split(',').map((id) => id.trim()).filter((id) => id !== ''))];
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? null : trimmed;
}

function parseAgentRunner(value: string | undefined): AgentRunnerName {
  return value?.trim().toLowerCase() === 'stub' ? 'stub' : 'real';
}

function parseTokenBudget(value: string | undefined): number {
  const raw = value?.trim() ?? '';
  if (raw === '') return DEFAULT_AGENT_TOKEN_BUDGET;
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_AGENT_TOKEN_BUDGET;
}

/**
 * Decodes Bedrock LLM bindings. No credentials or unsupported model id ⇒ `null` (deterministic path).
 */
function readLlmConfig(env: Env): { config: LlmConfig | null; issue: string | null } {
  const read = readBedrockConfig({
    AWS_REGION: env.AWS_REGION,
    BEDROCK_MODEL_ID: env.BEDROCK_MODEL_ID,
    BEDROCK_MODEL_ID_FALLBACK: env.BEDROCK_MODEL_ID_FALLBACK,
    BEDROCK_REASONING_EFFORT: env.BEDROCK_REASONING_EFFORT,
    BEDROCK_MAX_OUTPUT_TOKENS: env.BEDROCK_MAX_OUTPUT_TOKENS,
    AWS_BEARER_TOKEN_BEDROCK: env.AWS_BEARER_TOKEN_BEDROCK,
    AWS_ACCESS_KEY_ID: env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: env.AWS_SECRET_ACCESS_KEY,
    AWS_SESSION_TOKEN: env.AWS_SESSION_TOKEN,
  });
  if (!read.ok) return { config: null, issue: read.message };

  const bedrock = read.config;
  return {
    config: {
      region: bedrock.region,
      model: bedrock.model,
      fallbackModel: bedrock.fallbackModel,
      bearerToken: bedrock.bearerToken,
      accessKeyId: bedrock.accessKeyId,
      secretAccessKey: bedrock.secretAccessKey,
      sessionToken: bedrock.sessionToken,
      reasoningEffort: bedrock.reasoningEffort,
      maxOutputTokens: bedrock.maxOutputTokens,
      tokenBudget: parseTokenBudget(env.AGENT_TOKEN_BUDGET),
    },
    issue: null,
  };
}

function readBookingDemandConfig(env: Env): BookingDemandConfig | null {
  const apiToken = nonEmpty(env.BOOKING_DEMAND_API_TOKEN);
  const affiliateIdRaw = nonEmpty(env.BOOKING_AFFILIATE_ID);
  if (apiToken === null || affiliateIdRaw === null) return null;

  const affiliateId = Number(affiliateIdRaw);
  if (!Number.isSafeInteger(affiliateId) || affiliateId < 0) return null;
  return {
    apiToken,
    affiliateId: String(affiliateId),
    environment:
      env.BOOKING_DEMAND_ENVIRONMENT?.trim().toLowerCase() === 'sandbox' ? 'sandbox' : 'production',
  };
}

/** Decodes the bindings into `Config`. Never throws: a missing secret yields `null`. */
export function readConfig(env: Env): Config {
  const llm = readLlmConfig(env);
  const flutterwaveSecret = nonEmpty(env.FLW_SECRET_KEY);
  const flutterwaveHash = nonEmpty(env.FLW_WEBHOOK_HASH);
  const saspayApiKey = nonEmpty(env.SASPAY_API_KEY);
  const amadeusClientId = nonEmpty(env.AMADEUS_CLIENT_ID);
  const amadeusClientSecret = nonEmpty(env.AMADEUS_CLIENT_SECRET);
  // Unknown is safer than silently treating a production deployment as development. Local
  // Wrangler configuration declares `development` explicitly.
  const environment = nonEmpty(env.ENVIRONMENT)?.toLowerCase() ?? 'unknown';
  const isProduction = environment === 'production' || environment === 'prod';
  const assistantAdmins = (env.ASSISTANT_ADMIN_EMAILS ?? '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email !== '');
  const operatorAdmins = (env.OPERATOR_ADMIN_EMAILS ?? '')
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter((email) => email !== '');

  return {
    version: nonEmpty(env.VERSION) ?? '0.1.0',
    environment,
    isProduction,
    dataMode: parseDataMode(env.DATA_MODE),
    demoMode: !isProduction && parseBoolean(env.DEMO_MODE, false),
    paymentProvider: parsePaymentProvider(env.PAYMENT_PROVIDER),
    payoutsEnabled: parseBoolean(env.PAYOUTS_ENABLED, false),
    payoutsMode: parsePayoutsMode(env.PAYOUTS_MODE),
    payoutsFixedEgressIp: nonEmpty(env.PAYOUTS_FIXED_EGRESS_IP),
    payoutsSasPayIpWhitelisted: parseBoolean(env.PAYOUTS_SASPAY_IP_WHITELISTED, false),
    allowedOrigins: parseOrigins(env.ALLOWED_ORIGINS),
    workpegInboundUrl: nonEmpty(env.WORKPEG_INBOUND_URL) ?? DEFAULT_WORKPEG_INBOUND_URL,
    workpegBusinessIds: parseWorkpegBusinessIds(env.WORKPEG_BUSINESS_IDS),
    publicBaseUrl: nonEmpty(env.PUBLIC_BASE_URL),
    publicRootDomain: nonEmpty(env.PUBLIC_ROOT_DOMAIN)?.toLowerCase().replace(/\.$/, '') ?? null,
    assistantAdminEmails: assistantAdmins,
    operatorAdminEmails: [...new Set([...operatorAdmins, ...assistantAdmins])],
    assistantAutoApprove: parseBoolean(env.ASSISTANT_AUTO_APPROVE, true),
    publicAppOrigin: nonEmpty(env.PUBLIC_APP_ORIGIN),
    geoapifyApiKey: nonEmpty(env.GEOAPIFY_API_KEY),
    syncToken: nonEmpty(env.SYNC_TOKEN),
    flutterwave:
      flutterwaveSecret !== null && flutterwaveHash !== null
        ? {
            secretKey: flutterwaveSecret,
            publicKey: nonEmpty(env.FLW_PUBLIC_KEY),
            webhookHash: flutterwaveHash,
          }
        : null,
    saspay:
      saspayApiKey === null
        ? null
        : {
            apiKey: saspayApiKey,
            webhookSecret: nonEmpty(env.SASPAY_WEBHOOK_SECRET),
          },
    amadeus:
      amadeusClientId !== null && amadeusClientSecret !== null
        ? {
            clientId: amadeusClientId,
            clientSecret: amadeusClientSecret,
            environment:
              env.AMADEUS_ENVIRONMENT?.trim().toLowerCase() === 'production'
                ? 'production'
                : 'test',
          }
        : null,
    bookingDemand: readBookingDemandConfig(env),
    agentRunner: parseAgentRunner(env.AGENT_RUNNER),
    llm: llm.config,
    llmConfigurationIssue: llm.issue,
    voiceGatewayUrl: nonEmpty(env.BEDROCK_VOICE_GATEWAY_URL),
    voiceSessionSigningSecret: nonEmpty(env.VOICE_SESSION_SIGNING_SECRET),
    agentLogLevel: nonEmpty(env.AGENT_LOG_LEVEL) ?? 'info',
    orderApplier: env.ORDER_APPLIER?.trim().toLowerCase() === 'local' ? 'local' : 'operator',
    telegram: readTelegramConfig(env),
    whatsapp: readWhatsAppConfig(env),
  };
}

/** The bot is off unless both secrets are set, so a half-configured deploy cannot accept unsigned updates. */
export function readTelegramConfig(env: Env): TelegramConfig | null {
  const botToken = nonEmpty(env.TELEGRAM_BOT_TOKEN);
  const webhookSecret = nonEmpty(env.TELEGRAM_WEBHOOK_SECRET);
  if (botToken === null || webhookSecret === null) return null;
  const rawUsername = nonEmpty(env.TELEGRAM_BOT_USERNAME);
  const botUsername = rawUsername === null ? null : rawUsername.replace(/^@/, '');
  return { botToken, webhookSecret, botUsername };
}

/**
 * The WhatsApp route stays off unless the instance URL, id, token, and webhook secret are all set.
 * A partial config must not accept unsigned notifications or send with a missing token.
 */
export function readWhatsAppConfig(env: Env): WhatsAppConfig | null {
  const apiUrl = whatsAppApiOrigin(nonEmpty(env.GREEN_API_URL));
  const idInstance = nonEmpty(env.GREEN_API_ID_INSTANCE);
  const apiToken = nonEmpty(env.GREEN_API_TOKEN);
  const webhookSecret = authorizationToken(nonEmpty(env.GREEN_API_WEBHOOK_SECRET) ?? '');
  if (
    apiUrl === null ||
    idInstance === null ||
    !/^\d{1,12}$/.test(idInstance) ||
    apiToken === null ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(apiToken) ||
    webhookSecret === null
  ) {
    return null;
  }
  return { apiUrl, idInstance, apiToken, webhookSecret };
}

/** `https` origin only, so a pasted send URL cannot keep the token in the stored base. */
function whatsAppApiOrigin(raw: string | null): string | null {
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/** Strips a leading `Bearer` or `Basic` scheme. Green API sends `Authorization: Bearer <token>`. */
export function authorizationToken(value: string): string | null {
  const trimmed = value.trim();
  const scheme = /^(?:bearer|basic)\s+/i.exec(trimmed);
  const token = (scheme === null ? trimmed : trimmed.slice(scheme[0].length)).trim();
  if (token === '' || token.length > 200 || /\s/.test(token)) return null;
  return token;
}

/** Parses `WORKPEG_INBOUND_KEYS`; malformed JSON yields an empty map (nothing is sent). */
export interface GoogleOAuthEnvConfig {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly redirectUri: string;
}

export function readGoogleOAuthConfig(env: Env): GoogleOAuthEnvConfig | null {
  const clientId = nonEmpty(env.GOOGLE_CLIENT_ID);
  const clientSecret = nonEmpty(env.GOOGLE_CLIENT_SECRET);
  const redirectUri = nonEmpty(env.GOOGLE_REDIRECT_URI);
  if (clientId === null || clientSecret === null || redirectUri === null) return null;
  return { clientId, clientSecret, redirectUri };
}

export function readGoogleTokenEncryptionKey(env: Env): string | null {
  return nonEmpty(env.GOOGLE_TOKEN_ENCRYPTION_KEY);
}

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
