/**
 * Small HTTP helpers shared by routes and services.
 *
 * Every Durable Object call goes through `callDo`, which keeps the DO's internal routes on a
 * single internal origin and turns a DO-side failure into a typed error instead of leaking the
 * raw response into a route handler.
 */
import { ApiError } from './errors';

/** Origin used for Durable Object fetches. The DO only looks at the path. */
export const INTERNAL_ORIGIN = 'https://do.internal';

/** JSON body of a DO response, or a typed error. */
export async function readJson<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new ApiError(
      'upstream_error',
      `Durable Object call failed with status ${String(response.status)}.`,
      detail === '' ? undefined : detail,
    );
  }
  return (await response.json()) as T;
}

/** Calls one internal route of a Durable Object stub. */
export async function callDo<T>(stub: DurableObjectStub, path: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method: body === undefined ? 'GET' : 'POST' };
  if (body !== undefined) {
    init.headers = { 'content-type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const response = await stub.fetch(`${INTERNAL_ORIGIN}${path}`, init);
  return readJson<T>(response);
}

/** Case-insensitive header lookup (Workers lower-cases headers, but be explicit). */
export function headerValue(request: Request, name: string): string | null {
  return request.headers.get(name);
}

/** Reads a header or throws `unauthorized`. */
export function requireHeader(request: Request, name: string): string {
  const value = request.headers.get(name);
  if (value === null || value.trim() === '') {
    throw ApiError.unauthorized(`Missing ${name} header.`);
  }
  return value;
}

/** Parses a JSON body, turning a syntax error into a validation failure. */
export async function readJsonBody(request: Request): Promise<unknown> {
  const text = await request.text();
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError('validation_failed', 'Request body is not valid JSON.');
  }
}
