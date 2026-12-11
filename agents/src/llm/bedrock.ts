/**
 * Amazon Bedrock Converse API client with a tool-calling loop (xAI Grok and Mistral).
 *
 * Plain `fetch` + optional `aws4fetch` for SigV4 — no AWS SDK, so this runs inside workerd.
 * Endpoint: `POST https://bedrock-runtime.{region}.amazonaws.com/model/{modelId}/converse`
 *
 * Auth (either one):
 *  - Bedrock API key: `Authorization: Bearer` (`AWS_BEARER_TOKEN_BEDROCK`);
 *  - IAM keys: SigV4 via `aws4fetch` (`AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY`).
 *
 * The tool loop and resilience ladder match `OpenRouterClient` so every agent inherits the same
 * behaviour without code changes in the harness.
 */
import { AwsClient } from 'aws4fetch';
import { type BedrockConfig, type BedrockReasoningEffort, isGrokBedrockModelId } from '../config';
import type { LlmFailureReason } from '../errors';
import {
  type AgentTool,
  executeToolCall,
  type FetchLike,
  type LlmToolCall,
  type LlmTurn,
  type LlmTurnFailure,
  parseJson,
  parseRetryAfter,
  type ToolCallRecord,
  type ToolLoopOutcome,
  type ToolLoopRequest,
  type WireMessage,
  wireTools,
} from './openrouter';
import { parseToolResultForConverse, serialiseToolOutputForLlm } from './tool-transcript';

type ConverseContentBlock =
  | { readonly text: string }
  | { readonly reasoningContent: unknown }
  | {
      readonly toolUse: {
        readonly toolUseId: string;
        readonly name: string;
        readonly input: Record<string, unknown>;
      };
    }
  | {
      readonly toolResult: {
        readonly toolUseId: string;
        readonly content: readonly ({ readonly json: unknown } | { readonly text: string })[];
      };
    };

interface ConverseMessage {
  readonly role: 'user' | 'assistant';
  readonly content: ConverseContentBlock[];
}

interface ConverseRequestBody {
  readonly messages: ConverseMessage[];
  readonly system?: readonly { readonly text: string }[];
  readonly inferenceConfig?: {
    readonly maxTokens?: number;
    readonly temperature?: number;
    readonly topP?: number;
  };
  readonly toolConfig?: {
    readonly tools: readonly {
      readonly toolSpec: {
        readonly name: string;
        readonly description: string;
        readonly inputSchema: { readonly json: Readonly<Record<string, unknown>> };
      };
    }[];
    readonly toolChoice?:
      | { readonly any: Record<string, never> }
      | { readonly auto: Record<string, never> };
  };
  readonly additionalModelRequestFields?: Readonly<Record<string, unknown>>;
}

interface ConverseResponseBody {
  readonly output?: {
    readonly message?: {
      readonly role?: string;
      readonly content?: ConverseContentBlock[];
    };
  };
  readonly stopReason?: string;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly totalTokens?: number;
  };
  readonly message?: string;
  readonly __type?: string;
}

export interface BedrockClientOptions {
  readonly config: BedrockConfig;
  readonly fetchImpl?: FetchLike;
  readonly sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

type Attempt =
  | { readonly kind: 'turn'; readonly turn: LlmTurn }
  | {
      readonly kind: 'retryable';
      readonly reason: LlmFailureReason;
      readonly message: string;
      readonly status: number | null;
      readonly retryAfterMs: number;
      readonly diagnostic?: NonNullable<LlmTurnFailure['diagnostic']>;
    }
  | {
      readonly kind: 'model_fatal';
      readonly reason: LlmFailureReason;
      readonly message: string;
      readonly status: number | null;
      readonly diagnostic?: NonNullable<LlmTurnFailure['diagnostic']>;
    }
  | {
      readonly kind: 'fatal';
      readonly reason: LlmFailureReason;
      readonly message: string;
      readonly status: number | null;
      readonly diagnostic?: NonNullable<LlmTurnFailure['diagnostic']>;
    };

const SAFE_BEDROCK_ERROR_CODES = new Set([
  'AccessDeniedException',
  'ExpiredTokenException',
  'InvalidSignatureException',
  'ModelNotReadyException',
  'NotAuthorizedException',
  'ResourceNotFoundException',
  'ServiceQuotaExceededException',
  'ServiceUnavailableException',
  'ThrottlingException',
  'UnrecognizedClientException',
  'ValidationException',
]);

const SAFE_NETWORK_CAUSE_CODES = new Set([
  'CERT_HAS_EXPIRED',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

const SAFE_ERROR_NAMES = new Set([
  'AbortError',
  'ConnectTimeoutError',
  'DOMException',
  'Error',
  'FetchError',
  'HeadersTimeoutError',
  'NetworkError',
  'SocketError',
  'SystemError',
  'TimeoutError',
  'TypeError',
]);

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

function safeAwsErrorCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const code = value.trim().split('#').at(-1)?.split(':')[0];
  return code !== undefined && SAFE_BEDROCK_ERROR_CODES.has(code) ? code : undefined;
}

function safeAwsRequestId(headers: { get(name: string): string | null }): string | undefined {
  const value = headers.get('x-amzn-requestid') ?? headers.get('x-amzn-request-id');
  return value !== null && /^[A-Za-z0-9-]{8,128}$/.test(value) ? value : undefined;
}

function awsErrorCodeFromBody(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    return undefined;
  }
  const record = objectRecord(parsed);
  if (record === null) return undefined;
  return safeAwsErrorCode(record['__type'] ?? record['code'] ?? record['Code']);
}

function safeErrorName(value: unknown): string {
  return typeof value === 'string' && SAFE_ERROR_NAMES.has(value) ? value : 'Error';
}

function safeNetworkCauseCode(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_NETWORK_CAUSE_CODES.has(value) ? value : undefined;
}

function networkDiagnostic(
  error: unknown,
  stage: 'fetch' | 'response_body',
): NonNullable<LlmTurnFailure['diagnostic']> {
  let current = error;
  let errorName = 'Error';
  let causeName: string | undefined;
  let causeCode: string | undefined;
  const visited = new Set<object>();

  for (let depth = 0; depth < 3; depth += 1) {
    const record = objectRecord(current);
    if (record === null) break;
    if (visited.has(record)) break;
    visited.add(record);

    const name = safeErrorName(record['name']);
    if (depth === 0) errorName = name;
    else if (causeName === undefined) causeName = name;

    if (causeCode === undefined) {
      causeCode = safeNetworkCauseCode(record['code']);
    }
    current = record['cause'];
  }

  return {
    stage,
    errorName,
    ...(causeName === undefined ? {} : { causeName }),
    ...(causeCode === undefined ? {} : { causeCode }),
  };
}

export function converseEndpoint(region: string, modelId: string): string {
  const encoded = encodeURIComponent(modelId);
  return `https://bedrock-runtime.${region}.amazonaws.com/model/${encoded}/converse`;
}

function appendConverseMessage(messages: ConverseMessage[], next: ConverseMessage): void {
  const last = messages.at(-1);
  if (last !== undefined && last.role === next.role) {
    messages[messages.length - 1] = {
      role: last.role,
      content: [...last.content, ...next.content],
    };
    return;
  }
  messages.push(next);
}

function converseAlternatesRoles(messages: readonly ConverseMessage[]): boolean {
  for (let index = 1; index < messages.length; index += 1) {
    if (messages[index]?.role === messages[index - 1]?.role) return false;
  }
  return true;
}

export function wireToConverse(transcript: readonly WireMessage[]): {
  readonly system: readonly { readonly text: string }[];
  readonly messages: ConverseMessage[];
} {
  const system: { readonly text: string }[] = [];
  const messages: ConverseMessage[] = [];
  let pendingToolResults: ConverseContentBlock[] = [];

  const flushToolResults = (): void => {
    if (pendingToolResults.length === 0) return;
    appendConverseMessage(messages, { role: 'user', content: pendingToolResults });
    pendingToolResults = [];
  };

  for (const message of transcript) {
    if (message.role === 'system') {
      if (message.content !== null && message.content.trim() !== '') {
        system.push({ text: message.content });
      }
      continue;
    }

    if (message.role === 'user') {
      flushToolResults();
      if (message.content !== null && message.content.trim() !== '') {
        appendConverseMessage(messages, {
          role: 'user',
          content: [{ text: message.content }],
        });
      }
      continue;
    }

    if (message.role === 'assistant') {
      flushToolResults();
      const toolCalls = message.tool_calls ?? [];
      const prose =
        message.content !== null && message.content.trim() !== '' ? message.content.trim() : null;
      if (toolCalls.length > 0) {
        // Mistral on Converse rejects text + toolUse in one turn; consecutive assistant
        // messages are merged server-side into one mixed turn — send toolUse only.
        const toolBlocks: ConverseContentBlock[] = [];
        for (const call of toolCalls) {
          const parsed = parseJson(call.function.arguments);
          const input =
            parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)
              : {};
          toolBlocks.push({
            toolUse: {
              toolUseId: call.id,
              name: call.function.name,
              input,
            },
          });
        }
        appendConverseMessage(messages, { role: 'assistant', content: toolBlocks });
      } else if (prose !== null) {
        appendConverseMessage(messages, { role: 'assistant', content: [{ text: prose }] });
      }
      continue;
    }

    if (message.role === 'tool' && message.tool_call_id !== undefined) {
      const body = parseToolResultForConverse(message.content);
      pendingToolResults.push({
        toolResult: {
          toolUseId: message.tool_call_id,
          content: [body.kind === 'json' ? { json: body.value } : { text: body.value }],
        },
      });
    }
  }

  flushToolResults();

  if (!converseAlternatesRoles(messages)) {
    throw new Error('wireToConverse produced consecutive messages with the same role');
  }

  return { system, messages };
}

/** Tools whose successful execution ends the forced-tool phase (see ADR 007, 1 Dec 2026). */
export function terminalToolsForAgent(agent: string): readonly string[] {
  switch (agent) {
    case 'planner':
      return ['validate_itinerary', 'revise_itinerary'];
    case 'finance':
      return ['create_quote_draft'];
    case 'booker':
      return ['assign_guide', 'assign_driver', 'assign_vehicle'];
    case 'trip_monitor':
      return ['mark_incident_resolved', 'escalate_to_operator'];
    case 'operator_assistant':
      return ['who_is_free', 'list_unpaid', 'draft_reminders', 'generate_report'];
    case 'travel_assistant':
      return ['get_trip', 'get_today_schedule', 'get_contacts', 'get_tourist_notes'];
    default:
      return [];
  }
}

function toolRecordSucceeded(record: ToolCallRecord): boolean {
  if (record.status !== 'ok') return false;
  const envelope = record.output as { ok?: boolean } | null;
  return envelope?.ok !== false;
}

/** Whether a terminal tool's business outcome ends the forced-tool phase (not only HTTP ok). */
export function terminalToolSucceeded(record: ToolCallRecord): boolean {
  if (!toolRecordSucceeded(record)) return false;
  const envelope = record.output as { ok?: boolean; output?: Record<string, unknown> } | null;
  const payload = envelope?.output;
  switch (record.tool) {
    case 'validate_itinerary':
    case 'revise_itinerary':
      return payload?.['valid'] === true;
    case 'create_quote_draft':
      return typeof payload?.['quoteRef'] === 'string' && payload['quoteRef'] !== '';
    case 'mark_incident_resolved':
    case 'escalate_to_operator':
      return true;
    default:
      return true;
  }
}

function terminalBatchSucceeded(agent: string, batch: readonly ToolCallRecord[]): boolean {
  const terminals = new Set(terminalToolsForAgent(agent));
  if (terminals.size === 0) return false;
  return batch.some((record) => terminals.has(record.tool) && terminalToolSucceeded(record));
}

/** Bedrock rejects requests whose messages contain toolUse/toolResult without toolConfig. */
export function transcriptUsesConverseTools(messages: readonly ConverseMessage[]): boolean {
  for (const message of messages) {
    for (const block of message.content) {
      if ('toolUse' in block || 'toolResult' in block) return true;
    }
  }
  return false;
}

/**
 * Mistral Large 2402 often embeds OpenAI-style tool calls as JSON prose instead of a `toolUse` block.
 * When every declared name matches, we execute them like real Converse tool uses.
 */
export function parseEmbeddedToolCalls(
  text: string,
  toolNames: ReadonlySet<string>,
): LlmToolCall[] {
  const trimmed = text.trim();
  const candidates: string[] = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '[') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === ']' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        candidates.push(trimmed.slice(start, i + 1));
        start = -1;
      }
    }
  }

  for (let idx = candidates.length - 1; idx >= 0; idx -= 1) {
    const slice = candidates[idx];
    if (slice === undefined) continue;
    const parsed = parseJson(slice);
    if (!Array.isArray(parsed)) continue;

    const calls: LlmToolCall[] = [];
    for (const item of parsed) {
      if (typeof item !== 'object' || item === null) continue;
      const raw = item as { name?: unknown; arguments?: unknown };
      if (typeof raw.name !== 'string' || !toolNames.has(raw.name)) continue;
      const args = raw.arguments ?? {};
      calls.push({
        id: `embedded_${String(calls.length + 1)}`,
        type: 'function',
        function: {
          name: raw.name,
          arguments: typeof args === 'string' ? args : JSON.stringify(args),
        },
      });
    }
    if (calls.length > 0) return calls;
  }
  return [];
}

export function converseToolConfig(
  tools: readonly AgentTool[],
  wrapUp: boolean,
): ConverseRequestBody['toolConfig'] | undefined {
  if (tools.length === 0) return undefined;
  const wired = wireTools(tools.map((tool) => tool.definition));
  const toolSpecs = wired.map((tool) => ({
    toolSpec: {
      name: tool.function.name,
      description: tool.function.description,
      inputSchema: { json: tool.function.parameters },
    },
  }));
  if (wrapUp) {
    // Wrap-up is prose-only; `auto` does not force another tool (unlike `any`).
    return { tools: toolSpecs, toolChoice: { auto: {} } };
  }
  // Mistral and Grok on Converse need an explicit tool choice during the tool phase (measured 1 Dec 2026).
  return { tools: toolSpecs, toolChoice: { any: {} } };
}

/** Per-agent reasoning depth when the configured model is Grok. */
export function reasoningEffortForAgent(
  agent: string,
  base: BedrockReasoningEffort | null,
): BedrockReasoningEffort | null {
  if (base === null) return null;
  switch (agent) {
    case 'planner':
    case 'trip_monitor':
      return 'xhigh';
    case 'booker':
    case 'finance':
      return 'high';
    default:
      return base === 'xhigh' ? 'high' : base;
  }
}

function temperatureForAgent(agent: string, base: number): number {
  switch (agent) {
    case 'finance':
      return Math.min(base, 0.1);
    case 'planner':
    case 'trip_monitor':
      return Math.max(base, 0.25);
    default:
      return base;
  }
}

/**
 * Omits toolConfig only when there is no tool history. After tool rounds, Bedrock still needs
 * toolConfig even on the wrap-up turn (otherwise HTTP 400).
 */
export function converseRequestToolConfig(
  tools: readonly AgentTool[],
  messages: readonly ConverseMessage[],
  wrapUp: boolean,
): ConverseRequestBody['toolConfig'] | undefined {
  if (tools.length === 0) return undefined;
  if (wrapUp && !transcriptUsesConverseTools(messages)) return undefined;
  return converseToolConfig(tools, wrapUp);
}

function responseHasReasoningContent(body: ConverseResponseBody): boolean {
  const content = body.output?.message?.content ?? [];
  return content.some((block) => 'reasoningContent' in block);
}

export function parseConverseTurn(
  model: string,
  body: ConverseResponseBody,
  toolNames?: ReadonlySet<string>,
): LlmTurn | null {
  const content = body.output?.message?.content ?? [];
  if (content.length === 0) return null;

  let text = '';
  const toolCalls: LlmToolCall[] = [];
  for (const block of content) {
    if ('text' in block && block.text !== undefined) {
      text += block.text;
    }
    if ('toolUse' in block && block.toolUse !== undefined) {
      toolCalls.push({
        id: block.toolUse.toolUseId,
        type: 'function',
        function: {
          name: block.toolUse.name,
          arguments: JSON.stringify(block.toolUse.input ?? {}),
        },
      });
    }
  }

  const embedded =
    toolCalls.length === 0 && toolNames !== undefined
      ? parseEmbeddedToolCalls(text, toolNames)
      : [];

  return {
    ok: true,
    model,
    content: text,
    toolCalls: toolCalls.length > 0 ? toolCalls : embedded,
    usage: {
      promptTokens: body.usage?.inputTokens ?? 0,
      completionTokens: body.usage?.outputTokens ?? 0,
    },
    usedFallbackModel: false,
  };
}

export class BedrockClient {
  private readonly config: BedrockConfig;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly sigClient: AwsClient | null;

  constructor(options: BedrockClientOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.sleep = options.sleep ?? defaultSleep;
    this.sigClient =
      this.config.accessKeyId !== null && this.config.secretAccessKey !== null
        ? new AwsClient({
            accessKeyId: this.config.accessKeyId,
            secretAccessKey: this.config.secretAccessKey,
            ...(this.config.sessionToken === null
              ? {}
              : { sessionToken: this.config.sessionToken }),
            region: this.config.region,
            service: 'bedrock',
          })
        : null;
  }

  private models(): string[] {
    return this.config.fallbackModel === null
      ? [this.config.model]
      : [this.config.model, this.config.fallbackModel];
  }

  async runToolLoop(request: ToolLoopRequest): Promise<ToolLoopOutcome> {
    const tools = request.tools;
    const byName = new Map(tools.map((tool) => [tool.definition.name, tool]));
    const transcript: WireMessage[] = [
      { role: 'system', content: request.systemPrompt },
      ...request.messages,
    ];
    const records: ToolCallRecord[] = [];
    let iterations = 0;
    let llmCalls = 0;
    let usedFallbackModel = false;
    let hitIterationCap = false;
    let toolPhaseComplete = false;

    for (;;) {
      if (request.signal?.aborted) {
        const abortedFailure: LlmTurnFailure = {
          ok: false,
          reason: 'network_error',
          message: 'Bedrock request was aborted by caller.',
          status: null,
          usedFallbackModel,
        };
        return {
          status: 'failed',
          text: '',
          messages: transcript,
          iterations,
          llmCalls,
          toolCalls: records,
          usedFallbackModel,
          hitIterationCap,
          failure: abortedFailure,
        };
      }

      const wantsWrapUp = toolPhaseComplete || iterations >= this.config.maxIterations;
      const callBudget = Math.max(0, this.config.maxLlmCallsPerRun - llmCalls);
      const turn = await this.complete(transcript, tools, wantsWrapUp, request, callBudget);
      llmCalls += turn.llmCalls;
      if (turn.ok === false) {
        if (turn.llmCalls > 0) await request.onLlmTurn?.(turn);
        return {
          status: 'failed',
          text: '',
          messages: transcript,
          iterations,
          llmCalls,
          toolCalls: records,
          usedFallbackModel: turn.usedFallbackModel,
          hitIterationCap,
          failure: turn,
        };
      }
      usedFallbackModel = usedFallbackModel || turn.turn.usedFallbackModel;
      await request.onLlmTurn?.(turn.turn);

      const assistant = turn.turn;
      const requested = assistant.toolCalls;

      if (requested.length === 0) {
        if (assistant.content.trim() === '') {
          const failure: LlmTurnFailure = {
            ok: false,
            reason: 'empty_response',
            message: 'The model returned neither text nor a tool call.',
            status: null,
            usedFallbackModel,
          };
          await request.onLlmTurn?.(failure);
          return {
            status: 'failed',
            text: '',
            messages: transcript,
            iterations,
            llmCalls,
            toolCalls: records,
            usedFallbackModel,
            hitIterationCap,
            failure,
          };
        }
        const phaseDone = request.isToolPhaseComplete
          ? await request.isToolPhaseComplete(records)
          : toolPhaseComplete;
        if (!wantsWrapUp && !phaseDone) {
          const nudge = request.idleNudge?.(records) ?? null;
          if (nudge !== null && iterations < this.config.maxIterations) {
            transcript.push({ role: 'assistant', content: assistant.content });
            transcript.push({ role: 'user', content: nudge });
            iterations += 1;
            continue;
          }
        }
        transcript.push({ role: 'assistant', content: assistant.content });
        return {
          status: 'ok',
          text: assistant.content,
          messages: transcript,
          iterations,
          llmCalls,
          toolCalls: records,
          usedFallbackModel,
          hitIterationCap,
          failure: null,
        };
      }

      if (wantsWrapUp) {
        hitIterationCap = true;
        const text = assistant.content.trim();
        return {
          status: text === '' ? 'failed' : 'ok',
          text,
          messages: transcript,
          iterations,
          llmCalls,
          toolCalls: records,
          usedFallbackModel,
          hitIterationCap,
          failure:
            text === ''
              ? {
                  ok: false,
                  reason: 'iteration_cap',
                  message: `The model kept calling tools after ${String(this.config.maxIterations)} iterations.`,
                  status: null,
                  usedFallbackModel,
                }
              : null,
        };
      }

      transcript.push({
        role: 'assistant',
        content: assistant.content === '' ? null : assistant.content,
        tool_calls: requested,
      });

      const batch: ToolCallRecord[] = [];
      for (const call of requested) {
        const record = await executeToolCall(call, byName, request);
        records.push(record);
        batch.push(record);
        await request.onToolCall?.(record);
        transcript.push({
          role: 'tool',
          content: serialiseToolOutputForLlm(record),
          tool_call_id: call.id,
        });
      }
      if (request.isToolPhaseComplete) {
        toolPhaseComplete = await request.isToolPhaseComplete(records);
      } else if (terminalBatchSucceeded(request.agent, batch)) {
        toolPhaseComplete = true;
      }
      iterations += 1;
      if (toolPhaseComplete && request.skipWrapUp === true) {
        return {
          status: 'ok',
          text: assistant.content.trim(),
          messages: transcript,
          iterations,
          llmCalls,
          toolCalls: records,
          usedFallbackModel,
          hitIterationCap,
          failure: null,
        };
      }
      if (iterations >= this.config.maxIterations) hitIterationCap = true;
    }
  }

  private async complete(
    transcript: readonly WireMessage[],
    tools: readonly AgentTool[],
    wrapUp: boolean,
    request: ToolLoopRequest,
    callBudget: number,
  ): Promise<
    | { readonly ok: true; readonly turn: LlmTurn; readonly llmCalls: number }
    | (LlmTurnFailure & { readonly llmCalls: number })
  > {
    let llmCalls = 0;
    if (callBudget <= 0) {
      return {
        ok: false,
        reason: 'iteration_cap',
        message: `Exceeded maxLlmCallsPerRun (${String(this.config.maxLlmCallsPerRun)}).`,
        status: null,
        usedFallbackModel: false,
        llmCalls: 0,
      };
    }

    let lastFailure: LlmTurnFailure = {
      ok: false,
      reason: 'no_config',
      message: 'No model was called.',
      status: null,
      usedFallbackModel: false,
    };

    const maxAttempts = Math.max(1, this.config.maxAttempts ?? 2);
    for (const [index, model] of this.models().entries()) {
      const usedFallbackModel = index > 0;
      let fatal = false;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (request.signal?.aborted) {
          fatal = true;
          lastFailure = {
            ok: false,
            reason: 'network_error',
            message: 'Bedrock request was aborted by caller.',
            status: null,
            usedFallbackModel,
          };
          break;
        }
        if (llmCalls >= callBudget) {
          fatal = true;
          lastFailure = {
            ok: false,
            reason: 'iteration_cap',
            message: `Exceeded maxLlmCallsPerRun (${String(this.config.maxLlmCallsPerRun)}).`,
            status: null,
            usedFallbackModel,
          };
          break;
        }

        llmCalls += 1;
        const result = await this.attempt(transcript, tools, wrapUp, model, request);
        if (result.kind === 'turn') {
          return {
            ok: true,
            llmCalls,
            turn: { ...result.turn, usedFallbackModel },
          };
        }
        lastFailure = {
          ok: false,
          reason: result.reason,
          message: result.message,
          status: result.status,
          usedFallbackModel,
          ...(result.diagnostic === undefined ? {} : { diagnostic: result.diagnostic }),
        };
        if (result.kind === 'fatal') {
          fatal = true;
          break;
        }
        if (result.kind === 'model_fatal') {
          break;
        }
        if (attempt + 1 < maxAttempts && !request.signal?.aborted && llmCalls < callBudget) {
          const backoffMs =
            result.retryAfterMs > 0
              ? result.retryAfterMs
              : Math.min(this.config.retryAfterMaxMs, 250 * 2 ** attempt);
          if (backoffMs > 0) await this.sleep(backoffMs);
        }
      }
      if (fatal) break;
      if (
        index === 0 &&
        this.config.fallbackOnEmptyResponseOnly === true &&
        lastFailure.reason !== 'empty_response'
      ) {
        break;
      }
      if (
        index === 0 &&
        this.config.skipFallbackOnTimeout === true &&
        lastFailure.reason === 'timeout'
      ) {
        break;
      }
    }
    return { ...lastFailure, llmCalls };
  }

  private async attempt(
    transcript: readonly WireMessage[],
    tools: readonly AgentTool[],
    wrapUp: boolean,
    model: string,
    request: ToolLoopRequest,
  ): Promise<Attempt> {
    const now = request.now;
    let system: readonly { readonly text: string }[];
    let messages: ConverseMessage[];
    try {
      const converted = wireToConverse(transcript);
      system = converted.system;
      messages = converted.messages;
    } catch (error) {
      return {
        kind: 'fatal',
        reason: 'malformed_response',
        message:
          error instanceof Error
            ? error.message
            : 'Invalid conversation transcript for Bedrock Converse.',
        status: null,
      };
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.config.timeoutMs);
    const combinedSignal =
      request.signal === undefined
        ? controller.signal
        : AbortSignal.any([request.signal, controller.signal]);

    const grok = isGrokBedrockModelId(model);
    const reasoning =
      grok && !wrapUp
        ? reasoningEffortForAgent(request.agent, this.config.reasoningEffort)
        : grok
          ? ('low' as const)
          : null;
    const body: ConverseRequestBody = {
      messages,
      ...(system.length > 0 ? { system } : {}),
      inferenceConfig: {
        maxTokens: this.config.maxOutputTokens,
        // Grok 4.x on Bedrock rejects sampling controls: sending `temperature`/`topP` is an
        // instant HTTP 400 ("This model doesn't support the temperature field").
        ...(grok
          ? {}
          : { temperature: temperatureForAgent(request.agent, this.config.temperature) }),
      },
      ...(reasoning !== null
        ? { additionalModelRequestFields: { reasoning_effort: reasoning } }
        : {}),
      ...(() => {
        const toolConfig = converseRequestToolConfig(tools, messages, wrapUp);
        return toolConfig === undefined ? {} : { toolConfig };
      })(),
    };

    const url = converseEndpoint(this.config.region, model);
    let status = 0;
    let text = '';
    let retryAfterMs = 0;
    let stage: 'fetch' | 'response_body' = 'fetch';
    let awsRequestId: string | undefined;
    let awsErrorCode: string | undefined;
    let responseOk: boolean | undefined;

    try {
      const response = await this.postJson(url, JSON.stringify(body), combinedSignal);
      status = response.status;
      responseOk = response.ok;
      stage = 'response_body';
      awsRequestId = safeAwsRequestId(response.headers);
      awsErrorCode = safeAwsErrorCode(response.headers.get('x-amzn-errortype'));
      retryAfterMs = parseRetryAfter(
        response.headers.get('retry-after'),
        now(),
        this.config.retryAfterMaxMs,
      );
      text = await response.text();
      if (!response.ok) {
        awsErrorCode ??= awsErrorCodeFromBody(text);
        const diagnostic = {
          stage,
          ...(awsRequestId === undefined ? {} : { awsRequestId }),
          ...(awsErrorCode === undefined ? {} : { awsErrorCode }),
        };
        const modelUnavailable =
          status === 404 ||
          awsErrorCode === 'ResourceNotFoundException' ||
          awsErrorCode === 'ModelNotReadyException';
        const retryable = status === 429 || status === 408 || status >= 500 || status === 424;
        return {
          kind:
            status === 401 || status === 403
              ? 'fatal'
              : modelUnavailable
                ? 'model_fatal'
                : retryable
                  ? 'retryable'
                  : 'fatal',
          reason: 'http_error',
          message: `Bedrock responded ${String(status)}: ${truncate(text, 300)}`,
          status,
          diagnostic,
          retryAfterMs,
        };
      }
    } catch (error) {
      const baseDiagnostic = networkDiagnostic(error, stage);
      const diagnostic = {
        ...baseDiagnostic,
        ...(awsRequestId === undefined ? {} : { awsRequestId }),
        ...(awsErrorCode === undefined ? {} : { awsErrorCode }),
      };
      if (request.signal?.aborted) {
        return {
          kind: 'fatal',
          reason: 'network_error',
          message: 'Bedrock request was aborted by caller.',
          status: status === 0 ? null : status,
          diagnostic,
        };
      }
      if (timedOut) {
        return {
          kind: 'retryable',
          reason: 'timeout',
          message: `The model did not answer within ${String(this.config.timeoutMs)} ms.`,
          status: status === 0 ? null : status,
          diagnostic,
          retryAfterMs: 0,
        };
      }
      const responseBodyUnavailable = responseOk === false;
      return {
        kind: 'retryable',
        reason: responseBodyUnavailable ? 'http_error' : 'network_error',
        message: responseBodyUnavailable
          ? `Bedrock returned HTTP ${String(status)} but its error body could not be read.`
          : 'Network error calling Bedrock.',
        status: status === 0 ? null : status,
        diagnostic,
        retryAfterMs: 0,
      };
    } finally {
      clearTimeout(timer);
    }

    const parsedJson = parseJson(text);
    if (parsedJson === null) {
      return {
        kind: 'retryable',
        reason: 'malformed_response',
        message: `Bedrock returned a body that is not JSON: ${truncate(text, 200)}`,
        status,
        retryAfterMs: 0,
      };
    }

    const parsed = parsedJson as ConverseResponseBody;
    const stopReason = typeof parsed.stopReason === 'string' ? parsed.stopReason : undefined;
    if (stopReason === 'guardrail_intervened' || stopReason === 'content_filtered') {
      return {
        kind: 'fatal',
        reason: 'http_error',
        message: `Bedrock stopped generation (${stopReason}).`,
        status,
        diagnostic: { stage: 'response_body', stopReason },
      };
    }

    const toolNames = new Set(tools.map((tool) => tool.definition.name));
    const turn = parseConverseTurn(model, parsed, toolNames);
    const hasReasoning = responseHasReasoningContent(parsed);
    if (turn === null) {
      return {
        kind: 'retryable',
        reason: 'malformed_response',
        message: 'The Converse response had no assistant content.',
        status,
        ...(stopReason === undefined ? {} : { diagnostic: { stage: 'response_body', stopReason } }),
        retryAfterMs: 0,
      };
    }
    if (turn.content.trim() === '' && turn.toolCalls.length === 0) {
      const reasonMsg =
        stopReason === 'max_tokens' && hasReasoning
          ? `Bedrock reached maxTokens (${String(this.config.maxOutputTokens)}) while reasoning before producing output.`
          : stopReason === 'max_tokens'
            ? `Bedrock reached maxTokens (${String(this.config.maxOutputTokens)}) with no text or tool call.`
            : 'Bedrock returned an assistant turn with no text or tool call.';
      return {
        kind: 'retryable',
        reason: stopReason === 'malformed_tool_use' ? 'malformed_response' : 'empty_response',
        message: reasonMsg,
        status,
        diagnostic: {
          stage: 'response_body',
          ...(stopReason === undefined ? {} : { stopReason }),
          ...(hasReasoning ? { hasReasoning } : {}),
        },
        retryAfterMs: 0,
      };
    }

    return { kind: 'turn', turn };
  }

  private async postJson(
    url: string,
    body: string,
    signal: AbortSignal,
  ): Promise<{
    readonly ok: boolean;
    readonly status: number;
    readonly headers: { get(name: string): string | null };
    text(): Promise<string>;
  }> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.config.bearerToken !== null) {
      headers['Authorization'] = `Bearer ${this.config.bearerToken}`;
      return this.fetchImpl(url, { method: 'POST', headers, body, signal });
    }

    if (this.sigClient === null) {
      throw new Error('BedrockClient has no bearer token and no IAM credentials.');
    }

    const request = new Request(url, { method: 'POST', headers, body });
    const signed = await this.sigClient.sign(request);
    const hdrs: Record<string, string> = {};
    signed.headers.forEach((value, key) => {
      hdrs[key] = value;
    });
    return this.fetchImpl(signed.url, { method: signed.method, headers: hdrs, body, signal });
  }
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}
