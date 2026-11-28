/**
 * One JSON object per line on stdout. Secrets are removed twice: by field name at any
 * depth, and by pattern inside free text (crypt hashes, PEM private keys), because
 * stderr of a command or an error message may carry them.
 */
import type { LogLevel } from './config.js';

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  /** The worker's own trail: written at level info whatever LOG_LEVEL says. */
  audit(msg: string, fields?: Record<string, unknown>): void;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY = /password|passwd|hash|token|authorization|secret|cookie|stdin|privatekey/i;
const REDACTED = '[redacted]';

/** `{SCHEME}$id$salt$hash`, `$6$…`, `$2y$…`, `$argon2…` and PEM private key blocks. */
const SECRET_TEXT: readonly RegExp[] = [
  /(\{[A-Z0-9.-]+\})?\$(1|2[abxy]?|5|6|7|y|argon2(id|i|d)?)\$[^\s"'|]*/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

export function scrubText(text: string): string {
  let out = text;
  for (const re of SECRET_TEXT) out = out.replace(re, REDACTED);
  return out;
}

function clean(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') {
    return typeof value === 'function' || typeof value === 'symbol' ? String(value) : value;
  }
  if (seen.has(value)) return '[circular]';
  if (depth > 8) return '[deep]';
  seen.add(value);
  if (value instanceof Error) {
    const out: Record<string, unknown> = { name: value.name, message: scrubText(value.message) };
    const code = (value as { code?: unknown }).code;
    if (code !== undefined) out.code = clean(code, seen, depth + 1);
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => clean(v, seen, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? REDACTED : clean(v, seen, depth + 1);
  }
  return out;
}

export function createLogger(level: LogLevel, write: (line: string) => void = (line) => process.stdout.write(line + '\n')): Logger {
  const min = ORDER[level];
  const emit = (lvl: LogLevel, msg: string, fields?: Record<string, unknown>, always = false): void => {
    if (!always && ORDER[lvl] < min) return;
    const extra = fields ? (clean(fields, new WeakSet(), 0) as Record<string, unknown>) : {};
    const ts = new Date().toISOString();
    const text = scrubText(msg);
    const record: Record<string, unknown> = { ts, level: lvl, msg: text, ...extra };
    // Assigned again after the spread so a field can never spoof the base keys.
    record.ts = ts;
    record.level = lvl;
    record.msg = text;
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      line = JSON.stringify({ ts, level: lvl, msg: text, logError: 'unserializable fields' });
    }
    write(line);
  };
  return {
    debug: (m, f) => emit('debug', m, f),
    info: (m, f) => emit('info', m, f),
    warn: (m, f) => emit('warn', m, f),
    error: (m, f) => emit('error', m, f),
    audit: (m, f) => emit('info', m, f, true),
  };
}
