import { fileURLToPath, URL } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

/**
 * Tests run in jsdom and mock the network at the `fetch` boundary (see `src/test/fetch-mock.ts`).
 * Responses are built from the zod schemas of `@safarios/shared`, so a contract change breaks
 * the fixtures instead of silently passing.
 */
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@safarios/shared': fileURLToPath(new URL('../shared/src/index.ts', import.meta.url)),
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  test: {
    environment: 'jsdom',
    globals: false,
    setupFiles: ['./vitest.setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    css: false,
  },
});
