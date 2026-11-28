/**
 * The admin sign-in with the mailbox password. A server admin releases
 * it per address; the release counts only for the roles the address had when it was
 * given, read from the timestamps: every role row must be older than the release. While
 * no sign-in service is switched on, the addresses of BOOTSTRAP_SERVER_ADMINS count as
 * released; that is computed on every request and never stored.
 */
import { normalize } from '@mailadmin/contract';
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import { getGrant } from '../db/grants.js';

/** A release as stored, or the implied one of a bootstrap address while no sign-in service is switched on. */
export type Release = { kind: 'granted'; grantedAt: string; grantedBy: string } | { kind: 'bootstrap' } | null;

type Settings = Pick<Config, 'adminSignin' | 'adminMailboxSignin' | 'bootstrapAddresses'>;

/** Whether the address is one of BOOTSTRAP_SERVER_ADMINS (valid addresses only). */
export function isBootstrapAddress(config: Pick<Config, 'bootstrapAddresses'>, email: string): boolean {
  return config.bootstrapAddresses.includes(normalize(email));
}

export function releaseOf(db: Db, config: Settings, email: string): Release {
  const e = normalize(email);
  if (config.adminSignin === 'off' && isBootstrapAddress(config, e)) return { kind: 'bootstrap' };
  const g = getGrant(db, e);
  return g ? { kind: 'granted', grantedAt: g.grantedAt, grantedBy: g.grantedBy } : null;
}

/** When each role of the address was given (server admin and every domain), ISO timestamps. */
export function roleTimes(db: Db, email: string): string[] {
  const e = normalize(email);
  return (
    db.prepare('SELECT added_at FROM server_admins WHERE email = ? UNION ALL SELECT added_at FROM domain_admins WHERE email = ?').all(e, e) as Array<{
      added_at: string;
    }>
  ).map((r) => r.added_at);
}

/** Whether a stored release is older than (or as old as) one of the address's roles. */
export function releaseOutdated(db: Db, email: string, grantedAt: string): boolean {
  // the timestamps are toISOString() values: compared as text they compare as times
  return roleTimes(db, email).some((added) => added >= grantedAt);
}

/**
 * Whether the address may sign in as admin with its mailbox password right now:
 * the switch is on, the address has a role, and either it is a bootstrap address while
 * ADMIN_SIGNIN is off, or it has a stored release that is newer than every role row of
 * the address (strictly: each `added_at` < `granted_at`).
 */
export function mailboxSigninAllowed(db: Db, config: Settings, email: string): boolean {
  if (!config.adminMailboxSignin) return false;
  const e = normalize(email);
  const roles = roleTimes(db, e);
  if (roles.length === 0) return false;
  const release = releaseOf(db, config, e);
  if (release === null) return false;
  if (release.kind === 'bootstrap') return true;
  return roles.every((added) => added < release.grantedAt);
}

/** True while a release row exists or the address is released as a bootstrap address: no reset link, no recovery address. */
export function recoveryBlocked(db: Db, config: Settings, mailbox: string): boolean {
  const m = normalize(mailbox);
  return getGrant(db, m) !== null || releaseOf(db, config, m) !== null;
}
