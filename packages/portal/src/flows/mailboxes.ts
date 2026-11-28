/**
 * Mailboxes as admins see them: list, create, password, link, recovery
 * address, deactivate, reactivate, delete, restore, and the switch between "receives its
 * own mail" and "send-only" in a catch-all domain (docs/dms-notes.md F5).
 */
import { randomBytes } from 'node:crypto';
import { domainOf, isCatchAll, isNewAddress, isSafeAddress, normalize, type AliasInfo, type MailboxInfo, type TrashItem } from '@mailadmin/contract';
import { getDomain } from '../db/domains.js';
import { getBudget } from '../db/storage.js';
import { isSizeUnit, parseSize } from '../views/size.js';
import { WorkerCallError } from '../worker/client.js';
import { mailboxesWithRecovery, setRecoveryContact, verifiedRecoveryContact } from '../db/recovery.js';
import { deleteMailboxData } from '../db/mailbox-data.js';
import { issueLink, revokeLinks } from '../policy/links.js';
import { recoveryBlocked } from '../auth/mailbox-signin.js';
import { checkNewPassword } from '../policy/password.js';
import { adminLinkMail, recoveryChangedMail } from '../mail/templates.js';
import { protectedAddresses } from '../auth/principal.js';
import { afterPasswordChange, maskAddress } from './selfservice.js';
import { assertScope, audited, FlowError, type AdminWho, type FlowDeps } from './common.js';

/* ------------------------------------------------------------------ where mail goes */

export type Delivery =
  | { kind: 'own' }
  | { kind: 'own_and_forward'; targets: string[] }
  | { kind: 'forward_only'; targets: string[] }
  | { kind: 'catch_all'; targets: string[] };

export function catchAllOf(aliases: AliasInfo[]): string[] | null {
  return aliases.find((a) => isCatchAll(a.alias))?.targets ?? null;
}

/**
 * Where mail to a mailbox ends up. A line of its own decides; without one, a catch-all
 * of the domain takes the mail (Postfix applies `@domain` to every address without its
 * own line, mailbox or not) unless the mailbox is the catch-all's target itself.
 */
export function deliveryOf(address: string, aliases: AliasInfo[]): Delivery {
  const own = aliases.find((a) => a.alias === address);
  if (own) {
    const others = own.targets.filter((t) => t !== address);
    if (own.targets.includes(address)) return others.length ? { kind: 'own_and_forward', targets: others } : { kind: 'own' };
    return { kind: 'forward_only', targets: own.targets };
  }
  const catchAll = catchAllOf(aliases);
  if (catchAll && !catchAll.includes(address)) return { kind: 'catch_all', targets: catchAll };
  return { kind: 'own' };
}

/**
 * Where mail to the mailbox goes instead of the mailbox itself, or null when it arrives
 * there: the worker's `redirectedTo` (contract 1.1.0, docs/dms-notes.md F5); for an older
 * worker the same rule over the domain's aliases.
 */
export function redirectedOf(info: MailboxInfo, domainAliases: AliasInfo[]): string[] | null {
  if (info.redirectedTo !== undefined) return info.redirectedTo;
  const d = deliveryOf(info.address, domainAliases);
  return d.kind === 'catch_all' || d.kind === 'forward_only' ? d.targets : null;
}

/** Whether the address has an alias line of its own (not the catch-all). */
export function hasOwnLine(address: string, aliases: AliasInfo[]): boolean {
  return aliases.some((a) => a.alias === address);
}

/**
 * The mailboxes that are send-only under a catch-all with these targets: every one
 * without a line of its own that is not a target itself. With `targets` null: the ones
 * a new catch-all would make send-only.
 */
export function sendOnlyUnder(addresses: string[], domainAliases: AliasInfo[], targets: string[] | null): string[] {
  return addresses.filter((x) => !hasOwnLine(x, domainAliases) && !(targets ?? []).includes(x));
}

/**
 * How a mailbox receives mail. In a catch-all domain both "receives its own
 * mail" (an identity line `x x`) and "send-only" (no line; incoming mail goes to the
 * catch-all target) are normal and wanted. Only a line of its own that leaves the
 * mailbox out is a warning.
 */
export type Reception =
  | { kind: 'own' }
  /** Receives through its identity line in a catch-all domain; may switch to send-only. */
  | { kind: 'own_line'; catchAll: string[] }
  | { kind: 'copy'; targets: string[] }
  | { kind: 'send_only'; targets: string[] }
  | { kind: 'forward_only'; targets: string[] };

export function receptionOf(info: MailboxInfo, domainAliases: AliasInfo[]): Reception {
  const own = domainAliases.find((a) => a.alias === info.address);
  const redirected = redirectedOf(info, domainAliases);
  if (redirected) return own ? { kind: 'forward_only', targets: redirected } : { kind: 'send_only', targets: redirected };
  if (!own) return { kind: 'own' };
  const others = own.targets.filter((t) => t !== info.address);
  if (others.length) return { kind: 'copy', targets: others };
  const catchAll = catchAllOf(domainAliases);
  return catchAll && !catchAll.includes(info.address) ? { kind: 'own_line', catchAll } : { kind: 'own' };
}

/* ------------------------------------------------------------------ list */

export interface MailboxRow extends MailboxInfo {
  hasRecovery: boolean;
  isProtected: boolean;
  reception: Reception;
}

export interface DomainMailboxes {
  rows: MailboxRow[];
  aliases: AliasInfo[];
  catchAll: string[] | null;
  /** Send-only mailboxes under the catch-all (empty without one). */
  sendOnly: string[];
  limit: number | null;
}

export async function listMailboxes(d: FlowDeps, who: AdminWho, domain: string): Promise<DomainMailboxes> {
  const [boxes, aliases] = await Promise.all([
    d.worker.call('mailboxes.list', who.actor, { domain }, who.reqId),
    d.worker.call('aliases.list', who.actor, { domain }, who.reqId),
  ]);
  const recovery = mailboxesWithRecovery(d.db, boxes.map((b) => b.address));
  const prot = new Set(protectedAddresses(d.db, [domain], d.config.bootstrapAddresses));
  const rows = [...boxes]
    .sort((a, b) => a.address.localeCompare(b.address))
    .map((b) => ({
      ...b,
      hasRecovery: recovery.has(b.address),
      isProtected: prot.has(b.address),
      reception: receptionOf(b, aliases),
    }));
  const catchAll = catchAllOf(aliases);
  const sendOnly = catchAll ? rows.filter((r) => r.reception.kind === 'send_only').map((r) => r.address) : [];
  return { rows, aliases, catchAll, sendOnly, limit: getDomain(d.db, domain)?.mailboxLimit ?? null };
}

/** Whether an address belongs to an admin of the portal or is a bootstrap address (the "protected" mark). */
export function isProtectedAddress(db: FlowDeps['db'], bootstrap: readonly string[], address: string): boolean {
  return protectedAddresses(db, [domainOf(address)], bootstrap).includes(address);
}

/** Whether this admin may change this address (protected addresses). */
export function mayChange(who: AdminWho, address: string): boolean {
  return who.actor.kind === 'server_admin' || !who.actor.protectedAddresses.includes(address);
}

/* ------------------------------------------------------------------ create */

export type CreateMode = 'password' | 'link';

export interface CreateInput {
  local: string;
  mode: CreateMode;
  password: string;
  password2: string;
  /**
   * Required in a domain with a catch-all, with nothing preselected:
   * `own` adds the identity line after the create, `send_only` leaves it out.
   * Ignored in a domain without a catch-all.
   */
  delivery: 'own' | 'send_only' | null;
  /** Since 0.3.0: a quota of its own for the new mailbox, in bytes (whole MiB); none when absent. */
  quotaBytes?: number;
  /** Since 0.3.0: the same as typed into the form; an empty size means none. Wins over `quotaBytes`. */
  size?: SizeInput;
}

/* ------------------------------------------------------------------ quota (contract 1.3.0) */

/** A size as a form sends it: the number as typed and the unit. */
export interface SizeInput {
  text: string;
  unit: string;
}

/** The size of a form in bytes, or the field's refusal (`size_<reason>`, `size_unit`). */
export function sizeOf(input: SizeInput): number {
  if (!isSizeUnit(input.unit)) throw new FlowError(400, 'size_unit', 'unit');
  const r = parseSize(input.text, input.unit);
  if (!r.ok) throw new FlowError(400, `size_${r.reason}`, 'size');
  return r.bytes;
}

/** The refusals of quota rules 2 to 5 that the pages explain with their own words. */
export const QUOTA_CONFLICTS: ReadonlySet<string> = new Set(['budget', 'quota_required', 'usage', 'quota_off', 'deactivated']);

/** The kind of a quota refusal of the worker, or null for any other error. */
export function quotaConflictOf(err: unknown): string | null {
  if (!(err instanceof WorkerCallError) || err.code !== 'CONFLICT') return null;
  const kind = err.details?.conflict;
  return typeof kind === 'string' && QUOTA_CONFLICTS.has(kind) ? kind : null;
}

/** A domain whose limits add up to more than its budget: what a server admin is warned of. */
export interface OverBudget {
  assignedBytes: number;
  budgetBytes: number;
}

/**
 * After a server admin's change: the domain's limits against its budget (the
 * budget does not bind a server admin, who sees a warning). The sum is that of the limits
 * in force, the server's default counting for mailboxes without one of their own. A failed
 * read gives no warning rather than failing a change that was made.
 */
async function overBudgetOf(d: FlowDeps, who: AdminWho, domain: string): Promise<OverBudget | null> {
  if (who.role !== 'server_admin') return null;
  const budget = getBudget(d.db, domain)?.budgetBytes ?? null;
  if (budget === null) return null;
  try {
    const boxes = await d.worker.call('mailboxes.list', who.actor, { domain }, who.reqId);
    const assigned = boxes.reduce((sum, m) => sum + (m.quotaBytes ?? 0), 0);
    return assigned > budget ? { assignedBytes: assigned, budgetBytes: budget } : null;
  } catch (err) {
    if (err instanceof WorkerCallError) return null;
    throw err;
  }
}

export interface QuotaChange {
  /** The mailbox as the worker read it after the change (rule 7). */
  info: MailboxInfo;
  /** The limit in force before the change; null: none. */
  before: number | null;
  overBudget: OverBudget | null;
}

/** An audit value of a limit: bytes, or `none` for no limit. */
const limitValue = (v: number | null): string => (v === null ? 'none' : String(v));

/**
 * The detail of a failed quota change: the kind of a quota refusal; for a change that may
 * have been written `CODE:before>requested` (before `-` when it was not read).
 */
function quotaFailure(before: () => number | null | undefined, requested: () => number | null | undefined) {
  return (code: string, err: WorkerCallError): string | null => {
    const kind = quotaConflictOf(err);
    if (kind) return kind;
    const asked = requested();
    if ((code === 'WORKER_UNREACHABLE' || code === 'COMMAND_FAILED') && asked !== undefined) {
      const b = before();
      return `${code}:${b === undefined ? '-' : limitValue(b)}>${limitValue(asked)}`;
    }
    return null;
  };
}

async function changeQuota(d: FlowDeps, who: AdminWho, address: string, quotaBytes: number | null, seen: (before: number | null) => void): Promise<QuotaChange> {
  const domain = domainOf(address);
  const present = await d.worker.call('mailbox.get', who.actor, { address }, who.reqId);
  seen(present.quotaBytes);
  const info = await d.worker.call('mailbox.setQuota', who.actor, { address, quotaBytes, ...budgetField(d, who, domain) }, who.reqId);
  return { info, before: present.quotaBytes, overBudget: await overBudgetOf(d, who, domain) };
}

/** Set a quota of its own. The scope rule first: a protected address is refused before anything else. */
export async function setQuota(d: FlowDeps, who: AdminWho, address: string, size: SizeInput): Promise<QuotaChange> {
  let before: number | null | undefined;
  let requested: number | undefined;
  return audited(
    d,
    who,
    'mailbox.quota_set',
    address,
    async () => {
      assertScope(who, 'mailbox.setQuota', { address });
      requested = sizeOf(size);
      return changeQuota(d, who, address, requested, (b) => (before = b));
    },
    { detail: (r) => `${limitValue(r.before)}>${limitValue(r.info.quotaBytes)}`, failureDetail: quotaFailure(() => before, () => requested) },
  );
}

/** Remove the mailbox's own quota: the server's default applies again. */
export async function removeQuota(d: FlowDeps, who: AdminWho, address: string): Promise<QuotaChange> {
  let before: number | null | undefined;
  return audited(
    d,
    who,
    'mailbox.quota_remove',
    address,
    async () => {
      assertScope(who, 'mailbox.setQuota', { address });
      return changeQuota(d, who, address, null, (b) => (before = b));
    },
    { detail: (r) => `${limitValue(r.before)}>${limitValue(r.info.quotaBytes)}`, failureDetail: quotaFailure(() => before, () => null) },
  );
}

/**
 * Contract 1.3.0, quota rule 2: what a quota task carries about the domain's budget. A
 * domain admin's request carries the budget or null; a server admin's carries nothing.
 */
export function budgetField(d: FlowDeps, who: AdminWho, domain: string): { budgetBytes?: number | null } {
  return who.role === 'domain_admin' ? { budgetBytes: getBudget(d.db, domain)?.budgetBytes ?? null } : {};
}

/**
 * How the new mailbox receives mail: as it always would (no catch-all), its own mail
 * (identity line written), send-only as chosen, or send-only for now because writing the
 * identity line failed after the create.
 */
export type ReceptionAfterCreate = 'normal' | 'own' | 'send_only' | 'send_only_failed';

export interface Created {
  info: MailboxInfo;
  token?: string;
  reception: ReceptionAfterCreate;
  /** Where incoming mail goes while the mailbox is send-only. */
  incomingTo: string[] | null;
  /** A server admin's create that took the domain over its budget. */
  overBudget: OverBudget | null;
}

function checkPolicy(password: string, again: string, address: string): void {
  if (password !== again) throw new FlowError(400, 'mismatch', 'password');
  const p = checkNewPassword(password, address);
  if (!p.ok) throw new FlowError(400, p.reason, 'password');
}

export async function createMailbox(d: FlowDeps, who: AdminWho, domain: string, input: CreateInput): Promise<Created> {
  const local = normalize(input.local);
  const address = `${local}@${domain}`;
  const created = await audited(
    d,
    who,
    'mailbox.create',
    address,
    async () => {
      if (!local || !isNewAddress(address)) throw new FlowError(400, 'local', 'local');
      if (input.mode === 'password') checkPolicy(input.password, input.password2, address);
      const quotaBytes = input.size ? (input.size.text.trim() === '' ? undefined : sizeOf(input.size)) : input.quotaBytes;
      assertScope(who, 'mailbox.create', { address });
      if (input.delivery === null) {
        const aliases = await d.worker.call('aliases.list', who.actor, { domain }, who.reqId);
        if (catchAllOf(aliases)) throw new FlowError(400, 'delivery', 'delivery');
      }
      if (who.role === 'domain_admin') {
        const limit = getDomain(d.db, domain)?.mailboxLimit ?? null;
        if (limit !== null) {
          const count = (await d.worker.call('mailboxes.list', who.actor, { domain }, who.reqId)).length;
          if (count >= limit) throw new FlowError(409, 'limit');
        }
      }
      const password = input.mode === 'password' ? input.password : randomBytes(32).toString('base64url');
      const quota = quotaBytes === undefined ? {} : { quotaBytes };
      const info = await d.worker.call('mailbox.create', who.actor, { address, password, ...quota, ...budgetField(d, who, domain) }, who.reqId);
      const token = input.mode === 'link' ? issueLink(d.db, 'admin_set', address, d.config.adminLinkTtlSeconds, who.now) : undefined;
      return { info, token };
    },
    { detail: () => input.mode, failureDetail: (_code, err) => quotaConflictOf(err) },
  );
  const overBudget = await overBudgetOf(d, who, domain);
  // The worker says where the new mailbox's mail goes (1.1.0): in a catch-all domain it
  // starts send-only. "Receives its own mail" is a second, separately audited call.
  const incomingTo = created.info.redirectedTo ?? null;
  if (!incomingTo) return { ...created, reception: 'normal', incomingTo: null, overBudget };
  if (input.delivery !== 'own') return { ...created, reception: 'send_only', incomingTo, overBudget };
  try {
    await makeReceiving(d, who, address);
    return { ...created, reception: 'own', incomingTo: null, overBudget };
  } catch {
    return { ...created, reception: 'send_only_failed', incomingTo, overBudget };
  }
}

/* ------------------------------------------------------------------ password, link, recovery */

export async function adminSetPassword(d: FlowDeps, who: AdminWho, address: string, password: string, again: string): Promise<void> {
  await audited(d, who, 'mailbox.password_set', address, async () => {
    assertScope(who, 'mailbox.setPassword', { address });
    checkPolicy(password, again, address);
    await d.worker.call('mailbox.setPassword', who.actor, { address, password }, who.reqId);
    afterPasswordChange(d, address, 'admin', who.now);
  });
}

/** A link to set the password, shown once; optionally also sent to the recovery address. */
export async function adminCreateLink(d: FlowDeps, who: AdminWho, address: string, send: boolean): Promise<{ token: string; sentTo: string | null }> {
  return audited(
    d,
    who,
    'mailbox.link_create',
    address,
    async () => {
      assertScope(who, 'mailbox.setPassword', { address });
      // no link sets the password of a mailbox released for the admin sign-in;
      // a server admin sets it directly
      if (recoveryBlocked(d.db, d.config, address)) throw new FlowError(409, 'blocked');
      const info = await d.worker.call('mailbox.get', who.actor, { address }, who.reqId);
      if (info.status !== 'active') throw new FlowError(409, 'deactivated');
      const token = issueLink(d.db, 'admin_set', address, d.config.adminLinkTtlSeconds, who.now);
      const contact = send ? verifiedRecoveryContact(d.db, address) : null;
      if (contact) {
        const mail = adminLinkMail(d.config, { mailbox: address, token });
        d.channel.send(contact.value, mail, { kind: 'admin_link', about: address });
      }
      return { token, sentTo: contact ? maskAddress(contact.value) : null };
    },
    { detail: (r) => (r.sentTo ? 'sent' : 'shown') },
  );
}

/**
 * An address an admin enters is active at once; the mailbox gets a notice. Not while the
 * mailbox is released for the admin sign-in: `blocked`.
 */
export async function adminSetRecovery(d: FlowDeps, who: AdminWho, address: string, raw: string): Promise<string> {
  return audited(
    d,
    who,
    'mailbox.recovery_set',
    address,
    async () => {
      assertScope(who, 'mailbox.setPassword', { address });
      if (recoveryBlocked(d.db, d.config, address)) throw new FlowError(409, 'blocked', 'address');
      const value = normalize(raw);
      if (!isSafeAddress(value)) throw new FlowError(400, 'invalid', 'address');
      if (value === address) throw new FlowError(400, 'self', 'address');
      await d.worker.call('mailbox.get', who.actor, { address }, who.reqId);
      setRecoveryContact(d.db, { mailbox: address, value, verifiedAt: who.now, setBy: who.email }, who.now);
      revokeLinks(d.db, address, { kinds: ['recovery_confirm'] });
      const notice = recoveryChangedMail(d.config, { mailbox: address, masked: maskAddress(value), by: 'admin' });
      d.outbox.send({ kind: 'recovery_notice', about: address, to: address, toRecovery: false, ...notice });
      return value;
    },
    { detail: (v) => maskAddress(v) },
  );
}

/* ------------------------------------------------------------------ state */

export async function deactivate(d: FlowDeps, who: AdminWho, address: string): Promise<void> {
  await audited(d, who, 'mailbox.deactivate', address, async () => {
    await d.worker.call('mailbox.deactivate', who.actor, { address }, who.reqId);
    d.sessions.destroyMailboxSessions(address);
  });
}

export async function reactivate(d: FlowDeps, who: AdminWho, address: string): Promise<void> {
  await audited(d, who, 'mailbox.reactivate', address, () => d.worker.call('mailbox.reactivate', who.actor, { address }, who.reqId));
}

/** Delete needs the address typed exactly; afterwards its recovery contact, links and sessions go. */
export async function deleteMailbox(d: FlowDeps, who: AdminWho, address: string, typed: string): Promise<TrashItem> {
  return audited(
    d,
    who,
    'mailbox.delete',
    address,
    async () => {
      assertScope(who, 'mailbox.delete', { address });
      if (normalize(typed) !== address) throw new FlowError(400, 'confirm', 'confirm');
      const item = await d.worker.call('mailbox.delete', who.actor, { address }, who.reqId);
      deleteMailboxData(d.db, address);
      return item;
    },
    { detail: (r) => r.id },
  );
}

export async function restoreMailbox(
  d: FlowDeps,
  who: AdminWho,
  domain: string,
  trashId: string,
  mode: CreateMode,
  password: string,
  again: string,
): Promise<{ info: MailboxInfo; token?: string }> {
  return audited(
    d,
    who,
    'mailbox.restore',
    trashId,
    async () => {
      const item = (await d.worker.call('trash.list', who.actor, { domain }, who.reqId)).find((t) => t.id === trashId);
      if (!item) throw new FlowError(404, 'not_found');
      if (mode === 'password') checkPolicy(password, again, item.address);
      const pw = mode === 'password' ? password : randomBytes(32).toString('base64url');
      const info = await d.worker.call('mailbox.restore', who.actor, { trashId, password: pw }, who.reqId);
      const token = mode === 'link' ? issueLink(d.db, 'admin_set', info.address, d.config.adminLinkTtlSeconds, who.now) : undefined;
      return { info, token };
    },
    { domain, detail: (r) => r.info.address },
  );
}

/**
 * Switch to "receives its own mail": the identity line `address address` (F5). For a
 * send-only mailbox in a catch-all domain, or next to a forwarding that leaves the
 * mailbox out (then it keeps a copy). An ordinary alias on an address in the domain, so
 * a domain admin may, except on a protected address.
 */
export async function makeReceiving(d: FlowDeps, who: AdminWho, address: string): Promise<void> {
  await audited(d, who, 'mailbox.make_receiving', address, async () => {
    assertScope(who, 'alias.addTarget', { alias: address });
    await d.worker.call('alias.addTarget', who.actor, { alias: address, target: address }, who.reqId);
  });
}

/** Whether "switch to send-only" applies: the identity line is the mailbox's only line, under a catch-all. */
export function sendOnlyTargets(address: string, domainAliases: AliasInfo[]): string[] | null {
  const own = domainAliases.find((a) => a.alias === address);
  const catchAll = catchAllOf(domainAliases);
  if (!own || own.targets.length !== 1 || own.targets[0] !== address) return null;
  return catchAll && !catchAll.includes(address) ? catchAll : null;
}

/**
 * Switch to "send-only": remove the identity line, so incoming mail goes to the catch-all
 * target. Returns where it goes. Refused unless the identity line is the only line.
 */
export async function makeSendOnly(d: FlowDeps, who: AdminWho, domain: string, address: string): Promise<string[]> {
  return audited(
    d,
    who,
    'mailbox.make_sendonly',
    address,
    async () => {
      assertScope(who, 'alias.removeTarget', { alias: address });
      const aliases = await d.worker.call('aliases.list', who.actor, { domain }, who.reqId);
      const targets = sendOnlyTargets(address, aliases);
      if (!targets) throw new FlowError(409, 'not_switchable');
      await d.worker.call('alias.removeTarget', who.actor, { alias: address, target: address }, who.reqId);
      return targets;
    },
    { detail: (t) => t.join(',') },
  );
}
