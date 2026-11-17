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
  OPENROUTER_MODEL?: string;
  OPENROUTER_MODEL_FALLBACK?: string;
  /** Public origin of this Worker, used for Flutterwave redirects. */
  PUBLIC_BASE_URL?: string;

  /* Secrets --------------------------------------------------------------- */
  OPENROUTER_API_KEY?: string;
  /** JSON map `{ "<table alias>": "wpin_..." }`. */
  WORKPEG_INBOUND_KEYS?: string;
  SYNC_TOKEN?: string;
  FLW_PUBLIC_KEY?: string;
  FLW_SECRET_KEY?: string;
  FLW_WEBHOOK_HASH?: string;
}

export type DataMode = 'local-seed' | 'workpeg';
export type PaymentProviderName = 'simulator' | 'flutterwave';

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
}

export interface FlutterwaveConfig {
  readonly secretKey: string;
  readonly publicKey: string | null;
  readonly webhookHash: string;
}

export const DEFAULT_WORKPEG_INBOUND_URL = 'https://api.workpeg.com/v1/inbound/rows/';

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
