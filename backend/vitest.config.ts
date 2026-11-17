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
  OPENROUTER_API_KEY: 'test-openrouter-key',
  FLW_PUBLIC_KEY: 'FLWPUBK_TEST-000000000000000000000000000000000000-X',
  FLW_SECRET_KEY: 'FLWSECK_TEST-000000000000000000000000000000000000-X',
  FLW_WEBHOOK_HASH: 'test-flutterwave-webhook-hash',
} as const;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: { ...TEST_SECRETS },
      },
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    globals: false,
  },
});
