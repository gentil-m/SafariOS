/**
 * The scripted model used by `demo-e2e.test.ts` (brief §D: "the LLM stubbed at the fetch boundary").
 *
 * It speaks the **Amazon Bedrock Converse** contract — the same bytes the Worker sends to
 * `bedrock-runtime` — so everything above it is real: the agents' client, the retry ladder, the
 * so everything above it is real: the agents' client, the retry ladder, the tool-call loop, zod
 * validation of every argument, the tool handlers, the orchestrator, both Durable Objects. No
 * network call is made and no key is used.
 *
 * A script is a **pure function of the transcript**: given the messages so far it decides what the
 * model would say next. That is the honest shape — a real model sees only the transcript — and it
 * removes any dependence on how many tool calls a previous turn made.
 *
 * Design rule, and the reason this proves something: **a script never writes a figure or a ref it
 * did not read.** Template refs, trip refs, step refs, dates and pax come from the request text or
 * from a tool result already in the transcript. Every number that ends up in a table therefore came
 * out of a tool executed in code (the brief's cardinal rule).
 */
import type { FetchLike } from '@safarios/agents';

/* ------------------------------------------------------------------------- */
/* Transcript and reply shapes                                               */
/* ------------------------------------------------------------------------- */

/** What one request looks like, as a script sees it. */
export interface ScriptContext {
  /** The agent's canonical name, read from its prompt header (`<!-- prompt: planner@3 -->`). */
  readonly agent: string;
  /** The last `user` message. */
  readonly userText: string;
  /** Every `tool` result received so far, parsed, oldest first. */
  readonly results: readonly unknown[];
  /** How many assistant turns with tool calls the transcript already holds. */
  readonly rounds: number;
  /** `false` on the Bedrock wrap-up turn (no `toolConfig` — prose only). */
  readonly toolsOffered: boolean;
}

/** What the model answers. */
export type Turn =
  | {
      readonly toolCalls: readonly {
        readonly name: string;
        readonly arguments: Record<string, unknown>;
      }[];
    }
  /** A final prose answer: it ends the agent's tool loop. */
  | { readonly text: string };

/** `null` means "this model has nothing to say" — the client must then take the fallback path. */
export type Script = (context: ScriptContext) => Turn | null;

/* ------------------------------------------------------------------------- */
/* Reading the transcript                                                    */
/* ------------------------------------------------------------------------- */

/**
 * The first value of `key` found anywhere in the tool results, depth-first.
 *
 * Deliberately simple: a script must not be cleverer than a model, and "the ref a previous tool
 * returned" is the one thing every script needs.
 */
export function findInResults(results: readonly unknown[], key: string): unknown {
  for (const result of results) {
    const found = dig(result, key, 0);
    if (found !== undefined) return found;
  }
  return undefined;
}

function dig(value: unknown, key: string, depth: number): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return undefined;
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = dig(entry, key, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (Object.hasOwn(record, key)) return record[key];
  for (const entry of Object.values(record)) {
    const found = dig(entry, key, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Every object in the results that has a `ref` starting with `prefix`, in encounter order. */
export function refsWithPrefix(results: readonly unknown[], prefix: string): string[] {
  const out: string[] = [];
  collectRefs(results, prefix, out, 0);
  return out;
}

function collectRefs(value: unknown, prefix: string, out: string[], depth: number): void {
  if (depth > 8 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const entry of value) collectRefs(entry, prefix, out, depth + 1);
    return;
  }
  const record = value as Record<string, unknown>;
  const ref = record['ref'];
  if (typeof ref === 'string' && ref.startsWith(prefix)) out.push(ref);
  for (const entry of Object.values(record)) collectRefs(entry, prefix, out, depth + 1);
}

/* ------------------------------------------------------------------------- */
/* Deterministic text parsing (the same shapes the real tools parse)          */
/* ------------------------------------------------------------------------- */

const WORD_NUMBERS: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

/** `"6 days"`, `"six days"`, `"ten days"` → 6 / 6 / 10; `null` when unstated. */
export function daysFromText(text: string): number | null {
  const digits = /\b(\d{1,2})\s*(?:days?|jours?|nights?|nuits?)\b/i.exec(text);
  if (digits?.[1] !== undefined) return Number(digits[1]);
  const word = /\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+days?\b/i.exec(text);
  return word?.[1] === undefined ? null : (WORD_NUMBERS[word[1].toLowerCase()] ?? null);
}

/** `"2 people"`, `"we are two"`, `"2 pax"` → 2; `null` when unstated. */
export function paxFromText(text: string): number | null {
  const digits = /\b(\d{1,2})\s*(?:people|persons?|pax|travellers?|adults?)\b/i.exec(text);
  if (digits?.[1] !== undefined) return Number(digits[1]);
  const word = /\b(?:we are|we're)\s+(one|two|three|four|five|six)\b/i.exec(text);
  return word?.[1] === undefined ? null : (WORD_NUMBERS[word[1].toLowerCase()] ?? null);
}

const MONTHS: Readonly<Record<string, number>> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

/** `"5 December"` → `YYYY-12-05`; an explicit ISO date wins. */
export function startDateFromText(text: string, referenceYear: number): string | null {
  const iso = /\b\d{4}-\d{2}-\d{2}\b/.exec(text);
  if (iso !== null) return iso[0];
  const named =
    /\b(\d{1,2})\s+(january|february|march|april|may|june|july|august|september|october|november|december)\b/i.exec(
      text,
    );
  if (named?.[1] === undefined || named[2] === undefined) return null;
  const month = MONTHS[named[2].toLowerCase()];
  if (month === undefined) return null;
  return `${String(referenceYear)}-${String(month).padStart(2, '0')}-${String(Number(named[1])).padStart(2, '0')}`;
}

/** `"$4,000"` → 400000 cents; `null` when the tourist stated no budget. */
export function budgetCentsFromText(text: string): number | null {
  const match = /\$\s?([\d,]{3,})|\b([\d,]{3,})\s*(?:usd|dollars)\b/i.exec(text);
  const raw = match?.[1] ?? match?.[2];
  if (raw === undefined) return null;
  const digits = Number(raw.replace(/,/g, ''));
  return Number.isFinite(digits) ? digits * 100 : null;
}

/* ------------------------------------------------------------------------- */
/* The fake fetch                                                            */
/* ------------------------------------------------------------------------- */

interface ConverseRequestBody {
  readonly messages: readonly {
    readonly role: string;
    readonly content: readonly {
      readonly text?: string;
      readonly toolUse?: { readonly name: string };
      readonly toolResult?: { readonly content?: readonly { readonly json?: unknown }[] };
    }[];
  }[];
  readonly toolConfig?: {
    readonly tools?: readonly { readonly toolSpec?: { readonly name: string } }[];
  };
}

export interface ScriptedModel extends FetchLike {
  /** Every request the client sent, parsed — the test asserts on these. */
  readonly calls: readonly {
    readonly agent: string;
    readonly model: string;
    readonly rounds: number;
    readonly toolNames: readonly string[];
  }[];
}

export interface ScriptedModelOptions {
  /** Chooses the script for one request. `null` means "this model has nothing to say". */
  readonly scriptFor: (context: ScriptContext) => Script | null;
  /** Tokens the fake reports per call, so the budget guard is exercised with real numbers. */
  readonly promptTokens?: number;
  readonly completionTokens?: number;
}

/**
 * Builds the fake model. Each request is answered from the transcript alone, so the fake holds no
 * per-agent state and two runs of the same agent cannot interfere.
 */
export function createScriptedModel(options: ScriptedModelOptions): ScriptedModel {
  const calls: ScriptedModel['calls'][number][] = [];

  const fetchImpl = (async (url: string, init: { readonly body: string }) => {
    const body = JSON.parse(init.body) as ConverseRequestBody;
    const modelMatch = /\/model\/([^/]+)\/converse/.exec(url);
    const model = modelMatch === null ? 'unknown' : decodeURIComponent(modelMatch[1] ?? 'unknown');
    const context = contextOf(body);
    calls.push({
      agent: context.agent,
      model,
      rounds: context.rounds,
      toolNames: (body.toolConfig?.tools ?? [])
        .map((tool) => tool.toolSpec?.name)
        .filter((name): name is string => name !== undefined),
    });

    const script = options.scriptFor(context);
    const turn = script === null ? null : script(context);
    if (turn === null) {
      return jsonResponse(503, {
        error: { message: `No scripted reply for agent "${context.agent}".`, code: 503 },
      });
    }

    const usage = {
      prompt_tokens: options.promptTokens ?? 1_200,
      completion_tokens: options.completionTokens ?? 120,
      total_tokens: (options.promptTokens ?? 1_200) + (options.completionTokens ?? 120),
    };

    if ('text' in turn) {
      return jsonResponse(200, {
        output: { message: { role: 'assistant', content: [{ text: turn.text }] } },
        stopReason: 'end_turn',
        usage: {
          inputTokens: usage.prompt_tokens,
          outputTokens: usage.completion_tokens,
          totalTokens: usage.total_tokens,
        },
      });
    }

    const content = turn.toolCalls.map((call, index) => ({
      toolUse: {
        toolUseId: `call_${String(calls.length)}_${String(index)}`,
        name: call.name,
        input: call.arguments,
      },
    }));
    return jsonResponse(200, {
      output: { message: { role: 'assistant', content } },
      stopReason: 'tool_use',
      usage: {
        inputTokens: usage.prompt_tokens,
        outputTokens: usage.completion_tokens,
        totalTokens: usage.total_tokens,
      },
    });
  }) as unknown as ScriptedModel;

  return Object.assign(fetchImpl, { calls });
}

/** The transcript, as a script sees it. */
function contextOf(body: ConverseRequestBody): ScriptContext {
  const results: unknown[] = [];
  let rounds = 0;
  let userText = '';
  for (const message of body.messages) {
    if (message.role === 'assistant') {
      const usedTool = message.content.some((block) => block.toolUse !== undefined);
      if (usedTool) rounds += 1;
    }
    for (const block of message.content) {
      if (block.text !== undefined && message.role === 'user') userText = block.text;
      if (block.toolResult !== undefined) {
        const json = block.toolResult.content?.[0]?.json;
        if (json !== undefined) results.push(json);
      }
    }
  }
  return {
    agent: agentOf(body),
    userText,
    results,
    rounds,
    toolsOffered: (body.toolConfig?.tools?.length ?? 0) > 0,
  };
}

/**
 * The agent a request belongs to, read from the **toolset** it was given.
 *
 * The prompt's version header is stripped before the prompt is sent (`promptBody`), so it cannot be
 * the source — and it should not be: what actually distinguishes an agent to the model is the tools
 * it may call. Each agent owns at least one tool no other agent has, so one lookup is enough and it
 * is a fact about the request rather than a guess.
 */
const TOOL_AGENTS: Readonly<Record<string, string>> = {
  extract_request: 'planner',
  list_itinerary_templates: 'planner',
  validate_itinerary: 'planner',
  compute_quote: 'finance',
  create_quote_draft: 'finance',
  create_invoice: 'finance',
  hold_room: 'booker',
  hold_permit: 'booker',
  assign_vehicle: 'booker',
  get_trip_schedule: 'trip_monitor',
  shift_transfer: 'trip_monitor',
  who_is_free: 'operator_assistant',
  draft_reminders: 'operator_assistant',
  get_today_schedule: 'travel_assistant',
  get_tourist_notes: 'travel_assistant',
};

function agentOf(body: ConverseRequestBody): string {
  for (const tool of body.toolConfig?.tools ?? []) {
    const name = tool.toolSpec?.name;
    if (name === undefined) continue;
    const agent = TOOL_AGENTS[name];
    if (agent !== undefined) return agent;
  }
  // Wrap-up turns omit toolConfig; infer the agent from tools already used in the transcript.
  for (const message of body.messages) {
    if (message.role !== 'assistant') continue;
    for (const block of message.content) {
      const name = block.toolUse?.name;
      if (name === undefined) continue;
      const agent = TOOL_AGENTS[name];
      if (agent !== undefined) return agent;
    }
  }
  return 'unknown';
}

function jsonResponse(
  status: number,
  body: unknown,
): {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
} {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify(body),
  };
}
