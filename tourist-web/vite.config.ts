import { fileURLToPath, URL } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/** Wrangler dev default (`wrangler dev` with no `--port`). Overridable for alternate backends. */
const BACKEND_DEV_ORIGIN = process.env['SAFARIOS_BACKEND_DEV_ORIGIN'] ?? 'http://127.0.0.1:8787';

/**
 * Vite config for the tourist app.
 *
 * `@safarios/shared` is imported from source (workspace dependency, no build step), so Vite has
 * to be told to pre-bundle it: it lives outside this package's root and ships TypeScript.
 *
 * In dev, leave `VITE_API_BASE_URL` unset so the browser talks to this server (`:5173`) and these
 * proxies forward API calls and WebSockets to the Hono Worker on :8787 — same-origin, no CORS noise.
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
    allowedHosts: ['assistant.localhost'],
    proxy: {
      '/api': { target: BACKEND_DEV_ORIGIN, changeOrigin: true },
      '/health': { target: BACKEND_DEV_ORIGIN, changeOrigin: true },
      '/ws': { target: BACKEND_DEV_ORIGIN, ws: true, changeOrigin: true },
    },
  },
  build: {
    // The demo runs on a laptop/projector, but the bundle is static hosting material: keep the
    // warnings meaningful without failing the build on the React baseline.
    chunkSizeWarningLimit: 600,
  },
});
