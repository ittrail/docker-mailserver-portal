import { normalize } from '@mailadmin/contract';
import type { Db } from './db.js';
import { transaction } from './db.js';

/**
 * Remove everything the portal holds for one mailbox — recovery contact, links,
 * sessions, its release of the admin sign-in with the mailbox password — so a mailbox
 * created later at the same address inherits nothing.
 */
export function deleteMailboxData(db: Db, mailbox: string): void {
  const m = normalize(mailbox);
  transaction(db, () => {
    db.prepare('DELETE FROM recovery_contacts WHERE mailbox = ?').run(m);
    db.prepare('DELETE FROM links WHERE mailbox = ?').run(m);
    db.prepare('DELETE FROM sessions WHERE mailbox = ?').run(m);
    db.prepare('DELETE FROM mailbox_signin_grants WHERE email = ?').run(m);
  });
}
