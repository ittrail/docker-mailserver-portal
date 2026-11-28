/**
 * Quota work shared by the tasks: the reading view, the budget (quota rule 2), and writing
 * the quota file with its read-back from Dovecot (rule 6).
 *
 * Every wait takes the task's TaskClock: the forward path (account applied, quota file
 * applied, read-back) ends one `timeoutMs` after the first write, a rollback's waits at
 * `rollbackMs` after it, so the worker answers within about 65 s on every path.
 */
import { domainOf, type Actor, type MailboxStatus } from '@mailadmin/contract';
import { TaskError } from '../http/errors.js';
import { APPLY_SETTLE_MS, changeApplied, monotonic, pause, waitUntilApplied, type ApplyOptions, type TaskClock } from '../mailserver/apply.js';
import { ensurePrivateDir, readFile, terminated, writeFileAtomic, type WriteOptions } from '../mailserver/files.js';
import { PATHS } from '../mailserver/paths.js';
import { readQuota, readQuotaConfig, type QuotaConfig, type QuotaEntry } from '../mailserver/quota.js';
import {
  intendedLimit, loadQuotaFile, quotaSourceOf, serializeRecord, type Limit, type QuotaChange, type QuotaFileState,
} from '../mailserver/quota-state.js';
import type { MailState } from '../mailserver/state.js';
import type { TaskContext } from './registry.js';

/* ------------------------------------------------------------------ reading */

export interface QuotaView {
  /** null: the configuration could not be read (or the mailserver is not running). */
  enabled: boolean | null;
  defaultBytes: Limit;
  qs: QuotaFileState;
}

/** The configuration from the 5-minute cache (as status.get reports it), the file fresh. */
export async function quotaView(ctx: TaskContext): Promise<QuotaView> {
  const [config, qs] = await Promise.all([cachedConfig(ctx), loadQuotaFile(ctx.shell)]);
  return { enabled: config?.enabled ?? null, defaultBytes: config?.defaultBytes ?? null, qs };
}

export async function cachedConfig(ctx: TaskContext): Promise<QuotaConfig | null> {
  try {
    return await ctx.cache.quotaConfig.get(() => readQuotaConfig(ctx.shell));
  } catch (err) {
    if (err instanceof TaskError && err.code === 'MAILSERVER_UNAVAILABLE') throw err;
    ctx.log.warn('reading the quota configuration failed', { reqId: ctx.reqId, err });
    return null;
  }
}

/**
 * MailboxInfo.quotaBytes: for an active mailbox what Dovecot applies (when it could be
 * read), else the limit meant for it (own line or default); null when quotas are off.
 */
export function limitOf(address: string, status: MailboxStatus, sizes: Map<string, QuotaEntry>, view: QuotaView): Limit {
  if (quotaSourceOf(view.qs, address, view.enabled) === 'off') return null;
  const entry = status === 'active' ? sizes.get(address) : undefined;
  if (entry !== undefined) return entry.quotaBytes;
  return intendedLimit(view.qs, address, view.defaultBytes) ?? null;
}

/* ------------------------------------------------------------------ before a write */

export const quotaConflict = (conflict: 'budget' | 'quota_required' | 'usage' | 'quota_off', message: string, extra: Record<string, unknown> = {}) =>
  new TaskError('CONFLICT', message, { conflict, ...extra });

export const quotaOff = () => quotaConflict('quota_off', 'The mailserver runs without quotas');

/**
 * Rule 2, the field: a domain admin's request carries `budgetBytes` (a number or null),
 * nobody else's does. Returns what the request carried.
 */
export function budgetOf(actor: Actor, budgetBytes: number | null | undefined): number | null | undefined {
  if (actor.kind === 'domain_admin') {
    if (budgetBytes === undefined) {
      throw new TaskError('INVALID_INPUT', "A domain admin's request must carry 'budgetBytes' (a number, or null for no budget)", { field: 'budgetBytes' });
    }
    return budgetBytes;
  }
  if (budgetBytes !== undefined) throw new TaskError('INVALID_INPUT', "'budgetBytes' is only sent with a domain admin's request", { field: 'budgetBytes' });
  return undefined;
}

/**
 * Rule 2, the check, under the write lock. The sum is taken from the quota file and the
 * server's default (what every mailbox has once the change is applied, rule 6), never from
 * the request. `present`: the mailbox's limit now (setQuota), undefined for a new mailbox.
 *
 * An own line the worker cannot read (a hand-written `45g`) counts with the limit Dovecot
 * reports for it (one read for all of them); one Dovecot does not report either (a
 * deactivated mailbox, no row) is left out of the sum, with a warn.
 */
export async function checkBudget(ctx: TaskContext, opts: {
  budget: number | null | undefined;
  address: string;
  quotaBytes: Limit;
  present?: Limit;
  state: MailState;
  qs: QuotaFileState;
  defaultBytes: Limit;
}): Promise<void> {
  const { budget, address, quotaBytes, present, state, qs, defaultBytes } = opts;
  if (typeof budget !== 'number') return;
  if (quotaBytes === null) throw quotaConflict('quota_required', 'The domain has a storage budget, so the mailbox needs a quota of its own');
  if (typeof present === 'number' && quotaBytes <= present) return; // lowering is always allowed
  const domain = domainOf(address);
  let assigned = 0;
  const unreadable: string[] = [];
  for (const a of new Set([...state.active.keys(), ...state.deactivated.keys()])) {
    if (a === address || domainOf(a) !== domain) continue;
    const limit = intendedLimit(qs, a, defaultBytes);
    if (limit === undefined) unreadable.push(a);
    else if (typeof limit === 'number') assigned += limit;
  }
  if (unreadable.length > 0) {
    const active = unreadable.filter((a) => state.active.has(a));
    const got = active.length > 0 ? await readQuota(ctx.shell, active).catch(() => new Map<string, QuotaEntry>()) : new Map<string, QuotaEntry>();
    let left = 0;
    for (const a of unreadable) {
      const entry = got.get(a);
      if (entry === undefined) left++;
      else if (typeof entry.quotaBytes === 'number') assigned += entry.quotaBytes;
    }
    if (left > 0) {
      ctx.log.warn('the budget sum leaves out mailboxes whose quota line the worker cannot read and Dovecot does not report', { reqId: ctx.reqId, count: left });
    }
  }
  if (assigned + quotaBytes > budget) {
    throw quotaConflict('budget', "The quota would exceed the domain's storage budget", { budgetBytes: budget, assignedBytes: assigned });
  }
}

/* ------------------------------------------------------------------ write, wait, read back */

export interface QuotaWritten {
  before: string | null;
  after: string;
  recordBefore: string | null;
  recordAfter: string;
  fileChanged: boolean;
  /** monotonic() when the file was written. */
  writtenAt: number;
}

function opts(ctx: TaskContext, expect: string | null, backup = true): WriteOptions {
  return { backupKeep: ctx.config.backupKeep, now: ctx.now(), expect, log: ctx.log, backup };
}

/**
 * Writes the record and the quota file of `change` (compare-and-swap against what `qs`
 * read; StaleFile goes to the caller's retry). The record is written as the union of old and
 * new first, so a line the worker writes for protection is never taken for a quota of its own.
 * null when nothing changes.
 *
 * Once the quota file is replaced the task must go on (wait, read back, maybe undo): a
 * failure of the last record write is only a warn then. The union stays on disk, the
 * returned `recordAfter` says so, and the next quota task writes the exact record.
 */
export async function commitQuota(ctx: TaskContext, qs: QuotaFileState, change: QuotaChange): Promise<QuotaWritten | null> {
  if (!change.fileChanged && !change.recordChanged) return null;
  await ensurePrivateDir(ctx.shell, PATHS.stateDir);
  const recordAfter = serializeRecord(change.record);
  let recordNow = qs.recordText;
  if (change.fileChanged) {
    const union = serializeRecord(new Map([...qs.record, ...change.record]));
    if (union !== (recordNow ?? '')) {
      await writeFileAtomic(ctx.shell, PATHS.quotaProtective, union, opts(ctx, recordNow, false));
      recordNow = union;
    }
    await writeFileAtomic(ctx.shell, PATHS.quotas, change.text, opts(ctx, qs.text));
  }
  const writtenAt = monotonic();
  if (recordAfter !== recordNow) {
    if (!change.fileChanged) {
      await writeFileAtomic(ctx.shell, PATHS.quotaProtective, recordAfter, opts(ctx, recordNow, false));
      recordNow = recordAfter;
    } else {
      try {
        await writeFileAtomic(ctx.shell, PATHS.quotaProtective, recordAfter, opts(ctx, recordNow, false));
        recordNow = recordAfter;
      } catch (err) {
        ctx.log.warn('the quota file is written, but the record of protective lines could not be brought up to date; it keeps a superset until the next quota task', {
          reqId: ctx.reqId, err,
        });
      }
    }
  }
  return {
    before: qs.text, after: change.text, recordBefore: qs.recordText, recordAfter: recordNow ?? '', fileChanged: change.fileChanged, writtenAt,
  };
}

/** Until the change detector has applied the quota file (no-op when only the record changed). */
export async function quotaApplied(ctx: TaskContext, apply: ApplyOptions, clock: TaskClock, w: QuotaWritten | null): Promise<void> {
  if (!w?.fileChanged) return;
  await waitUntilApplied(() => changeApplied(ctx.shell, PATHS.quotas, w.before, w.after), apply, clock.forward);
  ctx.log.debug('quota file applied by the change detector', { reqId: ctx.reqId, ms: Math.round(monotonic() - w.writtenAt) });
}

function same(entry: QuotaEntry | undefined, want: Limit): boolean {
  if (entry === undefined) return false;
  if (want === null) return entry.quotaBytes === null;
  return entry.quotaBytes === Math.floor(want / 1024) * 1024; // doveadm reports KiB
}

export interface ReadBack {
  /** Mailboxes whose limit was read and differs from the plan. */
  wrong: string[];
  /** Mailboxes Dovecot reported nothing for (not a difference, rule 6). */
  missing: string[];
  /** The full read returned nothing at all although mailboxes were expected: nothing was verified. */
  unread: boolean;
}

export const readBackFailed = (r: ReadBack): boolean => r.unread || r.wrong.length > 0;

/**
 * Rule 6, the read-back.
 *
 * 1. `focus`: polled until Dovecot shows its expected limit. A row with another limit is
 *    polled until the task's forward deadline, then it is wrong. No row at all (nothing
 *    read, or Dovecot does not report the mailbox) is polled for the settle window only,
 *    then the mailbox counts as missing and the task goes on: adding a mailbox must not
 *    depend on Dovecot reporting it.
 * 2. Only when the task changed the quota file (`others`): every mailbox of `expected`, the
 *    focus included, polled until none differs and none is missing, at most `settleMs` and
 *    never past the deadline (at least one read), then judged on the last read. Without a
 *    change of the quota file nobody else's limit can have changed: it depends on that file
 *    alone. When the focus was missing, its settle window has run out already: one read.
 *
 * Missing mailboxes are one warn at the end, the focus included.
 */
export async function verifyLimits(
  ctx: TaskContext,
  apply: ApplyOptions,
  clock: TaskClock,
  expected: ReadonlyMap<string, Limit>,
  focus: string,
  others: boolean,
): Promise<ReadBack> {
  const started = monotonic();
  const settleMs = apply.settleMs ?? APPLY_SETTLE_MS;
  const focusSettleEnd = Math.min(started + settleMs, clock.forward);
  const read = (addresses: string[]) => readQuota(ctx.shell, addresses).catch(() => new Map<string, QuotaEntry>());
  const warnMissing = (missing: readonly string[]) => {
    if (missing.length === 0) return;
    ctx.log.warn('Dovecot reported no limit for some mailboxes; they were not checked', {
      reqId: ctx.reqId, count: missing.length, mailboxes: missing.slice(0, 20),
    });
  };
  const want = expected.get(focus);
  let focusMissing = false;
  if (want !== undefined) {
    for (;;) {
      const entry = (await read([focus])).get(focus);
      if (same(entry, want)) break;
      const t = monotonic();
      if (entry === undefined && t >= focusSettleEnd) {
        focusMissing = true;
        break;
      }
      if (t >= clock.forward) {
        ctx.log.debug('quota limit of the mailbox not read back in time', { reqId: ctx.reqId, ms: Math.round(t - started) });
        return { wrong: [focus], missing: [], unread: false };
      }
      await pause(apply, entry === undefined ? focusSettleEnd : clock.forward);
    }
  }
  if (!others) {
    warnMissing(focusMissing ? [focus] : []);
    ctx.log.debug('quota limit read back from Dovecot', { reqId: ctx.reqId, mailboxes: 1, missing: focusMissing ? 1 : 0, ms: Math.round(monotonic() - started) });
    return { wrong: [], missing: focusMissing ? [focus] : [], unread: false };
  }
  const settleEnd = focusMissing ? focusSettleEnd : Math.min(monotonic() + settleMs, clock.forward);
  for (let polls = 1; ; polls++) {
    const got = await read([...expected.keys()]);
    const wrong: string[] = [];
    const missing: string[] = [];
    for (const [a, limit] of expected) {
      const entry = got.get(a);
      if (entry === undefined) missing.push(a);
      else if (!same(entry, limit)) wrong.push(a);
    }
    if ((wrong.length > 0 || missing.length > 0) && monotonic() < settleEnd) {
      await pause(apply, settleEnd);
      continue;
    }
    // Nothing read although others than a focus known to be missing were expected.
    const unread = got.size === 0 && expected.size > (focusMissing ? 1 : 0);
    if (!unread) warnMissing(missing);
    ctx.log.debug('quota limits read back from Dovecot', {
      reqId: ctx.reqId, mailboxes: expected.size, wrong: wrong.length, missing: missing.length, unread, polls, ms: Math.round(monotonic() - started),
    });
    return { wrong, missing, unread };
  }
}

/* ------------------------------------------------------------------ undo */

/** A file a rollback wrote back, and how to tell that the mailserver runs it again. */
export interface Restored {
  file: string;
  applied: () => Promise<boolean>;
}

/**
 * Writes the quota file and the record back as they were before `w`, without waiting. Only
 * when the file still holds what the worker wrote; else nothing is touched. null when the
 * old state could not be put back (logged); else what to wait for.
 */
export async function restoreQuota(ctx: TaskContext, w: QuotaWritten): Promise<Restored[] | null> {
  try {
    const restored = terminated(w.before ?? '');
    const out: Restored[] = [];
    if (w.fileChanged) {
      const now = await readFile(ctx.shell, PATHS.quotas);
      if (now !== w.after) {
        ctx.log.error('quota file changed by someone else; not rolled back', { reqId: ctx.reqId });
        return null;
      }
      await writeFileAtomic(ctx.shell, PATHS.quotas, restored, opts(ctx, w.after));
      out.push({ file: PATHS.quotas, applied: () => changeApplied(ctx.shell, PATHS.quotas, w.after, restored) });
    }
    const record = await readFile(ctx.shell, PATHS.quotaProtective);
    if (record === w.recordAfter && w.recordBefore !== w.recordAfter) {
      await writeFileAtomic(ctx.shell, PATHS.quotaProtective, terminated(w.recordBefore ?? serializeRecord(new Map())), opts(ctx, record, false));
    }
    return out;
  } catch (err) {
    ctx.log.error('rolling back the quota file failed', { reqId: ctx.reqId, err });
    return null;
  }
}

/**
 * A rollback's wait: until the mailserver runs every restored file again, at most until the
 * clock's rollback deadline (at least one check each). Running out is not a failure: the
 * files are back, and the change detector applies them on its next pass.
 */
export async function awaitRestored(ctx: TaskContext, apply: ApplyOptions, clock: TaskClock, restored: readonly Restored[]): Promise<void> {
  const late: string[] = [];
  for (const r of restored) {
    try {
      await waitUntilApplied(r.applied, apply, clock.rollback);
    } catch {
      late.push(r.file);
    }
  }
  if (late.length > 0) {
    ctx.log.warn('the files are restored, but the mailserver had not applied them yet; it will on its next pass', {
      reqId: ctx.reqId, files: late, ms: Math.round(monotonic() - clock.start),
    });
  }
}

/** restoreQuota, then awaitRestored. Returns whether the old state is back (in the files). */
export async function rollbackQuota(ctx: TaskContext, apply: ApplyOptions, clock: TaskClock, w: QuotaWritten): Promise<boolean> {
  const restored = await restoreQuota(ctx, w);
  if (restored === null) return false;
  await awaitRestored(ctx, apply, clock, restored);
  return true;
}

/** The answer after a read-back that differed (rule 6). */
export function limitsDiffer(rolledBack: boolean): TaskError {
  return rolledBack
    ? new TaskError('COMMAND_FAILED', 'The mailserver did not apply the quotas as planned; the change was undone', { rolledBack: true, applied: 'no' })
    : new TaskError('COMMAND_FAILED', 'The mailserver did not apply the quotas as planned, and the change could not be undone', { rolledBack: false, applied: 'unknown' });
}
