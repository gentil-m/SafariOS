import { fileURLToPath, URL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * Vite config for the tourist app.
 *
 * `@safarios/shared` is imported from source (workspace dependency, no build step), so Vite has
 * to be told to pre-bundle it: it lives outside this package's root and ships TypeScript.
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@safarios/shared': fileURLToPath(new URL('../shared/src/index.ts', import.meta.url)),
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  server: {
    port: 5173,
  },
  build: {
    // The demo runs on a laptop/projector, but the bundle is static hosting material: keep the
    // warnings meaningful without failing the build on the React baseline.
    chunkSizeWarningLimit: 600,
  },
});
