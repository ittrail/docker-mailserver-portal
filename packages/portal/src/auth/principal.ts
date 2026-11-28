import { domainOf, isSafeAddress, normalize } from '@mailadmin/contract';
import type { Db } from '../db/db.js';
import { addServerAdmin, allAdminAddresses, domainsOf, isServerAdmin } from '../db/admins.js';

/** Who is making a request, read fresh from the database for every request. */
export type Principal =
  | { kind: 'server_admin'; email: string }
  | { kind: 'domain_admin'; email: string; domains: string[] }
  | { kind: 'mailbox'; address: string }
  | { kind: 'none'; email?: string };

export type AdminPrincipal = Extract<Principal, { kind: 'server_admin' | 'domain_admin' }>;

export function isAdmin(p: Principal | null | undefined): p is AdminPrincipal {
  return p?.kind === 'server_admin' || p?.kind === 'domain_admin';
}

/**
 * The rights of a signed-in person, from the database, on every request. Server admin
 * wins over domain admin; a domain admin with no domain left has no role.
 */
export function resolveAdmin(db: Db, email: string): Principal {
  const e = normalize(email);
  if (isServerAdmin(db, e)) return { kind: 'server_admin', email: e };
  const domains = domainsOf(db, e);
  if (domains.length > 0) return { kind: 'domain_admin', email: e, domains };
  return { kind: 'none', email: e };
}

/**
 * Every address registered as server or domain admin whose domain is in the list, and
 * (since 0.3.0) every address of BOOTSTRAP_SERVER_ADMINS there, in every mode: one removed
 * from the server admins comes back as one at the next start, so it stays protected in
 * between. Sorted, each once.
 */
export function protectedAddresses(db: Db, domains: string[], bootstrap: readonly string[]): string[] {
  const set = new Set(domains.map(normalize));
  const all = new Set([...allAdminAddresses(db), ...bootstrap.map(normalize)]);
  return [...all].filter((a) => set.has(domainOf(a))).sort();
}

/** Adds the addresses of BOOTSTRAP_SERVER_ADMINS as server admins. Never removes one. */
export function ensureBootstrapAdmins(db: Db, list: string, now: Date = new Date()): string[] {
  const added: string[] = [];
  for (const raw of list.split(',')) {
    const email = normalize(raw);
    if (email === '' || !isSafeAddress(email)) continue;
    if (addServerAdmin(db, email, 'bootstrap', now)) added.push(email);
  }
  return added;
}
