import { normalize } from '@mailadmin/contract';
import type { Db } from './db.js';

/**
 * A server admin's release of the admin sign-in with the mailbox password for one address.
 * It counts only while it is newer than every role row of the address
 * (auth/mailbox-signin.ts); no row: not released.
 */
export interface SigninGrant {
  email: string;
  grantedAt: string;
  grantedBy: string;
}

function row(r: Record<string, unknown>): SigninGrant {
  return { email: String(r.email), grantedAt: String(r.granted_at), grantedBy: String(r.granted_by) };
}

export function getGrant(db: Db, email: string): SigninGrant | null {
  const r = db.prepare('SELECT email, granted_at, granted_by FROM mailbox_signin_grants WHERE email = ?').get(normalize(email));
  return r ? row(r as Record<string, unknown>) : null;
}

/** Stores the release, or renews its time. */
export function putGrant(db: Db, email: string, by: string, now: Date): void {
  db.prepare(
    `INSERT INTO mailbox_signin_grants (email, granted_at, granted_by) VALUES (?, ?, ?)
     ON CONFLICT (email) DO UPDATE SET granted_at = excluded.granted_at, granted_by = excluded.granted_by`,
  ).run(normalize(email), now.toISOString(), normalize(by));
}

export function removeGrant(db: Db, email: string): boolean {
  return db.prepare('DELETE FROM mailbox_signin_grants WHERE email = ?').run(normalize(email)).changes === 1;
}

export function listGrants(db: Db): SigninGrant[] {
  return (db.prepare('SELECT email, granted_at, granted_by FROM mailbox_signin_grants ORDER BY email').all() as Array<Record<string, unknown>>).map(row);
}
