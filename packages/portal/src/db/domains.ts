import { normalize } from '@mailadmin/contract';
import type { Db } from './db.js';

export interface PortalDomain {
  name: string;
  mailboxLimit: number | null;
  createdAt: string;
  createdBy: string;
}

function row(r: Record<string, unknown>): PortalDomain {
  return {
    name: r.name as string,
    mailboxLimit: r.mailbox_limit === null || r.mailbox_limit === undefined ? null : Number(r.mailbox_limit),
    createdAt: r.created_at as string,
    createdBy: r.created_by as string,
  };
}

/** Record a domain in the portal (added through the portal, or given a limit). Keeps an existing row. */
export function upsertDomain(db: Db, name: string, by: string, now: Date): boolean {
  return (
    db
      .prepare('INSERT INTO domains (name, mailbox_limit, created_at, created_by) VALUES (?, NULL, ?, ?) ON CONFLICT (name) DO NOTHING')
      .run(normalize(name), now.toISOString(), normalize(by)).changes === 1
  );
}

export function getDomain(db: Db, name: string): PortalDomain | null {
  const r = db.prepare('SELECT * FROM domains WHERE name = ?').get(normalize(name)) as Record<string, unknown> | undefined;
  return r ? row(r) : null;
}

export function listDomains(db: Db): PortalDomain[] {
  return (db.prepare('SELECT * FROM domains ORDER BY name').all() as Array<Record<string, unknown>>).map(row);
}

/** `null` clears the limit. */
export function setMailboxLimit(db: Db, name: string, limit: number | null, by: string, now: Date): void {
  upsertDomain(db, name, by, now);
  db.prepare('UPDATE domains SET mailbox_limit = ? WHERE name = ?').run(limit, normalize(name));
}
