/**
 * Vitest setup: jest-dom matchers, one cleanup hook, and a clean localStorage per test so a
 * persisted `tripRef`/`tripToken` from one test cannot leak into the next.
 */
import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});
