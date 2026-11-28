import { normalize } from '@mailadmin/contract';
import type { Db } from './db.js';

/** Today only e-mail; a second channel (SMS) becomes a second type. */
export type RecoveryType = 'email';

export interface RecoveryContact {
  mailbox: string;
  type: RecoveryType;
  value: string;
  verifiedAt: string | null;
  /** `owner`, or the admin's address. */
  setBy: string;
  setAt: string;
}

export function setRecoveryContact(
  db: Db,
  c: { mailbox: string; type?: RecoveryType; value: string; verifiedAt: Date | null; setBy: string },
  now: Date,
): void {
  db.prepare(
    `INSERT INTO recovery_contacts (mailbox, type, value, verified_at, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (mailbox, type) DO UPDATE SET value = excluded.value, verified_at = excluded.verified_at, set_by = excluded.set_by, set_at = excluded.set_at`,
  ).run(normalize(c.mailbox), c.type ?? 'email', normalize(c.value), c.verifiedAt ? c.verifiedAt.toISOString() : null, normalize(c.setBy), now.toISOString());
}

export function getRecoveryContact(db: Db, mailbox: string, type: RecoveryType = 'email'): RecoveryContact | null {
  const r = db.prepare('SELECT * FROM recovery_contacts WHERE mailbox = ? AND type = ?').get(normalize(mailbox), type) as
    | Record<string, string | null>
    | undefined;
  if (!r) return null;
  return {
    mailbox: r.mailbox!,
    type: r.type as RecoveryType,
    value: r.value!,
    verifiedAt: r.verified_at ?? null,
    setBy: r.set_by!,
    setAt: r.set_at!,
  };
}

/** The verified contact a link may go to, or null. */
export function verifiedRecoveryContact(db: Db, mailbox: string): RecoveryContact | null {
  const c = getRecoveryContact(db, mailbox);
  return c && c.verifiedAt ? c : null;
}

export function removeRecoveryContact(db: Db, mailbox: string): boolean {
  return db.prepare('DELETE FROM recovery_contacts WHERE mailbox = ?').run(normalize(mailbox)).changes > 0;
}

/** Which of these mailboxes have a verified recovery contact. */
export function mailboxesWithRecovery(db: Db, mailboxes: string[]): Set<string> {
  const out = new Set<string>();
  const stmt = db.prepare('SELECT 1 AS x FROM recovery_contacts WHERE mailbox = ? AND verified_at IS NOT NULL');
  for (const m of mailboxes) if (stmt.get(normalize(m))) out.add(normalize(m));
  return out;
}
