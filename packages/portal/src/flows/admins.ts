/**
 * Who is an admin: server admins and domain admins per domain, by
 * lower-case address. Rights are read from the database on every request, so a change
 * here applies at the person's next request. The portal creates no accounts in the
 * sign-in stack; it can send an invitation that says how to sign in.
 */
import { isSafeAddress, isValidDomain, normalize } from '@mailadmin/contract';
import * as admins from '../db/admins.js';
import { getGrant, listGrants, putGrant, removeGrant, type SigninGrant } from '../db/grants.js';
import { removeRecoveryContact } from '../db/recovery.js';
import { audit } from '../db/audit.js';
import { revokeLinks } from '../policy/links.js';
import { adminInviteMail, type MailboxWay } from '../mail/templates.js';
import { mailboxSigninAllowed, releaseOf, releaseOutdated, roleTimes } from '../auth/mailbox-signin.js';
import { WorkerCallError } from '../worker/client.js';
import { listDomainRows } from './domains.js';
import { afterPasswordChange } from './selfservice.js';
import { checkNewPassword } from '../policy/password.js';
import { audited, FlowError, type AdminWho, type FlowDeps } from './common.js';

function checkEmail(raw: string): string {
  const email = normalize(raw);
  if (!isSafeAddress(email)) throw new FlowError(400, 'email', 'email');
  return email;
}

/** Which ways the invitation names: the mailbox password once it is released for the address. */
function mailboxWayOf(d: FlowDeps, email: string): MailboxWay {
  if (!d.config.adminMailboxSignin) return 'off';
  return mailboxSigninAllowed(d.db, d.config, email) ? 'allowed' : 'needs_release';
}

function invite(d: FlowDeps, email: string, role: 'server_admin' | 'domain_admin'): void {
  const domains = role === 'domain_admin' ? admins.domainsOf(d.db, email) : [];
  const mail = adminInviteMail(d.config, { email, role, domains, mailboxWay: mailboxWayOf(d, email) });
  d.outbox.send({ kind: 'admin_invite', about: email, to: email, toRecovery: false, ...mail });
}

/**
 * A stored release ends when the address gets a new role or loses its last one,
 * with the sessions begun by it; one audit entry with the reason. The rule of the
 * timestamps is the net under this. Returns whether there was one.
 */
function dropRelease(d: FlowDeps, who: AdminWho, email: string, reason: 'role_added' | 'role_removed'): boolean {
  if (!removeGrant(d.db, email)) return false;
  d.sessions.destroyMailboxAdminSessions(email);
  audit(d.db, who.now, { actor: who.email, role: who.role, ip: who.ip, action: 'admin.mailbox_signin_revoke', target: email, outcome: 'ok', detail: reason });
  return true;
}

/** After a role was removed: the release goes with the last one. */
function afterRoleRemoved(d: FlowDeps, who: AdminWho, email: string): boolean {
  return roleTimes(d.db, email).length === 0 ? dropRelease(d, who, email, 'role_removed') : false;
}

export interface RoleAdded {
  email: string;
  invited: boolean;
  /** A release of the mailbox-password sign-in was deleted with this (since 0.3.0). */
  releaseRemoved: boolean;
}

export async function addServerAdminFlow(d: FlowDeps, who: AdminWho, raw: string, sendInvite: boolean): Promise<RoleAdded> {
  const email = normalize(raw);
  return audited(
    d,
    who,
    'admin.server_add',
    email,
    async () => {
      checkEmail(raw);
      if (!admins.addServerAdmin(d.db, email, who.email, who.now)) throw new FlowError(409, 'exists', 'email');
      const releaseRemoved = dropRelease(d, who, email, 'role_added');
      if (sendInvite) invite(d, email, 'server_admin');
      return { email, invited: sendInvite, releaseRemoved };
    },
    { domain: null, detail: (r) => (r.invited ? 'invited' : 'not_invited') },
  );
}

export async function removeServerAdminFlow(d: FlowDeps, who: AdminWho, raw: string): Promise<{ releaseRemoved: boolean }> {
  const email = normalize(raw);
  return audited(
    d,
    who,
    'admin.server_remove',
    email,
    async () => {
      try {
        if (!admins.removeServerAdmin(d.db, email)) throw new FlowError(404, 'not_found');
      } catch (err) {
        if (err instanceof admins.LastServerAdminError) throw new FlowError(409, 'last');
        throw err;
      }
      return { releaseRemoved: afterRoleRemoved(d, who, email) };
    },
    { domain: null },
  );
}

export async function addDomainAdminFlow(
  d: FlowDeps,
  who: AdminWho,
  rawEmail: string,
  rawDomain: string,
  sendInvite: boolean,
): Promise<RoleAdded & { domain: string }> {
  const email = normalize(rawEmail);
  const domain = normalize(rawDomain);
  return audited(
    d,
    who,
    'admin.domain_add',
    email,
    async () => {
      checkEmail(rawEmail);
      if (!isValidDomain(domain)) throw new FlowError(400, 'domain', 'domain');
      const known = await listDomainRows(d, who);
      if (!known.some((r) => r.name === domain)) throw new FlowError(400, 'domain_unknown', 'domain');
      if (!admins.addDomainAdmin(d.db, email, domain, who.email, who.now)) throw new FlowError(409, 'exists', 'email');
      const releaseRemoved = dropRelease(d, who, email, 'role_added');
      if (sendInvite) invite(d, email, 'domain_admin');
      return { email, domain, invited: sendInvite, releaseRemoved };
    },
    { domain: isValidDomain(domain) ? domain : null, detail: (r) => (r.invited ? 'invited' : 'not_invited') },
  );
}

export async function removeDomainAdminFlow(d: FlowDeps, who: AdminWho, rawEmail: string, rawDomain: string): Promise<{ releaseRemoved: boolean }> {
  const email = normalize(rawEmail);
  const domain = normalize(rawDomain);
  return audited(
    d,
    who,
    'admin.domain_remove',
    email,
    async () => {
      if (!admins.removeDomainAdmin(d.db, email, domain)) throw new FlowError(404, 'not_found');
      return { releaseRemoved: afterRoleRemoved(d, who, email) };
    },
    { domain: isValidDomain(domain) ? domain : null },
  );
}

/**
 * How the mailbox-password sign-in stands for one admin address, as the list
 * shows it; `no_role`: a stored release whose address has no role any more.
 */
export type ReleaseState = 'released' | 'not_released' | 'stale' | 'bootstrap' | 'no_mailbox' | 'no_role';

export interface ReleaseRow {
  email: string;
  state: ReleaseState;
  /** The stored release, also one that no longer counts. */
  grant: { grantedAt: string; grantedBy: string } | null;
}

export interface AdminsView {
  server: admins.ServerAdminRow[];
  byDomain: Array<{ domain: string; admins: admins.DomainAdminRow[] }>;
  /** Domains a domain admin can be added for (mailserver and portal). */
  domains: string[];
  /**
   * Since 0.3.0. While ADMIN_MAILBOX_SIGNIN is on: every admin address and its release,
   * then every stored release whose address has no role any more. While it is off:
   * only the stored releases, since each still blocks "forgot password" and
   * the recovery address; with none, null.
   */
  releases: { switchOn: boolean; rows: ReleaseRow[] } | null;
}

const grantOf = (g: SigninGrant | null): ReleaseRow['grant'] => (g ? { grantedAt: g.grantedAt, grantedBy: g.grantedBy } : null);

/** A stored release as such: no role any more, older than a role, or one that counts. */
function storedState(d: FlowDeps, g: SigninGrant): ReleaseState {
  if (roleTimes(d.db, g.email).length === 0) return 'no_role';
  return releaseOutdated(d.db, g.email, g.grantedAt) ? 'stale' : 'released';
}

function releaseRows(d: FlowDeps, mailboxes: Set<string>): ReleaseRow[] {
  const addresses = admins.allAdminAddresses(d.db);
  const rows = addresses.map((email): ReleaseRow => {
    const grant = getGrant(d.db, email);
    const release = releaseOf(d.db, d.config, email);
    const state: ReleaseState = !mailboxes.has(email)
      ? 'no_mailbox'
      : release?.kind === 'bootstrap'
        ? 'bootstrap'
        : release === null
          ? 'not_released'
          : releaseOutdated(d.db, email, release.grantedAt)
            ? 'stale'
            : 'released';
    return { email, state, grant: grantOf(grant) };
  });
  const known = new Set(addresses);
  const orphans = listGrants(d.db).filter((g) => !known.has(g.email));
  return [...rows, ...orphans.map((g): ReleaseRow => ({ email: g.email, state: 'no_role', grant: grantOf(g) }))];
}

function releasesView(d: FlowDeps, boxes: Array<{ address: string }> | null): AdminsView['releases'] {
  if (boxes !== null) return { switchOn: true, rows: releaseRows(d, new Set(boxes.map((b) => b.address))) };
  const stored = listGrants(d.db);
  return stored.length ? { switchOn: false, rows: stored.map((g) => ({ email: g.email, state: storedState(d, g), grant: grantOf(g) })) } : null;
}

export async function adminsView(d: FlowDeps, who: AdminWho): Promise<AdminsView> {
  const [rows, boxes] = await Promise.all([
    listDomainRows(d, who),
    d.config.adminMailboxSignin ? d.worker.call('mailboxes.list', who.actor, {}, who.reqId) : Promise.resolve(null),
  ]);
  const grouped = new Map<string, admins.DomainAdminRow[]>();
  for (const a of admins.listDomainAdmins(d.db)) grouped.set(a.domain, [...(grouped.get(a.domain) ?? []), a]);
  return {
    server: admins.listServerAdmins(d.db),
    byDomain: [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([domain, list]) => ({ domain, admins: list })),
    domains: rows.map((r) => r.name),
    releases: releasesView(d, boxes),
  };
}

/* ------------------------------------------------------------------ the mailbox-password sign-in */

export type GrantMode = 'new' | 'keep';

/** Whether the address has a role, so a release dialog makes sense for it. */
export function hasRole(d: FlowDeps, raw: string): boolean {
  return roleTimes(d.db, normalize(raw)).length > 0;
}

/**
 * Release the admin sign-in with the mailbox password for one address (server admins).
 * In this order: the address has a role, it is an active mailbox on this server, with a
 * new password the policy and then the worker; then every open link of the mailbox
 * goes, its mailbox sessions end and its recovery address is removed; the release is
 * stored last. A failure at any step leaves no release.
 */
export async function grantMailboxSignin(
  d: FlowDeps,
  who: AdminWho,
  raw: string,
  mode: string,
  password: string,
  again: string,
): Promise<{ email: string; mode: GrantMode }> {
  const email = normalize(raw);
  return audited(
    d,
    who,
    'admin.mailbox_signin_grant',
    email,
    async () => {
      checkEmail(raw);
      if (mode !== 'new' && mode !== 'keep') throw new FlowError(400, 'mode', 'mode');
      if (roleTimes(d.db, email).length === 0) throw new FlowError(409, 'no_role');
      if (releaseOf(d.db, d.config, email)?.kind === 'bootstrap') throw new FlowError(409, 'bootstrap');
      let status: string;
      try {
        status = (await d.worker.call('mailbox.get', who.actor, { address: email }, who.reqId)).status;
      } catch (err) {
        if (err instanceof WorkerCallError && err.code === 'NOT_FOUND') throw new FlowError(409, 'no_mailbox');
        throw err;
      }
      if (status !== 'active') throw new FlowError(409, 'deactivated');
      if (mode === 'new') {
        if (password !== again) throw new FlowError(400, 'mismatch', 'password');
        const p = checkNewPassword(password, email);
        if (!p.ok) throw new FlowError(400, p.reason, 'password');
        await d.worker.call('mailbox.setPassword', who.actor, { address: email, password }, who.reqId);
      }
      removeRecoveryContact(d.db, email);
      if (mode === 'new') {
        // links, mailbox sessions, and the notice to the mailbox (its recovery address is gone now)
        afterPasswordChange(d, email, 'admin', who.now);
      } else {
        revokeLinks(d.db, email);
        d.sessions.destroyMailboxSessions(email);
      }
      putGrant(d.db, email, who.email, who.now);
      return { email, mode: mode as GrantMode };
    },
    { domain: null, detail: (r) => `${r.mode}_password` },
  );
}

/** Take a release back (server admins), also while the switch is off; the sessions begun with it end. */
export async function revokeMailboxSignin(d: FlowDeps, who: AdminWho, raw: string): Promise<string> {
  const email = normalize(raw);
  return audited(
    d,
    who,
    'admin.mailbox_signin_revoke',
    email,
    async () => {
      if (!removeGrant(d.db, email)) throw new FlowError(404, 'not_found');
      d.sessions.destroyMailboxAdminSessions(email);
      return email;
    },
    { domain: null, detail: () => 'manual' },
  );
}
