/**
 * Shared API pieces: error shape, page/query helpers, path parameter schemas.
 *
 * Section 11: JSON, camelCase in the API, snake_case in tables.
 * Errors are always `{ error: { code, message, details? } }` with a proper HTTP status.
 */
import { z } from 'zod';

/* ------------------------------------------------------------------------- */
/* Errors                                                                    */
/* ------------------------------------------------------------------------- */

/**
 * Error codes, one per failure mode the backend can produce. Keeping them enumerated means
 * the tourist app and the Peg can localise messages instead of string-matching.
 */
export const API_ERROR_CODES = [
  'bad_request',
  'validation_failed',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'rate_limited',
  'route_not_offered',
  'budget_exceeded',
  'payment_failed',
  'upstream_error',
  'service_unavailable',
  'internal_error',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];
export const apiErrorCodeSchema = z.enum(API_ERROR_CODES);

export const apiErrorSchema = z.object({
  error: z.object({
    code: apiErrorCodeSchema,
    message: z.string().min(1),
    /** Machine-readable context (field issues, conflicting refs, amounts…). */
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

/** Builds an error body. Every route's failure path goes through this helper. */
export function apiError(code: ApiErrorCode, message: string, details?: unknown): ApiError {
  return {
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  };
}

/** zod → API error body, for `zValidator` failures. */
export function validationError(error: z.ZodError): ApiError {
  return apiError(
    'validation_failed',
    'Request body failed validation.',
    error.issues.map((issue) => ({
      path: issue.path.map((segment) => String(segment)).join('.'),
      message: issue.message,
    })),
  );
}

/** HTTP status per code, so route handlers never hand-pick a number. */
export const API_ERROR_STATUS: Record<ApiErrorCode, number> = {
  bad_request: 400,
  validation_failed: 422,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  route_not_offered: 422,
  budget_exceeded: 422,
  payment_failed: 402,
  upstream_error: 502,
  service_unavailable: 503,
  internal_error: 500,
};

/* ------------------------------------------------------------------------- */
/* Common payload pieces                                                     */
/* ------------------------------------------------------------------------- */

/** `{ ok: true }` acknowledgement. */
export const okSchema = z.object({ ok: z.literal(true) });
export type Ok = z.infer<typeof okSchema>;

/** Trip access token: an unguessable opaque string handed to the tourist at creation. */
export const tripTokenSchema = z.string().min(32);
export type TripToken = z.infer<typeof tripTokenSchema>;

/** Sync token header value (Peg → backend). */
export const syncTokenSchema = z.string().min(16);

/** Path parameter `:ref`. */
export const refParamSchema = z.object({ ref: z.string().min(1) });

/** Query helper: `?limit=&offset=`. */
export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

/** Query helper: `?since=<ISO datetime>`. */
export const sinceQuerySchema = z.object({
  since: z.iso.datetime(),
});
