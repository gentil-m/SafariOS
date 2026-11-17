/**
 * API errors.
 *
 * Every failure path in the Worker produces `{ error: { code, message, details? } }` with one
 * of the codes of `@safarios/shared` and its matching HTTP status. Routes throw `ApiError`;
 * the central `onError` handler is the only place that writes an error body.
 */
import {
  API_ERROR_STATUS,
  type ApiError as ApiErrorBody,
  type ApiErrorCode,
  apiError,
  validationError,
} from '@safarios/shared';
import { ZodError } from 'zod';

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly status: number;
  readonly details: unknown;

  constructor(code: ApiErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = API_ERROR_STATUS[code];
    this.details = details;
  }

  toBody(): ApiErrorBody {
    return apiError(this.code, this.message, this.details);
  }

  static unauthorized(message = 'Missing or invalid credentials.'): ApiError {
    return new ApiError('unauthorized', message);
  }

  static forbidden(message = 'Credentials do not grant access to this resource.'): ApiError {
    return new ApiError('forbidden', message);
  }

  static notFound(message = 'Resource not found.'): ApiError {
    return new ApiError('not_found', message);
  }

  static conflict(message: string, details?: unknown): ApiError {
    return new ApiError('conflict', message, details);
  }

  static badRequest(message: string, details?: unknown): ApiError {
    return new ApiError('bad_request', message, details);
  }

  static rateLimited(message = 'Too many requests.', details?: unknown): ApiError {
    return new ApiError('rate_limited', message, details);
  }
}

/** Normalises anything thrown by a handler into an `ApiError`. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof ZodError) {
    const body = validationError(error);
    return new ApiError('validation_failed', body.error.message, body.error.details);
  }
  // A malformed JSON body throws inside `zValidator`'s `c.req.json()` before any schema runs:
  // that is a client error (422), not a server failure, and Hono would otherwise report it as 500.
  if (error instanceof Error && /malformed json|invalid json|not valid json/i.test(error.message)) {
    return new ApiError('validation_failed', 'Request body is not valid JSON.');
  }
  if (error instanceof SyntaxError) {
    return new ApiError('validation_failed', 'Request body is not valid JSON.');
  }
  return new ApiError('internal_error', 'Unexpected server error.');
}

/** JSON response with the right status for an error. */
export function errorResponse(error: unknown): Response {
  const apiErrorValue = toApiError(error);
  return Response.json(apiErrorValue.toBody(), { status: apiErrorValue.status });
}
