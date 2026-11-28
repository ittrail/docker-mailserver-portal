/**
 * The quota file as the worker sees it: dovecot-quotas.cf plus the worker's record of the
 * lines it wrote only to protect a mailbox (image finding F16, see quota-file.ts).
 *
 * The record (PATHS.quotaProtective) maps an address to the value of its protective line.
 * An entry counts only while the address's first line in the quota file is still exactly
 * `address:value`; a line somebody changed by hand is that mailbox's own quota from then on.
 */
import type { QuotaSource } from '@mailadmin/contract';
import { readFile } from './files.js';
import { PATHS } from './paths.js';
import {
  bytesToQuotaValue, isQuotaLine, parseQuotaFile, planQuotaFile, quotaValueToBytes, serializeQuotaFile,
  type QuotaFile, type QuotaLine,
} from './quota-file.js';
import type { MailserverShell } from './shell.js';

/** A limit in bytes; null = no limit. */
export type Limit = number | null;

export interface QuotaFileState {
  /** The quota file as read; null when it does not exist. */
  text: string | null;
  file: QuotaFile;
  recordText: string | null;
  /** address → value of the protective line the worker wrote. */
  record: Map<string, string>;
  /** Addresses whose first line is still the protective line the worker wrote. */
  protective: Set<string>;
  /** The first line of every address that is not protective: the quotas of their own. */
  own: Map<string, QuotaLine>;
}

export function parseRecord(text: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!text) return map;
  try {
    const raw = JSON.parse(text) as { lines?: unknown };
    if (typeof raw.lines !== 'object' || raw.lines === null || Array.isArray(raw.lines)) return map;
    for (const [address, value] of Object.entries(raw.lines as Record<string, unknown>)) {
      if (typeof value === 'string') map.set(address, value);
    }
  } catch {
    /* an unreadable record protects nothing; its lines then count as quotas of their own */
  }
  return map;
}

export function serializeRecord(record: ReadonlyMap<string, string>): string {
  const lines = Object.fromEntries([...record].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return JSON.stringify({ version: 1, lines }, null, 2) + '\n';
}

function stripCr(raw: string): string {
  return raw.endsWith('\r') ? raw.slice(0, -1) : raw;
}

export function quotaFileState(text: string | null, recordText: string | null): QuotaFileState {
  const file = parseQuotaFile(text ?? '');
  const record = parseRecord(recordText);
  const first = new Map<string, QuotaLine>();
  for (const l of file.lines) if (isQuotaLine(l) && !first.has(l.address)) first.set(l.address, l);
  const protective = new Set<string>();
  const own = new Map<string, QuotaLine>();
  for (const [address, line] of first) {
    const value = record.get(address);
    if (value !== undefined && stripCr(line.raw) === `${address}:${value}`) protective.add(address);
    else own.set(address, line);
  }
  return { text, file, recordText, record, protective, own };
}

export async function loadQuotaFile(shell: MailserverShell): Promise<QuotaFileState> {
  const [text, recordText] = await Promise.all([readFile(shell, PATHS.quotas), readFile(shell, PATHS.quotaProtective)]);
  return quotaFileState(text, recordText);
}

/**
 * The mailbox's quota of its own: bytes, null for a line that says `0` (no limit), undefined
 * when it has none or its value is not one the worker can read.
 */
export function ownLimit(qs: QuotaFileState, address: string): Limit | undefined {
  const line = qs.own.get(address);
  return line === undefined ? undefined : quotaValueToBytes(line.value);
}

/**
 * The limit meant for the mailbox: its own line's value, else the server's default.
 * undefined: an own line whose value the worker cannot read.
 */
export function intendedLimit(qs: QuotaFileState, address: string, defaultBytes: Limit): Limit | undefined {
  return qs.own.has(address) ? ownLimit(qs, address) : defaultBytes;
}

export function quotaSourceOf(qs: QuotaFileState, address: string, enabled: boolean | null): QuotaSource {
  if (enabled === false) return 'off';
  return qs.own.has(address) ? 'own' : 'default';
}

export interface QuotaChange {
  /** The quota file after the change. */
  text: string;
  /** The record after the change. */
  record: Map<string, string>;
  /** Whether the quota file changes at all (a missing file and an empty one are the same). */
  fileChanged: boolean;
  recordChanged: boolean;
  /** For every active mailbox whose limit the worker can tell: the limit it must have after the change. */
  expected: Map<string, Limit>;
}

/**
 * The quota file after `set` (address → bytes, or null to remove the mailbox's own quota),
 * with every mailbox in `active` protected from F16 (planQuotaFile). `active` is the set of
 * active mailboxes after the change.
 */
export function planChange(qs: QuotaFileState, active: readonly string[], defaultBytes: Limit, set: ReadonlyMap<string, Limit> = new Map()): QuotaChange {
  const own = new Map<string, number>();
  for (const address of qs.own.keys()) {
    const bytes = ownLimit(qs, address);
    if (typeof bytes === 'number') own.set(address, bytes);
  }
  for (const [address, bytes] of set) {
    if (bytes === null) own.delete(address);
    else own.set(address, bytes);
  }
  const plan = planQuotaFile({ current: qs.file, active, own, defaultBytes, protective: qs.protective, changed: new Set(set.keys()) });
  const text = serializeQuotaFile(plan.file);
  const value = bytesToQuotaValue(defaultBytes);
  const record = new Map([...plan.protective].map((a) => [a, value] as const));
  const after = quotaFileState(text, serializeRecord(record));
  const expected = new Map<string, Limit>();
  for (const address of active) {
    const limit = intendedLimit(after, address, defaultBytes);
    if (limit !== undefined) expected.set(address, limit);
  }
  return {
    text,
    record,
    fileChanged: text !== (qs.text ?? ''),
    recordChanged: serializeRecord(record) !== serializeRecord(qs.record),
    expected,
  };
}
