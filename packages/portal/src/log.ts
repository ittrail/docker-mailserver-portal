import type { LogLevel } from './config.js';

export type LogLine = Record<string, unknown> & { ts: string; level: LogLevel; msg: string };
export type LogFields = Record<string, unknown>;

export interface Logger {
  debug(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  error(msg: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line (e.g. `reqId`). */
  child(fields: LogFields): Logger;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Field names whose value never reaches a log, whatever a caller passes. A second
 * line of defence: callers do not pass secrets in the first place.
 */
const SECRET_KEY = /pass(word)?|secret|token|authorization|cookie|^link$|^url$|hash|^code$|^state$|^nonce$|session_?id|csrf|^key$|app_?key/i;

function scrub(value: unknown, depth: number): unknown {
  if (value instanceof Error) {
    const out: Record<string, unknown> = { name: value.name, message: value.message };
    const code = (value as { code?: unknown }).code;
    if (typeof code === 'string' || typeof code === 'number') out.code = code;
    if (value.stack) out.stack = value.stack;
    return out;
  }
  if (depth > 4 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_KEY.test(k) ? '[redacted]' : scrub(v, depth + 1);
  }
  return out;
}

export function createLogger(opts: {
  level: LogLevel;
  write?: (line: string) => void;
  base?: LogFields;
}): Logger {
  const min = ORDER[opts.level];
  const write = opts.write ?? ((line: string) => process.stdout.write(line + '\n'));
  const base = opts.base ?? {};

  const emit = (level: LogLevel, msg: string, fields?: LogFields): void => {
    if (ORDER[level] < min) return;
    const scrubbed = scrub({ ...base, ...(fields ?? {}) }, 0) as LogFields;
    const line = { ts: new Date().toISOString(), level, msg, ...scrubbed };
    let text: string;
    try {
      text = JSON.stringify(line);
    } catch {
      text = JSON.stringify({ ts: line.ts, level, msg, note: 'unserialisable fields dropped' });
    }
    write(text);
  };

  return {
    debug: (msg, fields) => emit('debug', msg, fields),
    info: (msg, fields) => emit('info', msg, fields),
    warn: (msg, fields) => emit('warn', msg, fields),
    error: (msg, fields) => emit('error', msg, fields),
    child: (fields) => createLogger({ level: opts.level, write, base: { ...base, ...fields } }),
  };
}
