import type { Db } from './db.js';
import { schemaVersion, transaction } from './db.js';

/** The database is not in the state the step back is made for; nothing was changed. */
export class StepBackRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepBackRefused';
  }
}

export interface StepBackReport {
  from: 3;
  to: 2;
  /** The budgets stay, with their number of rows. */
  kept: { domain_storage: number };
  /**
   * What was deleted: every release (the table stays, empty) and every admin
   * session begun with the mailbox password.
   */
  removed: { mailbox_signin_grants: number; mailbox_admin_sessions: number };
}

/**
 * Takes the schema from version 3 (portal 0.3.0) back to 2, so portal 0.2.0 starts on
 * it again: `user_version` 2, the entry of migration 3 removed from
 * `schema_migrations`. Both tables of migration 3 stay; a later 0.3.0 runs the migration
 * over them (IF NOT EXISTS) and finds them. The budgets keep their rows.
 *
 * Every release is deleted, and every admin session begun with the mailbox password ends:
 * 0.2.0 does not block "forgot password" or the recovery address of a
 * released mailbox, so a password set under 0.2.0 by whoever holds the recovery mailbox
 * must not become an admin key on the return to 0.3.0. The timestamp rule does not catch
 * that, since no role changes. After the return a server admin releases again.
 */
export function stepBackToV2(db: Db): StepBackReport {
  return transaction(db, () => {
    const version = schemaVersion(db);
    if (version !== 3) throw new StepBackRefused(`the database is at schema version ${version}, not 3; nothing was changed`);
    const count = (table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
    const kept = { domain_storage: count('domain_storage') };
    const grants = Number(db.prepare('DELETE FROM mailbox_signin_grants').run().changes);
    // the sign-in with the mailbox password writes the address into the mailbox column and the way into data
    const sessions = Number(
      db.prepare("DELETE FROM sessions WHERE kind = 'admin' AND (mailbox IS NOT NULL OR (json_valid(data) AND json_extract(data, '$.via') = 'mailbox'))").run().changes,
    );
    db.prepare('DELETE FROM schema_migrations WHERE version = 3').run();
    db.exec('PRAGMA user_version = 2');
    return { from: 3, to: 2, kept, removed: { mailbox_signin_grants: grants, mailbox_admin_sessions: sessions } };
  });
}
