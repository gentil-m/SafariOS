import { cloudflareTest } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Workers runtime test harness: every test runs inside workerd with the real bindings from
// `wrangler.jsonc` (three Durable Objects, vars, secrets).
//
// Secrets are injected here rather than read from a `.dev.vars` file, so `pnpm test` works on a
// fresh clone with no local setup. They are obviously fake values.
const TEST_SECRETS = {
  SYNC_TOKEN: 'test-sync-token-0123456789',
  WORKPEG_INBOUND_KEYS: JSON.stringify({
    agent_orders: 'wpin_test_agent_orders_key',
    agent_logs: 'wpin_test_agent_logs_key',
    trips: 'wpin_test_trips_key',
    channel_messages: 'wpin_test_channel_messages_key',
  }),
  AWS_BEARER_TOKEN_BEDROCK: 'test-bedrock-bearer-token',
  AWS_ACCESS_KEY_ID: 'AKIATEST000000000000',
  AWS_SECRET_ACCESS_KEY: 'test-aws-secret-access-key',
  AWS_SESSION_TOKEN: 'test-aws-session-token',
  FLW_PUBLIC_KEY: 'FLWPUBK_TEST-000000000000000000000000000000000000-X',
  FLW_SECRET_KEY: 'FLWSECK_TEST-000000000000000000000000000000000000-X',
  FLW_WEBHOOK_HASH: 'test-flutterwave-webhook-hash',
  SASPAY_API_KEY: 'sk_test_safarios-test-key',
  AUTH_JWT_SECRET: 'test-auth-jwt-secret-0123456789abcd',
  MAIL_HOST: '',
  MAIL_PORT: '',
  MAIL_USERNAME: '',
  MAIL_PASSWORD: '',
  MAIL_FROM_ADDRESS: '',
  MAIL_FROM_NAME: '',
  GOOGLE_CLIENT_ID: 'test-google-client-id.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
  GOOGLE_REDIRECT_URI: 'http://localhost:5173/api/auth/google/callback',
  GOOGLE_TOKEN_ENCRYPTION_KEY: 'test-google-token-encryption-key-32b',
  WORKPEG_PERMISSION_SECRET: 'test-workpeg-permission-secret',
  WORKPEG_KEY_ENCRYPTION_KEY: 'a'.repeat(64),
  TELEGRAM_BOT_TOKEN: 'test-telegram-bot-token',
  TELEGRAM_WEBHOOK_SECRET: 'test-telegram-webhook-secret',
  GREEN_API_URL: 'https://example.api.greenapi.com',
  GREEN_API_ID_INSTANCE: '1000000001',
  GREEN_API_TOKEN: 'test-green-api-token',
  GREEN_API_WEBHOOK_SECRET: 'test-green-api-webhook-secret',
  BOOKING_DEMAND_API_TOKEN: '',
  BOOKING_AFFILIATE_ID: '',
} as const;

/**
 * Bindings the suite needs beyond the secrets.
 *
 * `AGENT_RUNNER=stub` is the default **for this suite only**, and deliberately so: most backend
 * tests assert the Durable Object's *scheduling* rules — one step per alarm, the iteration cap,
 * idempotency per event id — and they assert them against the deterministic stub whose plans are
 * fixed and countable. The real runner is the product path and is exercised end to end by
 * `test/demo-e2e.test.ts`, which switches this binding back to `real` before it creates any
 * Durable Object (see that file). A suite-wide `real` default would make every DO test depend on a
 * model stub it does not care about.
 */
const TEST_VARS = {
  // Keep the suite isolated from production integrations even when production defaults change.
  ENVIRONMENT: 'test',
  DATA_MODE: 'local-seed',
  DEMO_MODE: 'true',
  PAYMENT_PROVIDER: 'simulator',
  PAYOUTS_ENABLED: 'false',
  ORDER_APPLIER: 'local',
  ASSISTANT_ADMIN_EMAILS: 'reviewer@example.com',
  // Keep the existing review workflow covered; the auto-approval test removes this override.
  ASSISTANT_AUTO_APPROVE: 'false',
  AGENT_RUNNER: 'stub',
  AWS_REGION: 'us-east-1',
  BEDROCK_MODEL_ID: 'global.xai.grok-4.7',
} as const;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: { ...TEST_SECRETS, ...TEST_VARS },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    globals: false,
    setupFiles: ['./test/setup-llm.ts'],
    // A whole demo run is a chain of alarms and DO round trips; the default 5 s is too tight for
    // the end-to-end test, which drives six scenarios in one file.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
