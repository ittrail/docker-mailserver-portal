import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS } from './migrations.js';

export type Db = DatabaseSync;

export const LATEST_VERSION = MIGRATIONS.length;

/**
 * Open (or create) the portal database and bring its schema to the latest version.
 * `upTo` stops after that migration (tests of the upgrade path only).
 */
export function openDatabase(file: string, opts: { upTo?: number } = {}): Db {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  migrate(db, opts.upTo);
  return db;
}

export function schemaVersion(db: Db): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

/** Apply the numbered, forward-only migrations that have not run yet, each in a transaction. */
export function migrate(db: Db, upTo: number = LATEST_VERSION): void {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
  const current = schemaVersion(db);
  if (current > LATEST_VERSION) {
    throw new Error(`database schema version ${current} is newer than this portal (${LATEST_VERSION})`);
  }
  for (let version = current + 1; version <= Math.min(upTo, LATEST_VERSION); version++) {
    const sql = MIGRATIONS[version - 1]!;
    transaction(db, () => {
      db.exec(sql);
      db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(version, new Date().toISOString());
      db.exec(`PRAGMA user_version = ${version}`);
    });
  }
}

/** Run `fn` inside BEGIN IMMEDIATE … COMMIT; roll back on any error. */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // already rolled back
    }
    throw err;
  }
}
