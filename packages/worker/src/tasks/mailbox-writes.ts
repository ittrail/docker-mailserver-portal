/**
 * Mailbox changes. Every handler runs inside the write queue and re-reads the files it
 * changes; each write is a compare-and-swap, retried when the file changed meanwhile
 * (the operator may run `setup` by hand at the same time).
 *
 * Nothing here ever changes the alias file.
 *
 * Quotas (contract 1.3.0, rules above TaskMap): a task that adds an active mailbox (create,
 * reactivate, restore) first writes the quota file as planQuotaFile wants it with the new
 * mailbox counted (a line without an account has no effect), then the account; then it
 * reads the new mailbox's limit back from Dovecot, and every other active mailbox's too
 * when it changed the quota file (rule 6), and undoes both on a difference. The quota file
 * goes back only while the account is verifiably out of the accounts file (read again after
 * the step that failed): an account without its planned quota file could take over
 * another mailbox's limit (F16).
 *
 * One deadline per task (TaskClock, started right before the first write): the forward
 * waits share `timeoutMs`, an undo waits at most until `rollbackMs` after the first write.
 */
import { domainVisibleTo, type MailboxInfo, type TrashItem } from '@mailadmin/contract';
import { TaskError } from '../http/errors.js';
import {
  contentOf, findAccount, isAccount, parseAccountLine, parseAccounts, serializeAccounts, withAppended, withHash, without,
  type AccountsFile,
} from '../mailserver/accounts.js';
import { findAlias, parseVirtual, type VirtualFile } from '../mailserver/aliases.js';
import { changeApplied, startClock, waitUntilApplied, type ApplyOptions, type TaskClock } from '../mailserver/apply.js';
import { ensurePrivateDir, isDirectory, pathExists, readFile, sha512hex, terminated, withRetry, writeFileAtomic, type WriteOptions } from '../mailserver/files.js';
import { hashPassword } from '../mailserver/password.js';
import { PATHS } from '../mailserver/paths.js';
import { readQuota, readQuotaConfig, type QuotaConfig } from '../mailserver/quota.js';
import { intendedLimit, loadQuotaFile, ownLimit, planChange, type Limit, type QuotaChange } from '../mailserver/quota-state.js';
import { loadState, type MailState } from '../mailserver/state.js';
import {
  hasMail, isEntry, maildirOf, purgeAtFor, readTrashIndex, serializeTrashIndex, sizeOf, toItem, trashDirOf, newTrashId,
  type TrashEntry,
} from '../mailserver/trash.js';
import { mailboxInfo } from './common.js';
import {
  awaitRestored, budgetOf, checkBudget, commitQuota, limitsDiffer, quotaApplied, quotaConflict, quotaOff, quotaView, readBackFailed,
  restoreQuota, rollbackQuota, verifyLimits, type QuotaWritten, type Restored,
} from './quota.js';
import type { Handler, TaskContext } from './registry.js';

type Conflict = 'mailbox' | 'deactivated' | 'alias' | 'maildir' | 'active';

const MESSAGES: Record<Conflict, string> = {
  mailbox: 'The address is already a mailbox',
  deactivated: 'The address is a deactivated mailbox',
  alias: 'The address is an alias',
  maildir: 'A mail directory with mail already exists for this address',
  active: 'The mailbox is active',
};

const conflict = (what: Conflict) => new TaskError('CONFLICT', MESSAGES[what], { conflict: what });
const notFound = (message = 'No such mailbox') => new TaskError('NOT_FOUND', message);

function writeOpts(ctx: TaskContext, expect: string | null): WriteOptions {
  return { backupKeep: ctx.config.backupKeep, now: ctx.now(), expect, log: ctx.log };
}

async function applied(ctx: TaskContext, opts: ApplyOptions, before: string | null, after: string, until?: number): Promise<void> {
  await waitUntilApplied(() => changeApplied(ctx.shell, PATHS.accounts, before, after), opts, until);
}

/** Ends open IMAP/POP3 sessions of the address. A failure is only logged. */
async function kick(ctx: TaskContext, address: string): Promise<void> {
  try {
    const r = await ctx.shell.exec(['doveadm', 'kick', '--', address]);
    if (r.exitCode !== 0) ctx.log.warn('doveadm kick failed', { reqId: ctx.reqId, exitCode: r.exitCode });
  } catch (err) {
    ctx.log.warn('doveadm kick failed', { reqId: ctx.reqId, err });
  }
}

/** The alias file as it is now (for redirectedTo in results). */
async function currentVirtual(ctx: TaskContext): Promise<VirtualFile> {
  return parseVirtual((await readFile(ctx.shell, PATHS.virtual)) ?? '');
}

/** The mailbox as read now (rule 7): sizes fresh, not from the cache. */
async function activeInfo(ctx: TaskContext, address: string): Promise<MailboxInfo> {
  const [quota, virtual, view] = await Promise.all([readQuota(ctx.shell, [address]).catch(() => new Map()), currentVirtual(ctx), quotaView(ctx)]);
  return mailboxInfo(address, 'active', quota, virtual, view);
}

/** A quota change planned and (maybe) written ahead of an account change. */
interface QuotaStep {
  change: QuotaChange;
  written: QuotaWritten | null;
}

/* ------------------------------------------------------------ deactivated positions */

interface Position { index: number; restHash: string; endsWithNewline: boolean }
type Positions = Record<string, Position>;

function stripFinalNewline(text: string): string {
  return text.endsWith('\n') ? text.slice(0, -1) : text;
}

function parsePositions(text: string | null): Positions {
  if (!text) return {};
  try {
    const raw = JSON.parse(text) as { positions?: Record<string, unknown> };
    const out: Positions = {};
    for (const [address, p] of Object.entries(raw.positions ?? {})) {
      const v = p as Partial<Position>;
      if (Number.isSafeInteger(v.index) && (v.index as number) >= 0 && typeof v.restHash === 'string' && typeof v.endsWithNewline === 'boolean') {
        out[address] = { index: v.index as number, restHash: v.restHash, endsWithNewline: v.endsWithNewline };
      }
    }
    return out;
  } catch {
    return {};
  }
}

async function updatePositions(ctx: TaskContext, change: (p: Positions) => void): Promise<void> {
  try {
    await withRetry(async () => {
      const text = await readFile(ctx.shell, PATHS.deactivatedPositions);
      const positions = parsePositions(text);
      change(positions);
      await writeFileAtomic(ctx.shell, PATHS.deactivatedPositions, JSON.stringify({ version: 1, positions }, null, 2) + '\n', { ...writeOpts(ctx, text), backup: false });
    });
  } catch (err) {
    // Only the "put it back in the same place" convenience depends on it.
    ctx.log.warn('could not update deactivated-positions.json', { reqId: ctx.reqId, err });
  }
}

function removeLine(file: AccountsFile, address: string): { rest: AccountsFile; index: number; line: string } {
  const index = file.lines.findIndex((l) => isAccount(l) && l.address === address);
  const { file: rest, removed } = without(file, address);
  return { rest, index, line: contentOf(removed) };
}

/** Puts the line back where it stood when nothing else changed meanwhile, else appends it. */
function reinsert(file: AccountsFile, text: string | null, line: string, pos: Position | undefined): AccountsFile {
  if (pos && sha512hex(stripFinalNewline(text ?? '')) === pos.restHash && pos.index <= file.lines.length) {
    const cr = file.lines.some((l) => l.raw.endsWith('\r')) ? '\r' : '';
    const lines = [...file.lines.slice(0, pos.index), parseAccountLine(line + cr), ...file.lines.slice(pos.index)];
    return { lines, endsWithNewline: true };
  }
  return withAppended(file, line);
}

/* ------------------------------------------------------------------- the handlers */

export function mailboxWriteHandlers(apply: ApplyOptions) {
  /**
   * Plans the quota file with `address` active (and `set` applied), runs `check` on what it
   * read (the budget) and writes it. Callers skip it when quotas are off: then the quota
   * file plays no part.
   */
  async function quotaFirst(
    ctx: TaskContext,
    state: MailState,
    address: string,
    defaultBytes: Limit,
    set: ReadonlyMap<string, Limit>,
    check: (qs: Awaited<ReturnType<typeof loadQuotaFile>>) => Promise<void> = async () => undefined,
  ): Promise<QuotaStep> {
    return withRetry(async () => {
      const qs = await loadQuotaFile(ctx.shell);
      await check(qs);
      const change = planChange(qs, [...new Set([...state.active.keys(), address])], defaultBytes, set);
      return { change, written: await commitQuota(ctx, qs, change) };
    });
  }

  /**
   * Rule 6 after a mailbox was added and its account applied: the quota file applied, the
   * new mailbox's limit as planned, and everybody else's when the quota file changed. On a
   * difference: the account line out, then, only when the accounts file read again shows it
   * out, the quota file back (in this order, so no pass of the detector sees the account
   * with the old quota file), one wait for both, then `afterUndo` (restore moves the mail
   * directory back). While the account is in, the planned quota file is what protects it.
   */
  async function checkAdded(ctx: TaskContext, clock: TaskClock, step: QuotaStep, address: string, afterUndo?: () => Promise<void>): Promise<void> {
    await quotaApplied(ctx, apply, clock, step.written);
    const result = await verifyLimits(ctx, apply, clock, step.change.expected, address, step.written?.fileChanged === true);
    if (!readBackFailed(result)) return;
    ctx.log.error('quota limits differ from the plan; the change is undone', {
      reqId: ctx.reqId, target: address, wrong: result.wrong.slice(0, 20), unread: result.unread,
    });
    await takeAccountOut(ctx, address);
    const now = await accountNow(ctx, address);
    if (now.state !== 'out') {
      ctx.log.error('the account line is still in, or the accounts file cannot be read; the quota file stays as planned', {
        reqId: ctx.reqId, target: address, account: now.state,
      });
      throw limitsDiffer(false);
    }
    const quota = step.written ? await restoreQuota(ctx, step.written) : [];
    await awaitRestored(ctx, apply, clock, [...accountsApplied(ctx, now.text), ...(quota ?? [])]);
    if (afterUndo) await afterUndo();
    throw limitsDiffer(quota !== null);
  }

  /** Takes the address's line out of the accounts file again, without waiting. A failure is logged; the caller reads the file again. */
  async function takeAccountOut(ctx: TaskContext, address: string): Promise<void> {
    try {
      await withRetry(async () => {
        const s = await loadState(ctx.shell);
        if (!s.active.has(address)) return;
        const after = serializeAccounts(without(s.accountsFile, address).file);
        await writeFileAtomic(ctx.shell, PATHS.accounts, after, writeOpts(ctx, s.accountsText));
      });
    } catch (err) {
      ctx.log.error('could not take the account line out again', { reqId: ctx.reqId, target: address, err });
    }
  }

  /** Whether the address is an active account now, read from the accounts file; 'unknown' when it cannot be read. */
  async function accountNow(ctx: TaskContext, address: string): Promise<{ state: 'in' | 'out' | 'unknown'; text: string | null }> {
    try {
      const s = await loadState(ctx.shell);
      return { state: s.active.has(address) ? 'in' : 'out', text: s.accountsText };
    } catch (err) {
      ctx.log.error('could not read the accounts file again', { reqId: ctx.reqId, target: address, err });
      return { state: 'unknown', text: null };
    }
  }

  /** The wait for the accounts file as read last (an undo waits for it with the quota file). */
  function accountsApplied(ctx: TaskContext, text: string | null): Restored[] {
    if (text === null) return [];
    return [{ file: PATHS.accounts, applied: () => changeApplied(ctx.shell, PATHS.accounts, null, text) }];
  }

  /**
   * After the account write failed or its outcome is unknown (an exec without an answer may
   * have renamed all the same). Only when the accounts file read again shows the account
   * out does the quota file go back, and `afterUndo` run; otherwise both stay as planned and
   * the answer says the outcome is unknown. Always throws.
   */
  async function afterFailedAccountWrite(ctx: TaskContext, clock: TaskClock, step: QuotaStep | null, address: string, err: unknown, afterUndo?: () => Promise<void>): Promise<never> {
    const now = await accountNow(ctx, address);
    if (now.state === 'out') {
      if (step?.written) await rollbackQuota(ctx, apply, clock, step.written);
      if (afterUndo) await afterUndo();
      throw err;
    }
    ctx.log.error('the account write failed, but the account line is in or the accounts file cannot be read; the quota file stays as planned', {
      reqId: ctx.reqId, target: address, account: now.state,
    });
    if (err instanceof TaskError && err.code === 'COMMAND_FAILED' && err.details?.applied === 'no') {
      throw new TaskError('COMMAND_FAILED', 'The account write reported a failure, but the account may be in place; the quota file stays as planned', { applied: 'unknown' });
    }
    throw err;
  }

  /**
   * The quota configuration for a task that adds a mailbox. When doveconf cannot be read,
   * the task goes on without quota planning and read-back, as 0.2.0 did, only where nothing
   * depends on it: the quota file has no line (missing or blank) and the request sets no
   * quota (`wantsQuota`). Otherwise it is refused as before. null: go on without quotas.
   */
  async function configForAdd(ctx: TaskContext, address: string, wantsQuota: boolean): Promise<QuotaConfig | null> {
    try {
      return await readQuotaConfig(ctx.shell);
    } catch (err) {
      if (!(err instanceof TaskError) || err.code !== 'COMMAND_FAILED' || wantsQuota) throw err;
      const text = await readFile(ctx.shell, PATHS.quotas);
      if (text !== null && text.trim() !== '') throw err;
      ctx.log.warn('the quota configuration could not be read; the quota file has no line and the request sets no quota, so the mailbox is added without quota planning or read-back', {
        reqId: ctx.reqId, target: address,
      });
      return null;
    }
  }

  const create: Handler<'mailbox.create'> = async (ctx, params) => {
    const { address, quotaBytes } = params;
    const budget = budgetOf(ctx.actor, params.budgetBytes);
    const hash = hashPassword(params.password);
    const free = async (): Promise<MailState> => {
      const state = await loadState(ctx.shell);
      if (state.active.has(address)) throw conflict('mailbox');
      if (state.deactivated.has(address)) throw conflict('deactivated');
      if (findAlias(state.virtualFile, address)) throw conflict('alias');
      const dir = maildirOf(address);
      if ((await isDirectory(ctx.shell, dir)) && (await hasMail(ctx.shell, dir))) throw conflict('maildir');
      return state;
    };
    const first = await free();
    const wantsQuota = quotaBytes !== undefined || typeof budget === 'number';
    const config = await configForAdd(ctx, address, wantsQuota);
    if (config !== null && !config.enabled && wantsQuota) throw quotaOff();

    // 1. The quota file: the new mailbox's own line exactly as asked (a stale line for the
    //    address goes), and every mailbox protected from the new one (rule 6).
    const clock = startClock(apply);
    const own = quotaBytes ?? null;
    const step = config?.enabled
      ? await quotaFirst(ctx, first, address, config.defaultBytes, new Map([[address, own]]), (qs) =>
          checkBudget(ctx, { budget, address, quotaBytes: own, state: first, qs, defaultBytes: config.defaultBytes }))
      : null;

    // 2. The account.
    let change: { before: string | null; after: string };
    try {
      change = await withRetry(async () => {
        const state = await free();
        const next = serializeAccounts(withAppended(state.accountsFile, `${address}|${hash}`));
        await writeFileAtomic(ctx.shell, PATHS.accounts, next, writeOpts(ctx, state.accountsText));
        return { before: state.accountsText, after: next };
      });
    } catch (err) {
      return afterFailedAccountWrite(ctx, clock, step, address, err);
    }
    await applied(ctx, apply, change.before, change.after, clock.forward);
    if (step) await checkAdded(ctx, clock, step, address);
    return activeInfo(ctx, address);
  };

  const setQuota: Handler<'mailbox.setQuota'> = async (ctx, params) => {
    const { address, quotaBytes } = params;
    const budget = budgetOf(ctx.actor, params.budgetBytes);
    const state = await loadState(ctx.shell);
    if (!state.active.has(address)) throw state.deactivated.has(address) ? conflict('deactivated') : notFound();
    const config = await readQuotaConfig(ctx.shell);
    if (!config.enabled) throw quotaOff();
    if (quotaBytes !== null) {
      // Rule 3, read fresh: the size cache may be minutes old.
      const used = (await readQuota(ctx.shell, [address]).catch(() => new Map())).get(address)?.usedBytes ?? null;
      if (used === null) throw new TaskError('COMMAND_FAILED', 'Could not read how much the mailbox holds; nothing was changed', { applied: 'no' });
      if (quotaBytes < used) throw quotaConflict('usage', 'The quota is below what the mailbox already holds', { usedBytes: used });
    }
    const clock = startClock(apply);
    const step = await withRetry(async () => {
      const qs = await loadQuotaFile(ctx.shell);
      const present = intendedLimit(qs, address, config.defaultBytes);
      await checkBudget(ctx, { budget, address, quotaBytes, present, state, qs, defaultBytes: config.defaultBytes });
      const change = planChange(qs, [...state.active.keys()], config.defaultBytes, new Map([[address, quotaBytes]]));
      return { change, written: await commitQuota(ctx, qs, change) };
    });
    if (step.written?.fileChanged) {
      await quotaApplied(ctx, apply, clock, step.written);
      const result = await verifyLimits(ctx, apply, clock, step.change.expected, address, true);
      if (readBackFailed(result)) {
        ctx.log.error('quota limits differ from the plan; the quota file is restored', {
          reqId: ctx.reqId, target: address, wrong: result.wrong.slice(0, 20), unread: result.unread,
        });
        throw limitsDiffer(await rollbackQuota(ctx, apply, clock, step.written));
      }
    } else {
      // The quota file already holds the limit (the same value again, or an earlier request
      // that ran out of time): nothing to undo, but the answer shows what Dovecot applies
      // (rule 7), so the mailbox is polled as after a write (verifyLimits, focus only).
      const result = await verifyLimits(ctx, apply, clock, step.change.expected, address, false);
      if (readBackFailed(result)) {
        throw new TaskError('COMMAND_FAILED', 'The quota file holds the new limit, but the mailserver does not show it yet', { applied: 'unknown' });
      }
    }
    ctx.cache.quota.invalidate();
    return activeInfo(ctx, address);
  };

  const setPassword: Handler<'mailbox.setPassword'> = async (ctx, params) => {
    const address = params.address;
    const hash = hashPassword(params.password);
    const { before, after } = await withRetry(async () => {
      const state = await loadState(ctx.shell);
      if (!state.active.has(address)) throw state.deactivated.has(address) ? conflict('deactivated') : notFound();
      const next = serializeAccounts(withHash(state.accountsFile, address, hash));
      await writeFileAtomic(ctx.shell, PATHS.accounts, next, writeOpts(ctx, state.accountsText));
      return { before: state.accountsText, after: next };
    });
    await applied(ctx, apply, before, after);
    return {};
  };

  const deactivate: Handler<'mailbox.deactivate'> = async (ctx, params) => {
    const address = params.address;
    const { before, after, position } = await withRetry(async () => {
      const state = await loadState(ctx.shell);
      if (!state.active.has(address)) throw state.deactivated.has(address) ? conflict('deactivated') : notFound();
      const { rest, index, line } = removeLine(state.accountsFile, address);

      // 1. The line goes into the deactivated store first, so it can never be lost.
      let store = state.deactivatedFile;
      while (findAccount(store, address)) store = without(store, address).file; // stale copies from an interrupted run
      const storeNext = serializeAccounts(withAppended(store, line));
      await ensurePrivateDir(ctx.shell, PATHS.stateDir);
      await writeFileAtomic(ctx.shell, PATHS.deactivated, storeNext, writeOpts(ctx, state.deactivatedText));

      // 2. Then it leaves the accounts file.
      const next = serializeAccounts(rest);
      try {
        await writeFileAtomic(ctx.shell, PATHS.accounts, next, writeOpts(ctx, state.accountsText));
      } catch (err) {
        await undoStore(ctx, storeNext, state.deactivatedText);
        throw err;
      }
      const position: Position = { index, restHash: sha512hex(stripFinalNewline(next)), endsWithNewline: state.accountsFile.endsWithNewline };
      return { before: state.accountsText, after: next, position };
    });
    await updatePositions(ctx, (p) => {
      p[address] = position;
    });
    await applied(ctx, apply, before, after);
    await kick(ctx, address);
    return mailboxInfo(address, 'deactivated', new Map(), await currentVirtual(ctx), await quotaView(ctx));
  };

  /** Best effort: puts the deactivated store back after the accounts write failed. */
  async function undoStore(ctx: TaskContext, written: string, original: string | null): Promise<void> {
    try {
      await writeFileAtomic(ctx.shell, PATHS.deactivated, terminated(original ?? ''), { ...writeOpts(ctx, written), backup: false });
    } catch (err) {
      ctx.log.warn('could not undo the deactivated store after a failed write', { reqId: ctx.reqId, err });
    }
  }

  const reactivate: Handler<'mailbox.reactivate'> = async (ctx, params) => {
    const address = params.address;
    const check = (state: MailState) => {
      if (state.active.has(address)) throw conflict('active');
      if (!state.deactivated.has(address)) throw notFound();
      if (findAlias(state.virtualFile, address)) throw conflict('alias');
    };
    const first = await loadState(ctx.shell);
    check(first);
    // 1. Its own line stayed in the quota file while it was deactivated; the plan protects
    //    it and the others from each other (rule 6).
    const config = await configForAdd(ctx, address, false);
    const clock = startClock(apply);
    const step = config?.enabled ? await quotaFirst(ctx, first, address, config.defaultBytes, new Map()) : null;
    // 2. The account line back; the deactivated store keeps its copy until the check passed.
    let change: { before: string | null; after: string };
    try {
      change = await withRetry(async () => {
        const state = await loadState(ctx.shell);
        check(state);
        const line = contentOf(state.deactivated.get(address)!);
        const positions = parsePositions(await readFile(ctx.shell, PATHS.deactivatedPositions));
        const next = serializeAccounts(reinsert(state.accountsFile, state.accountsText, line, positions[address]));
        await writeFileAtomic(ctx.shell, PATHS.accounts, next, writeOpts(ctx, state.accountsText));
        return { before: state.accountsText, after: next };
      });
    } catch (err) {
      return afterFailedAccountWrite(ctx, clock, step, address, err);
    }
    await applied(ctx, apply, change.before, change.after, clock.forward);
    // On an undo the deactivated store still holds the line: the mailbox stays deactivated.
    if (step) await checkAdded(ctx, clock, step, address);
    await removeFromStore(ctx, address);
    return activeInfo(ctx, address);
  };

  /** After the line is live again in the accounts file. A failure leaves a stale copy, which is harmless. */
  async function removeFromStore(ctx: TaskContext, address: string): Promise<void> {
    try {
      await withRetry(async () => {
        const text = await readFile(ctx.shell, PATHS.deactivated);
        let store = parseAccounts(text ?? '');
        if (!findAccount(store, address)) return;
        while (findAccount(store, address)) store = without(store, address).file;
        await writeFileAtomic(ctx.shell, PATHS.deactivated, serializeAccounts(store), writeOpts(ctx, text));
      });
    } catch (err) {
      ctx.log.warn('could not remove the line from the deactivated store', { reqId: ctx.reqId, err });
    }
    await updatePositions(ctx, (p) => {
      delete p[address];
    });
  }

  const remove: Handler<'mailbox.delete'> = async (ctx, params) => {
    const address = params.address;
    const now = ctx.now();
    const id = newTrashId(now);
    const dir = maildirOf(address);

    const first = await loadState(ctx.shell);
    if (!first.active.has(address) && !first.deactivated.has(address)) throw notFound();
    const hasDir = await isDirectory(ctx.shell, dir);
    const own = ownLimit(await loadQuotaFile(ctx.shell), address);
    const entry: TrashEntry = {
      id,
      address,
      deletedAt: now.toISOString(),
      purgeAt: purgeAtFor(now, ctx.config.trashRetentionDays).toISOString(),
      sizeBytes: hasDir ? await sizeOf(ctx.shell, dir) : null,
      // A line `address:0` (no limit of its own) is null in the trash item, like none; the
      // internal ownNoLimit keeps it apart for restore.
      quotaBytes: typeof own === 'number' ? own : null,
      ...(own === null ? { ownNoLimit: true as const } : {}),
    };

    // 1. The trash index learns about the item before anything is removed.
    const clock = startClock(apply);
    await ensurePrivateDir(ctx.shell, PATHS.stateDir);
    await withRetry(async () => {
      const { text, raw } = await readTrashIndex(ctx.shell);
      await writeFileAtomic(ctx.shell, PATHS.trashIndex, serializeTrashIndex([...raw, entry]), writeOpts(ctx, text));
    });

    // 2. The account line goes (from wherever it is now).
    let change: { file: string; before: string | null; after: string } | null;
    try {
      change = await withRetry(async () => {
        const state = await loadState(ctx.shell);
        if (state.active.has(address)) {
          const after = serializeAccounts(without(state.accountsFile, address).file);
          await writeFileAtomic(ctx.shell, PATHS.accounts, after, writeOpts(ctx, state.accountsText));
          return { file: PATHS.accounts, before: state.accountsText, after };
        }
        if (state.deactivated.has(address)) {
          let store = state.deactivatedFile;
          while (findAccount(store, address)) store = without(store, address).file;
          const after = serializeAccounts(store);
          await writeFileAtomic(ctx.shell, PATHS.deactivated, after, writeOpts(ctx, state.deactivatedText));
          return { file: PATHS.deactivated, before: state.deactivatedText, after };
        }
        return null;
      });
    } catch (err) {
      await dropTrashEntry(ctx, id);
      throw err;
    }
    if (change === null) {
      await dropTrashEntry(ctx, id);
      throw notFound();
    }
    if (change.file === PATHS.accounts) {
      await applied(ctx, apply, change.before, change.after, clock.forward);
      await kick(ctx, address);
    } else {
      await updatePositions(ctx, (p) => {
        delete p[address];
      });
    }
    // 2b. Its quota line goes (after the account, so the mailbox never runs without its limit).
    await removeQuotaLine(ctx, clock, address);

    // 3. The mail directory moves into the trash (same file system: a rename).
    if (hasDir && (await isDirectory(ctx.shell, dir))) {
      const target = trashDirOf(id);
      await ensurePrivateDir(ctx.shell, PATHS.trashDir);
      await ensurePrivateDir(ctx.shell, target);
      const mv = await ctx.shell.exec(['mv', '-T', '--', dir, `${target}/maildir`]);
      if (mv.exitCode !== 0) {
        ctx.log.error('mailbox deleted, but its mail directory could not be moved to the trash', { reqId: ctx.reqId, target: address, id });
        throw new TaskError('COMMAND_FAILED', 'The mailbox is deleted, but its mail directory could not be moved to the trash; it is still in place', { applied: 'unknown' });
      }
    }
    return toItem(entry);
  };

  /**
   * Best effort: a line without an account has no effect, and a new mailbox of the same
   * address replaces it. Removing lines can never hand a mailbox another's limit, so there
   * is no read-back; the plan still drops protective lines nobody needs any more.
   */
  async function removeQuotaLine(ctx: TaskContext, clock: TaskClock, address: string): Promise<void> {
    try {
      const config = await readQuotaConfig(ctx.shell);
      if (!config.enabled) return;
      const written = await withRetry(async () => {
        const [state, qs] = await Promise.all([loadState(ctx.shell), loadQuotaFile(ctx.shell)]);
        return commitQuota(ctx, qs, planChange(qs, [...state.active.keys()], config.defaultBytes, new Map([[address, null]])));
      });
      await quotaApplied(ctx, apply, clock, written);
    } catch (err) {
      ctx.log.warn('the quota line of the deleted mailbox could not be removed; without an account it has no effect', { reqId: ctx.reqId, err });
    }
  }

  async function dropTrashEntry(ctx: TaskContext, id: string): Promise<void> {
    try {
      await withRetry(async () => {
        const { text, raw } = await readTrashIndex(ctx.shell);
        const keep = raw.filter((e) => !(isEntry(e) && e.id === id));
        if (keep.length === raw.length) return;
        await writeFileAtomic(ctx.shell, PATHS.trashIndex, serializeTrashIndex(keep), writeOpts(ctx, text));
      });
    } catch (err) {
      ctx.log.warn('could not remove a trash index entry', { reqId: ctx.reqId, id, err });
    }
  }

  const restore: Handler<'mailbox.restore'> = async (ctx, params) => {
    const { index } = await readTrashIndex(ctx.shell);
    const entry = index.items.find((e) => e.id === params.trashId);
    if (!entry) throw notFound('No such trash item');
    const address = entry.address;
    const hash = hashPassword(params.password);
    const dir = maildirOf(address);
    const stored = `${trashDirOf(entry.id)}/maildir`;

    const state = await loadState(ctx.shell);
    checkFree(state, address);
    const hasStored = await isDirectory(ctx.shell, stored);
    if (hasStored && (await pathExists(ctx.shell, dir))) throw conflict('maildir');
    if (!hasStored && (await isDirectory(ctx.shell, dir)) && (await hasMail(ctx.shell, dir))) throw conflict('maildir');
    // Its own line as it was: a number, `0` for an explicit "no limit", or none.
    const own: Limit = entry.quotaBytes ?? (entry.ownNoLimit === true ? 0 : null);
    const config = await configForAdd(ctx, address, own !== null);
    const clock = startClock(apply);

    // 1. The mail directory goes back first; the image then finds it when it sets up the account.
    if (hasStored) {
      await ensureDomainDir(ctx, dir.slice(0, dir.lastIndexOf('/')));
      const mv = await ctx.shell.exec(['mv', '-T', '--', stored, dir]);
      if (mv.exitCode !== 0) throw new TaskError('COMMAND_FAILED', 'Could not move the mail directory back from the trash', { applied: 'no' });
    }
    const moveBack = async () => {
      if (!hasStored) return;
      try {
        await ctx.shell.exec(['mv', '-T', '--', dir, stored]);
      } catch (err) {
        ctx.log.warn('could not move the mail directory back into the trash', { reqId: ctx.reqId, err });
      }
    };

    // 2. The quota of its own from the trash item (no budget, server admins only), and the
    //    plan with the mailbox counted (rule 6).
    let step: QuotaStep | null = null;
    try {
      if (config?.enabled) step = await quotaFirst(ctx, state, address, config.defaultBytes, new Map([[address, own]]));
    } catch (err) {
      await moveBack();
      throw err;
    }

    // 3. The account line, with a new password.
    let change: { before: string | null; after: string };
    try {
      change = await withRetry(async () => {
        const now = await loadState(ctx.shell);
        checkFree(now, address);
        const after = serializeAccounts(withAppended(now.accountsFile, `${address}|${hash}`));
        await writeFileAtomic(ctx.shell, PATHS.accounts, after, writeOpts(ctx, now.accountsText));
        return { before: now.accountsText, after };
      });
    } catch (err) {
      // The mail directory goes back into the trash only with the account verifiably out.
      return afterFailedAccountWrite(ctx, clock, step, address, err, moveBack);
    }
    await applied(ctx, apply, change.before, change.after, clock.forward);
    // On an undo the mail directory goes back into the trash once the account line is out.
    if (step) await checkAdded(ctx, clock, step, address, moveBack);

    // 4. The trash item is gone.
    await dropTrashEntry(ctx, entry.id);
    try {
      await ctx.shell.exec(['rm', '-rf', '--', trashDirOf(entry.id)]);
    } catch (err) {
      ctx.log.warn('could not remove the empty trash directory', { reqId: ctx.reqId, err });
    }
    return activeInfo(ctx, address);
  };

  function checkFree(state: MailState, address: string): void {
    if (state.active.has(address)) throw conflict('mailbox');
    if (state.deactivated.has(address)) throw conflict('deactivated');
    if (findAlias(state.virtualFile, address)) throw conflict('alias');
  }

  /** The domain directory, owned like /var/mail, when it does not exist yet. */
  async function ensureDomainDir(ctx: TaskContext, domainDir: string): Promise<void> {
    if (await isDirectory(ctx.shell, domainDir)) return;
    const mk = await ctx.shell.exec(['mkdir', '-m', '2755', '--', domainDir]);
    if (mk.exitCode !== 0) throw new TaskError('COMMAND_FAILED', 'Could not create the domain mail directory', { applied: 'no' });
    await ctx.shell.exec(['chown', `--reference=${PATHS.mailDir}`, '--', domainDir]);
  }

  const trashList: Handler<'trash.list'> = async (ctx, params) => {
    const { index } = await readTrashIndex(ctx.shell);
    const items: TrashItem[] = index.items
      .map(toItem)
      .filter((i) => domainVisibleTo(ctx.actor, i.domain) && (params.domain === undefined || i.domain === params.domain));
    return items.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : a.deletedAt > b.deletedAt ? -1 : 0));
  };

  return {
    'mailbox.create': create,
    'mailbox.setPassword': setPassword,
    'mailbox.setQuota': setQuota,
    'mailbox.deactivate': deactivate,
    'mailbox.reactivate': reactivate,
    'mailbox.delete': remove,
    'mailbox.restore': restore,
    'trash.list': trashList,
  };
}

