/**
 * Shared zod validation hook.
 *
 * `@hono/zod-validator` defaults to a 400 with its own body shape; the contract requires a **422**
 * `{ error: { code: "validation_failed", message, details } }` (prompt.md §11 + `api/common.ts`),
 * so every route passes this hook and every validation failure looks the same to the clients.
 *
 * A malformed JSON body never reaches the hook: `c.req.json()` throws before validation. The
 * Worker's `onError` classifies that as `validation_failed` too (see `lib/errors.ts`), so a client
 * cannot tell a broken body from a wrong field — both are 422 with the same shape.
 */

import { validationError } from '@safarios/shared';
import type { Context } from 'hono';

interface HookResult {
  readonly success: boolean;
  readonly error?: unknown;
}

export function validationHook(result: HookResult, c: Context): Response | void {
  if (result.success) return;
  const error = result.error;
  const issues =
    error !== null && typeof error === 'object' && 'issues' in error
      ? validationError(error as Parameters<typeof validationError>[0])
      : null;
  const body =
    issues ??
    ({
      error: {
        code: 'validation_failed' as const,
        message: 'Request body failed validation.',
      },
    } as const);
  return c.json(body, 422);
}
