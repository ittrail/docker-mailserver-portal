/**
 * Self-service without an account: forgot password, reset over a link,
 * sign-in with the mailbox password, change password, recovery address. The rules live
 * here and are tested without HTTP; the pages only parse and render.
 */
import { isSafeAddress, normalize, type MailboxActor } from '@mailadmin/contract';
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import type { Logger } from '../log.js';
import type { SessionStore } from '../http/session.js';
import type { Outbox } from '../mail/outbox.js';
import type { RecoveryChannel } from '../mail/channel.js';
import type { Background } from '../jobs/background.js';
import { certainlyNotApplied, WorkerCallError, type Worker, type WorkerErrorCode } from '../worker/client.js';
import { SYSTEM_ACTOR } from '../auth/actor.js';
import { allow, clientKey, release } from '../policy/ratelimit.js';
import { consumeLink, issueLink, openLinks, peekLink, restoreLink, revokeLinks, type LinkKind } from '../policy/links.js';
import { checkNewPassword } from '../policy/password.js';
import { setRecoveryContact, verifiedRecoveryContact } from '../db/recovery.js';
import { passwordChangedMail, recoveryChangedMail, recoveryConfirmMail, resetLinkMail, type ChangeWay } from '../mail/templates.js';
import { audit } from '../db/audit.js';
import { maskAddress } from '../policy/mask.js';
import { recoveryBlocked } from '../auth/mailbox-signin.js';

export interface SelfDeps {
  config: Config;
  db: Db;
  worker: Worker;
  log: Logger;
  sessions: SessionStore;
  outbox: Outbox;
  channel: RecoveryChannel;
  background: Background;
}

/** Kept here for the pages and flows that import it from the self-service flows. */
export { maskAddress };

const PASSWORD_LINKS: LinkKind[] = ['reset', 'admin_set'];

function mailboxActor(address: string, ip: string): MailboxActor {
  return { kind: 'mailbox', id: address, ip };
}

/* ------------------------------------------------------------------ forgot */

/** `blocked` (since 0.3.0): the address is released for the admin sign-in with its mailbox password. */
export type ResetRequestOutcome = 'sent' | 'invalid' | 'limited' | 'unknown' | 'inactive' | 'no_recovery' | 'blocked' | 'error';

/**
 * Runs after the response has gone out: rate limits, lookup, link, mail. The outcome is
 * for the audit trail and tests; the person never sees it.
 */
export async function requestReset(d: SelfDeps, raw: string, ip: string, now: Date, reqId: string): Promise<ResetRequestOutcome> {
  const { config, db } = d;
  const address = normalize(raw);
  if (!isSafeAddress(address)) return 'invalid';
  const record = (outcome: ResetRequestOutcome) => {
    audit(db, now, { actor: address, role: 'anonymous', ip, action: 'mailbox.reset_request', target: address, outcome: outcome === 'sent' ? 'ok' : 'not_sent', detail: outcome });
    return outcome;
  };
  if (!allow(db, 'link-ip', clientKey(ip), config.rlLinkPerIp, config.rlLinkWindowSeconds, now)) return record('limited');
  if (!allow(db, 'link-addr', address, config.rlLinkPerAddress, config.rlLinkWindowSeconds, now)) return record('limited');
  // while released, the password of this mailbox opens the administration: no link goes out
  if (recoveryBlocked(db, config, address)) return record('blocked');
  let status: string;
  try {
    status = (await d.worker.call('mailbox.get', SYSTEM_ACTOR, { address }, reqId)).status;
  } catch (err) {
    if (err instanceof WorkerCallError && err.code === 'NOT_FOUND') return record('unknown');
    d.log.warn('reset request: lookup failed', { reqId, errorCode: err instanceof WorkerCallError ? err.code : 'unknown' });
    return record('error');
  }
  if (status !== 'active') return record('inactive');
  const contact = verifiedRecoveryContact(db, address);
  if (!contact) return record('no_recovery');
  const token = issueLink(db, 'reset', address, config.resetLinkTtlSeconds, now);
  // handed to the outbox: a mail that is finally lost leaves its own `mail.failed` entry
  d.channel.send(contact.value, resetLinkMail(config, { mailbox: address, token }), { kind: 'reset_link', about: address });
  return record('sent');
}

/* ------------------------------------------------------------------ after a change */

/** Every open link and every other mailbox session ends; notices to the mailbox and its recovery address. */
export function afterPasswordChange(d: SelfDeps, mailbox: string, how: ChangeWay, now: Date, keepSessionIdHash?: string): void {
  revokeLinks(d.db, mailbox);
  d.sessions.destroyMailboxSessions(mailbox, keepSessionIdHash);
  const mail = passwordChangedMail(d.config, { mailbox, when: now, how });
  d.outbox.send({ kind: 'password_notice', about: mailbox, to: mailbox, toRecovery: false, ...mail });
  const contact = verifiedRecoveryContact(d.db, mailbox);
  if (contact) d.channel.send(contact.value, mail, { kind: 'password_notice', about: mailbox });
}

/* ------------------------------------------------------------------ setting a password */

export type PolicyReason = 'shape' | 'is_address' | 'common' | 'mismatch';

export type PasswordOutcome =
  | { kind: 'done'; mailbox: string }
  | { kind: 'invalid' }
  | { kind: 'policy'; reason: PolicyReason; mailbox: string }
  /** Certainly not changed; a link was made usable again. */
  | { kind: 'failed'; code: WorkerErrorCode; mailbox: string }
  /** May or may not have been changed. */
  | { kind: 'unknown'; mailbox: string };

function policy(password: string, again: string, mailbox: string): PolicyReason | null {
  if (password !== again) return 'mismatch';
  const p = checkNewPassword(password, mailbox);
  return p.ok ? null : p.reason;
}

/** Reset over a `reset` or `admin_set` link: policy, then consume, then the worker. */
export async function resetWithLink(d: SelfDeps, token: string, password: string, again: string, ip: string, now: Date, reqId: string): Promise<PasswordOutcome> {
  const { db } = d;
  const seen = peekLink(db, PASSWORD_LINKS, token, now);
  if (!seen) return { kind: 'invalid' };
  // no link sets the password of a mailbox released for the admin sign-in (a
  // link mailed before the release, or under 0.2.0): the page of a link no longer valid
  if (recoveryBlocked(db, d.config, seen.mailbox)) {
    const used = consumeLink(db, PASSWORD_LINKS, token, now);
    if (used) audit(db, now, { actor: used.mailbox, role: 'mailbox', ip, action: 'mailbox.password_reset', target: used.mailbox, outcome: 'refused', detail: 'blocked' });
    return { kind: 'invalid' };
  }
  const reason = policy(password, again, seen.mailbox);
  if (reason) return { kind: 'policy', reason, mailbox: seen.mailbox };
  const link = consumeLink(db, PASSWORD_LINKS, token, now);
  if (!link) return { kind: 'invalid' };
  const mailbox = link.mailbox;
  const record = (outcome: string, detail?: string) =>
    audit(db, now, { actor: mailbox, role: 'mailbox', ip, action: 'mailbox.password_reset', target: mailbox, outcome, detail: detail ?? link.kind });
  try {
    await d.worker.call('mailbox.setPassword', mailboxActor(mailbox, ip), { address: mailbox, password }, reqId);
  } catch (err) {
    if (!(err instanceof WorkerCallError)) throw err;
    if (err.code === 'NOT_FOUND' || err.code === 'CONFLICT') {
      record('failed', err.code);
      return { kind: 'invalid' };
    }
    if (certainlyNotApplied(err)) {
      restoreLink(db, token, now);
      record('failed', err.code);
      return { kind: 'failed', code: err.code, mailbox };
    }
    record('unknown', err.code);
    return { kind: 'unknown', mailbox };
  }
  record('ok');
  afterPasswordChange(d, mailbox, link.kind === 'admin_set' ? 'admin_link' : 'reset', now);
  return { kind: 'done', mailbox };
}

/** In a mailbox session: new password twice; the current session survives. */
export async function changeOwnPassword(
  d: SelfDeps,
  mailbox: string,
  sessionIdHash: string,
  password: string,
  again: string,
  ip: string,
  now: Date,
  reqId: string,
): Promise<PasswordOutcome> {
  const reason = policy(password, again, mailbox);
  if (reason) return { kind: 'policy', reason, mailbox };
  const record = (outcome: string, detail?: string) =>
    audit(d.db, now, { actor: mailbox, role: 'mailbox', ip, action: 'mailbox.password_change', target: mailbox, outcome, detail: detail ?? null });
  try {
    await d.worker.call('mailbox.setPassword', mailboxActor(mailbox, ip), { address: mailbox, password }, reqId);
  } catch (err) {
    if (!(err instanceof WorkerCallError)) throw err;
    if (certainlyNotApplied(err)) {
      record('failed', err.code);
      return { kind: 'failed', code: err.code, mailbox };
    }
    record('unknown', err.code);
    return { kind: 'unknown', mailbox };
  }
  record('ok');
  afterPasswordChange(d, mailbox, 'self', now, sessionIdHash);
  return { kind: 'done', mailbox };
}

/* ------------------------------------------------------------------ mailbox sign-in */

export type LoginOutcome = { ok: true; address: string } | { ok: false; reason: 'failed' } | { ok: false; reason: 'unavailable'; code: WorkerErrorCode };

/** Which form asks: the mailbox's own sign-in, or the admin sign-in with the mailbox password (since 0.3.0). */
export type PasswordPurpose = 'mailbox' | 'admin';

/**
 * The password check of both sign-in forms: both rate limits first, then
 * the worker. Wrong password, unknown address, deactivated mailbox and "over the limit"
 * are one outcome. Only wrong attempts count: a correct password takes its hits back. The
 * limits are the same buckets for both forms, since the same secret is guessed.
 * Failures are audited here: `mailbox.login`, or `admin.signin` with `mailbox:<reason>`.
 * A right password for the admin form is audited by the caller, which still checks role
 * and release.
 */
export async function mailboxLogin(
  d: SelfDeps,
  raw: string,
  password: string,
  ip: string,
  now: Date,
  reqId: string,
  purpose: PasswordPurpose = 'mailbox',
): Promise<LoginOutcome> {
  const { config, db } = d;
  const address = normalize(raw);
  const target = isSafeAddress(address) ? address : '';
  const record = (outcome: string, detail?: string) =>
    purpose === 'mailbox'
      ? audit(db, now, { actor: target, role: 'mailbox', ip, action: 'mailbox.login', target, outcome, detail: detail ?? null })
      : audit(db, now, { actor: target, role: 'none', ip, action: 'admin.signin', target, outcome, detail: `mailbox:${detail ?? 'password'}` });
  if (!allow(db, 'pw-ip', clientKey(ip), config.rlPasswordPerIp, config.rlPasswordWindowSeconds, now)) {
    record('refused', 'limit_ip');
    return { ok: false, reason: 'failed' };
  }
  if (!allow(db, 'pw-addr', address, config.rlPasswordPerAddress, config.rlPasswordWindowSeconds, now)) {
    record('refused', 'limit_address');
    return { ok: false, reason: 'failed' };
  }
  if (!target || password.length === 0 || password.length > 1024) {
    record('failed', 'malformed');
    return { ok: false, reason: 'failed' };
  }
  try {
    const r = await d.worker.call('mailbox.verifyPassword', mailboxActor(address, ip), { address, password }, reqId);
    if (r.valid) {
      release(db, 'pw-addr', address);
      release(db, 'pw-ip', clientKey(ip));
      if (purpose === 'mailbox') record('ok');
      return { ok: true, address };
    }
    record('failed');
    return { ok: false, reason: 'failed' };
  } catch (err) {
    release(db, 'pw-addr', address);
    release(db, 'pw-ip', clientKey(ip));
    const code: WorkerErrorCode = err instanceof WorkerCallError ? err.code : 'INTERNAL';
    d.log.warn('mailbox login: worker failed', { reqId, code });
    record('error', code);
    return { ok: false, reason: 'unavailable', code };
  }
}

/* ------------------------------------------------------------------ recovery address */

export interface RecoveryView {
  current: string | null;
  pending: { address: string; expiresAt: string } | null;
}

export function recoveryView(db: Db, mailbox: string, now: Date): RecoveryView {
  const contact = verifiedRecoveryContact(db, mailbox);
  const pending = openLinks(db, mailbox, 'recovery_confirm', now)[0];
  return {
    current: contact ? contact.value : null,
    pending: pending?.data.address ? { address: pending.data.address, expiresAt: pending.expiresAt } : null,
  };
}

export type ProposeOutcome = { ok: true; address: string } | { ok: false; reason: 'invalid' | 'self' | 'limited' | 'blocked' };

/**
 * The owner names a new address; it counts only after the confirmation POST. Not while
 * the mailbox is released for the admin sign-in: `blocked`.
 */
export function proposeRecovery(d: SelfDeps, mailbox: string, raw: string, ip: string, now: Date): ProposeOutcome {
  const { config, db } = d;
  if (recoveryBlocked(db, config, mailbox)) return { ok: false, reason: 'blocked' };
  const address = normalize(raw);
  if (!isSafeAddress(address)) return { ok: false, reason: 'invalid' };
  if (address === normalize(mailbox)) return { ok: false, reason: 'self' };
  if (!allow(db, 'recovery-mailbox', mailbox, config.rlLinkPerAddress, config.rlLinkWindowSeconds, now)) return { ok: false, reason: 'limited' };
  revokeLinks(db, mailbox, { kinds: ['recovery_confirm'] });
  const token = issueLink(db, 'recovery_confirm', mailbox, config.recoveryConfirmTtlSeconds, now, { address });
  d.channel.send(address, recoveryConfirmMail(config, { mailbox, token }), { kind: 'recovery_confirm', about: mailbox });
  const notice = recoveryChangedMail(config, { mailbox, masked: maskAddress(address), by: 'owner_pending' });
  d.outbox.send({ kind: 'recovery_notice', about: mailbox, to: mailbox, toRecovery: false, ...notice });
  audit(db, now, { actor: mailbox, role: 'mailbox', ip, action: 'mailbox.recovery_propose', target: mailbox, outcome: 'ok', detail: maskAddress(address) });
  return { ok: true, address };
}

/** The confirmation POST: the link is used once and the address becomes the recovery contact. */
export function confirmRecovery(d: SelfDeps, token: string, ip: string, now: Date): { mailbox: string; address: string } | null {
  const link = consumeLink(d.db, 'recovery_confirm', token, now);
  const address = link?.data.address;
  if (!link || !address) return null;
  // a link left from before the release (it revokes them; this is the net under that)
  if (recoveryBlocked(d.db, d.config, link.mailbox)) return null;
  setRecoveryContact(d.db, { mailbox: link.mailbox, value: address, verifiedAt: now, setBy: 'owner' }, now);
  const notice = recoveryChangedMail(d.config, { mailbox: link.mailbox, masked: maskAddress(address), by: 'owner_confirmed' });
  d.outbox.send({ kind: 'recovery_notice', about: link.mailbox, to: link.mailbox, toRecovery: false, ...notice });
  audit(d.db, now, { actor: link.mailbox, role: 'mailbox', ip, action: 'mailbox.recovery_confirm', target: link.mailbox, outcome: 'ok', detail: maskAddress(address) });
  return { mailbox: link.mailbox, address };
}
