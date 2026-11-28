import { normalize } from '@mailadmin/contract';
import type { Db } from './db.js';
import { transaction } from './db.js';

export class LastServerAdminError extends Error {
  constructor() {
    super('the last server admin cannot be removed');
    this.name = 'LastServerAdminError';
  }
}

export interface ServerAdminRow {
  email: string;
  addedAt: string;
  addedBy: string;
}

export interface DomainAdminRow {
  email: string;
  domain: string;
  addedAt: string;
  addedBy: string;
}

export function addServerAdmin(db: Db, email: string, by: string, now: Date): boolean {
  const r = db
    .prepare('INSERT INTO server_admins (email, added_at, added_by) VALUES (?, ?, ?) ON CONFLICT (email) DO NOTHING')
    .run(normalize(email), now.toISOString(), normalize(by));
  return r.changes === 1;
}

/** Removes a server admin; refuses to remove the last one. */
export function removeServerAdmin(db: Db, email: string): boolean {
  return transaction(db, () => {
    const target = normalize(email);
    const exists = db.prepare('SELECT 1 AS x FROM server_admins WHERE email = ?').get(target);
    if (!exists) return false;
    const n = (db.prepare('SELECT count(*) AS n FROM server_admins').get() as { n: number }).n;
    if (n <= 1) throw new LastServerAdminError();
    db.prepare('DELETE FROM server_admins WHERE email = ?').run(target);
    return true;
  });
}

export function listServerAdmins(db: Db): ServerAdminRow[] {
  return (db.prepare('SELECT email, added_at, added_by FROM server_admins ORDER BY email').all() as Array<Record<string, string>>).map(
    (r) => ({ email: r.email!, addedAt: r.added_at!, addedBy: r.added_by! }),
  );
}

export function isServerAdmin(db: Db, email: string): boolean {
  return db.prepare('SELECT 1 AS x FROM server_admins WHERE email = ?').get(normalize(email)) !== undefined;
}

export function addDomainAdmin(db: Db, email: string, domain: string, by: string, now: Date): boolean {
  const r = db
    .prepare('INSERT INTO domain_admins (email, domain, added_at, added_by) VALUES (?, ?, ?, ?) ON CONFLICT (email, domain) DO NOTHING')
    .run(normalize(email), normalize(domain), now.toISOString(), normalize(by));
  return r.changes === 1;
}

export function removeDomainAdmin(db: Db, email: string, domain: string): boolean {
  return db.prepare('DELETE FROM domain_admins WHERE email = ? AND domain = ?').run(normalize(email), normalize(domain)).changes === 1;
}

export function listDomainAdmins(db: Db, domain?: string): DomainAdminRow[] {
  const rows = (
    domain === undefined
      ? db.prepare('SELECT email, domain, added_at, added_by FROM domain_admins ORDER BY domain, email').all()
      : db.prepare('SELECT email, domain, added_at, added_by FROM domain_admins WHERE domain = ? ORDER BY email').all(normalize(domain))
  ) as Array<Record<string, string>>;
  return rows.map((r) => ({ email: r.email!, domain: r.domain!, addedAt: r.added_at!, addedBy: r.added_by! }));
}

/** The domains a person administers, sorted. */
export function domainsOf(db: Db, email: string): string[] {
  return (db.prepare('SELECT domain FROM domain_admins WHERE email = ? ORDER BY domain').all(normalize(email)) as Array<{ domain: string }>).map(
    (r) => r.domain,
  );
}

/** Every address that carries admin rights (server or domain admin). */
export function allAdminAddresses(db: Db): string[] {
  return (
    db.prepare('SELECT email FROM server_admins UNION SELECT email FROM domain_admins ORDER BY email').all() as Array<{ email: string }>
  ).map((r) => r.email);
}
