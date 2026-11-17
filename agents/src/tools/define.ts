/**
 * The tool layer: one place that turns a zod-declared, deterministic handler into something the
 * LLM can call (prompt.md §10, §18 "tools declared with zod and converted to JSON schema").
 *
 * A `ToolSpec` is what an agent's `tools.ts` exports. `toAgentTool` adapts it to the
 * `AgentTool` shape the OpenRouter loop executes, binding the run's `AgentContext` — so handlers
 * never see the conversation, and the model never sees the ports.
 *
 * Handlers return `ToolResult<T>`: a typed failure (`{ ok: false, code, message }`) is a normal
 * answer the model reads and can correct, not an exception. The loop still records it as an
 * `error` in the action log (via `resultStatus`), because a refused business action is worth
 * seeing in the operator's log.
 *
 * **Typing note.** `ToolSpec` stores its handler with an `unknown` input, because a list of tools
 * is heterogeneous: `readonly ToolSpec[]` has to hold handlers with different argument shapes. The
 * checked boundary is `defineTool`, which infers the input type from the zod schema; after that the
 * schema is the runtime guard (the loop validates before calling). The single cast in
 * `defineTool` is the only place the type is loosened, and it cannot be reached without a schema.
 */
import type { ZodType, z } from 'zod';
import type { ToolResult } from '../errors';
import type { AgentTool, ToolDefinition } from '../llm/openrouter';
import { toJsonSchema } from '../llm/openrouter';
import type { AgentContext } from '../ports';

/**
 * One tool: a name, a description, a zod schema and a deterministic handler.
 *
 * The handler's input type is `z.output<S>`, i.e. exactly what the schema produces after parsing.
 * That keeps the handler and the schema from drifting (including under `exactOptionalPropertyTypes`,
 * where an optional schema field is `T | undefined`).
 */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly schema: ZodType;
  /** Called only after `schema` accepted the input. */
  readonly handler: (input: never, context: AgentContext) => Promise<ToolResult<unknown>>;
}

/** Declares a tool; the handler's input type is inferred from the schema. */
export function defineTool<S extends ZodType>(spec: {
  readonly name: string;
  readonly description: string;
  readonly schema: S;
  /**
   * The result is `ToolResult<unknown>` on purpose: several tools answer with one of a few shapes
   * depending on the branch (`check_availability` reports rooms *or* permits *or* a resource),
   * and forcing one output type would only push a cast into every tool file.
   */
  readonly handler: (input: z.output<S>, context: AgentContext) => Promise<ToolResult<unknown>>;
}): ToolSpec {
  // See the typing note above: the schema is the runtime guard for the handler's input.
  return spec as unknown as ToolSpec;
}

/** The `ToolDefinition` the model sees (name, description, JSON Schema). */
export function definitionOf(spec: ToolSpec): ToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    parameters: toJsonSchema(spec.schema),
  };
}

/**
 * Binds a spec to a run's context. The returned `AgentTool` is what `runToolLoop` executes.
 *
 * Note the deliberate absence of a try/catch here: a handler that throws is a bug in *our* code,
 * and the loop already converts it into a `role: "tool"` error the model can read (prompt.md §4
 * "a tool handler that throws").
 */
export function toAgentTool(spec: ToolSpec, context: AgentContext): AgentTool {
  return {
    definition: definitionOf(spec),
    schema: spec.schema,
    handler: (input: unknown) => spec.handler(input as never, context),
    resultStatus: (output: unknown) => (isToolFailure(output) ? 'error' : 'ok'),
  };
}

/** `true` when a handler output is a typed tool failure. */
export function isToolFailure(value: unknown): boolean {
  return typeof value === 'object' && value !== null && (value as { ok?: unknown }).ok === false;
}

/** All tools of one agent, bound to one run. */
export function bindTools(specs: readonly ToolSpec[], context: AgentContext): AgentTool[] {
  return specs.map((spec) => toAgentTool(spec, context));
}

/** The `tools[]` definitions of one agent, for prompt documentation and tests. */
export function definitionsOf(specs: readonly ToolSpec[]): ToolDefinition[] {
  return specs.map(definitionOf);
}

/** Names of an agent's tools, in declaration order. */
export function toolNames(specs: readonly ToolSpec[]): string[] {
  return specs.map((spec) => spec.name);
}
