/**
 * `Logger` for the agent layer (prompt.md §18 "no secrets in logs").
 *
 * One JSON object per line, so `wrangler tail` and a log drain can both read it. Three hard rules,
 * enforced here rather than trusted to the call sites:
 *
 *  1. **never a secret**: a key named like a credential is redacted, whatever its value, and the
 *     redaction happens on the fields, not on the message;
 *  2. **never a whole LLM payload**: an agent's tool output is already summarised by the agents
 *     themselves (`{ runId, agent, tool, durationMs }`), and this logger additionally caps the size
 *     of any string field, so one huge tool result cannot flood the log;
 *  3. **a level filter**: `debug` is off unless `AGENT_LOG_LEVEL=debug`, because the demo's log
 *     pane is the operator's and should stay readable.
 */
import type { Logger, LogLevel } from '@safarios/agents';

/**
 * Field names that may carry a credential. Redacted by name, never by value shape.
 *
 * `tokenCount`, `tokenBudget` and `tokens` are **not** secrets and must survive: an operator
 * debugging a budget warning needs the numbers. Only a field that *is* a credential — an API key, an
 * authorization header, a bearer — is redacted, which is why `token` alone is not on this list but
 * `api_key` and `access_token` are.
 */
const SECRET_FIELD =
  /(api[-_]?key|secret|password|authorization|bearer|cookie|access[-_]?token|session[-_]?token|private[-_]?key)/i;

/** Longest string kept in a field; anything longer is truncated with a marker. */
const MAX_FIELD_CHARS = 300;

const LEVEL_ORDER: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface StructuredLoggerOptions {
  readonly level?: LogLevel;
  /** Injected for tests; defaults to `console`. */
  readonly sink?: {
    log: (level: LogLevel, line: string) => void;
  };
}

export class StructuredLogger implements Logger {
  private readonly threshold: number;
  private readonly sink: { log: (level: LogLevel, line: string) => void };

  constructor(options: StructuredLoggerOptions = {}) {
    this.threshold = LEVEL_ORDER[options.level ?? 'info'];
    this.sink = options.sink ?? {
      log: (level, line) => {
        if (level === 'error') console.error(line);
        else if (level === 'warn') console.warn(line);
        else console.log(line);
      },
    };
  }

  log(level: LogLevel, message: string, fields?: Readonly<Record<string, unknown>>): void {
    if (LEVEL_ORDER[level] < this.threshold) return;
    const line = JSON.stringify({
      level,
      msg: message,
      ...(fields === undefined ? {} : { fields: redact(fields) }),
    });
    this.sink.log(level, line);
  }
}

/** A logger that keeps its lines in memory — used by the tests and the smoke script. */
export interface RecordingLogger extends Logger {
  readonly lines: {
    level: LogLevel;
    message: string;
    fields?: Readonly<Record<string, unknown>>;
  }[];
}

export function createRecordingLogger(level: LogLevel = 'debug'): RecordingLogger {
  const lines: RecordingLogger['lines'] = [];
  const threshold = LEVEL_ORDER[level];
  return {
    lines,
    log(level, message, fields) {
      if (LEVEL_ORDER[level] < threshold) return;
      lines.push(fields === undefined ? { level, message } : { level, message, fields });
    },
  };
}

export const silentLogger: Logger = { log: () => undefined };

/** Recursively redacts secret-looking fields and caps long strings. */
function redact(fields: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SECRET_FIELD.test(key)) {
      out[key] = '[redacted]';
      continue;
    }
    out[key] = redactValue(value);
  }
  return out;
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length <= MAX_FIELD_CHARS ? value : `${value.slice(0, MAX_FIELD_CHARS)}…`;
  }
  if (Array.isArray(value)) return value.slice(0, 20).map(redactValue);
  if (value !== null && typeof value === 'object') {
    return redact(value as Record<string, unknown>);
  }
  return value;
}

/** Reads `AGENT_LOG_LEVEL`, defaulting to `info`. */
export function logLevelFromEnv(raw: string | undefined): LogLevel {
  const normalised = raw?.trim().toLowerCase();
  if (
    normalised === 'debug' ||
    normalised === 'info' ||
    normalised === 'warn' ||
    normalised === 'error'
  ) {
    return normalised;
  }
  return 'info';
}
