/**
 * "Has the mailserver applied my change?"
 *
 * Image finding (docs/dms-notes.md F4): the change detector
 * hashes its monitored files every DMS_CONFIG_POLL (2 s), handles a difference (rebuilds
 * Postfix and Dovecot maps, reloads), and only then renames its new checksum list over
 * /tmp/docker-mailserver-config-chksum. So the recorded line for a file equals
 * sha512(content) once exactly that content is live.
 */
import { TaskError } from '../http/errors.js';
import { readFile, sha512hex } from './files.js';
import { RUNTIME } from './paths.js';
import type { MailserverShell } from './shell.js';

export const APPLY_TIMEOUT_MS = 60_000;
export const APPLY_INTERVAL_MS = 1_000;
/** How long the quota read-back lets the other mailboxes' limits settle (rule 6). */
export const APPLY_SETTLE_MS = 10_000;
/**
 * A rollback's waits end this long after the task's first write, so every path answers
 * within about 65 s (the portal gives up after 70 s).
 */
export const APPLY_ROLLBACK_MS = 65_000;

export function parseChecksums(text: string | null): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of (text ?? '').split('\n')) {
    const m = /^([0-9a-f]{128}) [ *](.+)$/.exec(line);
    if (m) map.set(m[2]!, m[1]!);
  }
  return map;
}

/**
 * True when the mailserver runs `written`, or a later version of the file that someone
 * else wrote after it (the recorded hash equals the file as it is now, and that is no
 * longer the content from before the change).
 */
export async function changeApplied(shell: MailserverShell, path: string, before: string | null, written: string): Promise<boolean> {
  const recorded = parseChecksums(await readFile(shell, RUNTIME.changeChecksums)).get(path);
  if (recorded === undefined) return false;
  if (recorded === sha512hex(written)) return true;
  const current = await readFile(shell, path);
  if (current === null) return false;
  const now = sha512hex(current);
  return recorded === now && (before === null || now !== sha512hex(before));
}

export interface ApplyOptions {
  /** A single wait, or all waits of a task's forward path together, from its first write (default 60 s). */
  timeoutMs?: number;
  intervalMs?: number;
  /** How long the quota read-back lets the other mailboxes' limits settle (default 10 s). */
  settleMs?: number;
  /** A rollback's waits end this long after the task's first write (default 65 s). */
  rollbackMs?: number;
}

/**
 * Milliseconds on a monotonic clock. Deadlines use it, not the wall clock: on a guest that
 * boots with its clock ahead, timesyncd steps it back by tens of seconds, which would
 * stretch every wait by as much.
 */
export const monotonic = (): number => performance.now();

/** The deadlines of one task, counted from its first write (on the monotonic clock). */
export interface TaskClock {
  start: number;
  /** Every wait of the forward path ends here. */
  forward: number;
  /** Every wait of a rollback ends here. */
  rollback: number;
}

/** Called right before a task's first write. */
export function startClock(opts: ApplyOptions = {}, now = monotonic()): TaskClock {
  const forward = now + (opts.timeoutMs ?? APPLY_TIMEOUT_MS);
  return { start: now, forward, rollback: Math.max(forward, now + (opts.rollbackMs ?? APPLY_ROLLBACK_MS)) };
}

/** Sleeps one poll interval, but never past `until`. */
export function pause(opts: ApplyOptions, until: number): Promise<void> {
  const ms = Math.min(opts.intervalMs ?? APPLY_INTERVAL_MS, Math.max(0, until - monotonic()));
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * Polls `check` until it is true, at most until `until` (monotonic; default: `timeoutMs`
 * from now); it checks at least once. On timeout: COMMAND_FAILED, applied 'unknown' (the file is written).
 */
export async function waitUntilApplied(check: () => Promise<boolean>, opts: ApplyOptions = {}, until?: number): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? APPLY_TIMEOUT_MS;
  const deadline = until ?? monotonic() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (monotonic() >= deadline) {
      throw new TaskError('COMMAND_FAILED', `The mailserver did not apply the change within ${Math.round(timeoutMs / 1000)} s`, { applied: 'unknown' });
    }
    await pause(opts, deadline);
  }
}
