/**
 * Typed failures shared by the tools, the agents and the orchestrator.
 *
 * A tool never throws at its boundary: it returns `{ ok: false, ... }` with a machine-readable
 * `code` and a message the model can read and act on. Throwing would make the LLM blind to *why*
 * it failed, which is how an agent starts inventing a price to escape a dead end (R7).
 */

export type ToolFailureCode =
  | 'unknown_tool'
  | 'invalid_arguments'
  | 'invalid_json'
  | 'not_found'
  | 'not_offered'
  | 'unavailable'
  | 'conflict'
  | 'invalid_state'
  | 'handler_error'
  | 'unsupported'
  | 'revision_price_increase';

export interface ToolFailure {
  readonly ok: false;
  readonly code: ToolFailureCode;
  readonly message: string;
  /** Extra machine-readable detail (never a price we did not compute). */
  readonly details?: Readonly<Record<string, unknown>>;
}

export type ToolSuccess<T> = { readonly ok: true; readonly output: T };
export type ToolResult<T> = ToolSuccess<T> | ToolFailure;

export function fail(
  code: ToolFailureCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): ToolFailure {
  return { ok: false, code, message, ...(details === undefined ? {} : { details }) };
}

export function succeed<T>(output: T): ToolSuccess<T> {
  return { ok: true, output };
}

/**
 * Why a run stopped using the LLM. Kept separate from `ToolFailureCode`: this is about the
 * model, not about a business rule.
 */
export type LlmFailureReason =
  | 'timeout'
  | 'http_error'
  | 'network_error'
  | 'malformed_response'
  | 'empty_response'
  | 'iteration_cap'
  | 'no_config';

/** Thrown only for programmer errors (a bug in the agent layer), never for business outcomes. */
export class AgentInvariantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentInvariantError';
  }
}
