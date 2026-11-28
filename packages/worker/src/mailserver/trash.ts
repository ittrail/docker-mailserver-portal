/**
 * The trash: deleted mailboxes' mail directories under PATHS.trashDir/<id>/maildir, and
 * an index (PATHS.trashIndex, JSON) of what is there and when it goes.
 */
import { randomBytes } from 'node:crypto';
import { domainOf, isSafeAddress, isValidTrashId, normalize, type TrashItem } from '@mailadmin/contract';
import { TaskError } from '../http/errors.js';
import type { Logger } from '../log.js';
import { readFile, writeFileAtomic } from './files.js';
import { PATHS } from './paths.js';
import type { MailserverShell } from './shell.js';

const ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789';
const DAY_MS = 24 * 60 * 60 * 1000;

/** `YYYYMMDD-` + 8 random [a-z0-9]. */
export function newTrashId(now: Date): string {
  const date = now.toISOString().slice(0, 10).replace(/-/g, '');
  // 252 = 7 × 36: bytes ≥ 252 are rejected so every character is uniform.
  let suffix = '';
  while (suffix.length < 8) {
    for (const b of randomBytes(16)) {
      if (b < 252 && suffix.length < 8) suffix += ALNUM[b % 36];
    }
  }
  return `${date}-${suffix}`;
}

export interface TrashEntry {
  id: string;
  address: string;
  deletedAt: string;
  purgeAt: string;
  sizeBytes: number | null;
  /**
   * The quota of its own the mailbox had when it was deleted (bytes), null for none.
   * Since 0.3.0; an entry written by 0.2.0 has none, which reads as null.
   */
  quotaBytes?: number | null;
  /**
   * Internal, not in TrashItem: the mailbox's own line was `0` ("no limit", even against a
   * server default). quotaBytes is null then, so restore needs this to write `address:0`
   * again. Since 0.3.0.
   */
  ownNoLimit?: true;
}

export interface TrashIndex {
  version: 1;
  items: TrashEntry[];
}

export function purgeAtFor(deletedAt: Date, retentionDays: number): Date {
  return new Date(deletedAt.getTime() + retentionDays * DAY_MS);
}

/**
 * Lenient on read: entries that do not look right are kept as they are (so a rewrite
 * does not lose them) but are never acted on; `valid` tells which is which.
 */
export function parseTrashIndex(text: string | null): { index: TrashIndex; raw: unknown[] } {
  if (text === null || text.trim() === '') return { index: { version: 1, items: [] }, raw: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TaskError('COMMAND_FAILED', 'The trash index is not valid JSON', { applied: 'no' });
  }
  const raw = Array.isArray((parsed as { items?: unknown })?.items) ? ((parsed as { items: unknown[] }).items) : [];
  const items = raw.filter(isEntry);
  return { index: { version: 1, items }, raw };
}

export function isEntry(value: unknown): value is TrashEntry {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.id === 'string' && isValidTrashId(v.id)
    && typeof v.address === 'string' && isSafeAddress(v.address) && normalize(v.address) === v.address
    && typeof v.deletedAt === 'string' && !Number.isNaN(Date.parse(v.deletedAt))
    && typeof v.purgeAt === 'string' && !Number.isNaN(Date.parse(v.purgeAt))
    && (v.sizeBytes === null || (typeof v.sizeBytes === 'number' && Number.isSafeInteger(v.sizeBytes) && v.sizeBytes >= 0))
    && (v.quotaBytes === undefined || v.quotaBytes === null || (typeof v.quotaBytes === 'number' && Number.isSafeInteger(v.quotaBytes) && v.quotaBytes > 0))
    && (v.ownNoLimit === undefined || v.ownNoLimit === true);
}

export function serializeTrashIndex(raw: unknown[]): string {
  return JSON.stringify({ version: 1, items: raw }, null, 2) + '\n';
}

export function toItem(e: TrashEntry): TrashItem {
  return {
    id: e.id, address: e.address, domain: domainOf(e.address), deletedAt: e.deletedAt, purgeAt: e.purgeAt, sizeBytes: e.sizeBytes,
    quotaBytes: e.quotaBytes ?? null,
  };
}

export async function readTrashIndex(shell: MailserverShell): Promise<{ text: string | null; index: TrashIndex; raw: unknown[] }> {
  const text = await readFile(shell, PATHS.trashIndex);
  return { text, ...parseTrashIndex(text) };
}

/** A path component of a mail directory: no `.`/`..`, no `/`, no control characters. */
function component(part: string): string {
  if (part === '' || part === '.' || part === '..' || part.includes('/') || /[\u0000-\u001f\u007f]/.test(part)) {
    throw new TaskError('INTERNAL', 'Refusing to build a mail directory path from this address');
  }
  return part;
}

/** `/var/mail/<domain>/<local>`, from an address taken from the accounts or deactivated file. */
export function maildirOf(address: string): string {
  const parts = address.split('@');
  if (parts.length !== 2) throw new TaskError('INTERNAL', 'Refusing to build a mail directory path from this address');
  return `${PATHS.mailDir}/${component(parts[1]!)}/${component(parts[0]!)}`;
}

export function trashDirOf(id: string): string {
  if (!isValidTrashId(id)) throw new TaskError('INTERNAL', 'Refusing to use an invalid trash id');
  return `${PATHS.trashDir}/${id}`;
}

/** Prints the first message file below $1 (in any cur/ or new/), so empty output = no mail. */
export const HAS_MAIL_SCRIPT = 'find "$1" -type f \\( -path "*/cur/*" -o -path "*/new/*" \\) -print -quit';

export async function hasMail(shell: MailserverShell, dir: string): Promise<boolean> {
  const r = await shell.exec(['sh', '-c', HAS_MAIL_SCRIPT, 'sh', dir]);
  if (r.exitCode !== 0) throw new TaskError('COMMAND_FAILED', 'Could not inspect the mail directory', { applied: 'no' });
  return r.stdout.trim() !== '';
}

export async function sizeOf(shell: MailserverShell, dir: string): Promise<number | null> {
  try {
    const r = await shell.exec(['du', '-sb', '--', dir]);
    const m = /^(\d+)\s/.exec(r.stdout);
    return r.exitCode === 0 && m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

export interface PurgeDeps {
  shell: MailserverShell;
  log: Logger;
  now: () => Date;
  backupKeep: number;
}

/**
 * Removes trash items whose purgeAt has passed. Only a direct child of PATHS.trashDir
 * whose name is a valid trash id is ever removed; anything else is logged and skipped.
 */
export async function purgeTrash(deps: PurgeDeps): Promise<{ purged: string[]; skipped: number }> {
  const { shell, log } = deps;
  const now = deps.now();
  const { text, raw } = await readTrashIndex(shell);
  const keep: unknown[] = [];
  const purged: string[] = [];
  let skipped = 0;
  for (const entry of raw) {
    if (!isEntry(entry)) {
      skipped++;
      const id = (entry as { id?: unknown })?.id;
      log.warn('trash index entry skipped: it does not look valid', { id: typeof id === 'string' ? id.slice(0, 64) : null });
      keep.push(entry);
      continue;
    }
    if (Date.parse(entry.purgeAt) > now.getTime()) {
      keep.push(entry);
      continue;
    }
    const r = await shell.exec(['rm', '-rf', '--', trashDirOf(entry.id)]);
    if (r.exitCode !== 0) {
      log.warn('purging a trash item failed', { id: entry.id });
      keep.push(entry);
      continue;
    }
    purged.push(entry.id);
    log.audit('trash.purge', { id: entry.id, target: entry.address, outcome: 'ok' });
  }
  if (purged.length > 0) {
    await writeFileAtomic(shell, PATHS.trashIndex, serializeTrashIndex(keep), { backupKeep: deps.backupKeep, now, expect: text, log });
  }
  return { purged, skipped };
}

export interface PurgeTimerDeps extends PurgeDeps {
  readOnly: boolean;
  /** Runs the purge inside the worker's write queue. */
  enqueue: <T>(job: () => Promise<T>) => Promise<T>;
  intervalMs?: number;
}

/** Hourly, and once right away. Does nothing while the worker is read-only. */
export function startPurgeTimer(deps: PurgeTimerDeps): { stop(): void; runNow(): Promise<void> } {
  const runNow = async () => {
    if (deps.readOnly) return;
    try {
      await deps.enqueue(() => purgeTrash(deps));
    } catch (err) {
      deps.log.warn('trash purge failed', { err });
    }
  };
  const timer = setInterval(() => void runNow(), deps.intervalMs ?? 60 * 60 * 1000);
  timer.unref();
  const first = setTimeout(() => void runNow(), 0);
  first.unref();
  return {
    stop() {
      clearInterval(timer);
      clearTimeout(first);
    },
    runNow,
  };
}
