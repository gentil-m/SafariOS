import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // The mocked LLM replays fixtures; nothing here touches the network or a real clock.
    testTimeout: 20_000,
  },
});
