/// <reference types="vite/client" />

/**
 * Public environment values. Everything here is compiled into the browser bundle, so nothing
 * secret may ever appear (prompt.md §12).
 */
interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_WS_URL?: string;
  readonly VITE_PUBLIC_ROOT_DOMAIN?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
