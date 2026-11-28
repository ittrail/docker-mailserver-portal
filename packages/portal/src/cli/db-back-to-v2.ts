/**
 * `node dist/src/cli/db-back-to-v2.js`: takes the portal database in DATA_DIR (default
 * /data) from schema version 3 back to 2 before a return to portal 0.2.0 (README, "Back to
 * 0.2.0"). It also deletes every release of the mailbox-password sign-in and every admin
 * session begun with it. Stop the portal first. Exit 0 and one report on stdout; exit 1 and the reason
 * on stderr when there is no database or it is not at version 3 (then nothing changed).
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { stepBackToV2, StepBackRefused } from '../db/step-back.js';

/** As in main.ts; not imported from there, so this command needs none of the portal's settings. */
const DB_FILE = 'mailadmin.sqlite';

function rows(n: number): string {
  return `${n} ${n === 1 ? 'row' : 'rows'}`;
}

function run(): number {
  const file = path.join(process.env.DATA_DIR?.trim() || '/data', DB_FILE);
  if (!fs.existsSync(file)) {
    process.stderr.write(`no database at ${file}; nothing was changed\n`);
    return 1;
  }
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const r = stepBackToV2(db);
    process.stdout.write(
      `${file}: schema version 3 → 2; removed the entry of migration 3 from schema_migrations; ` +
        `kept the table domain_storage (${rows(r.kept.domain_storage)}); ` +
        `deleted every release in mailbox_signin_grants (${rows(r.removed.mailbox_signin_grants)}), the table stays; ` +
        `ended the admin sessions begun with the mailbox password (${r.removed.mailbox_admin_sessions} ${r.removed.mailbox_admin_sessions === 1 ? 'session' : 'sessions'}). ` +
        'Portal 0.2.0 starts on this database now; portal 0.3.0 takes it to version 3 again and finds both tables, ' +
        'without releases: a server admin releases again.\n',
    );
    return 0;
  } catch (err) {
    if (err instanceof StepBackRefused) {
      process.stderr.write(`${file}: ${err.message}\n`);
      return 1;
    }
    throw err;
  } finally {
    db.close();
  }
}

process.exitCode = run();
