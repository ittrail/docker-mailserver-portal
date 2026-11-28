/**
 * Migration 3 (domain budgets, releases of the mailbox-password sign-in) and the
 * command that takes the schema back to version 2 for a return to portal 0.2.0.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, schemaVersion, LATEST_VERSION } from '../../src/db/db.js';
import { MIGRATIONS } from '../../src/db/migrations.js';
import { stepBackToV2, StepBackRefused } from '../../src/db/step-back.js';
import * as storage from '../../src/db/storage.js';
import * as grants from '../../src/db/grants.js';
import { DB_FILE } from '../../src/main.js';

const NOW = new Date('2026-11-28T10:00:00.000Z');
const LATER = new Date('2026-11-28T11:00:00.000Z');
const GiB = 1024 ** 3;

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'mailadmin-db3-'));
}

function tables(db: DatabaseSync): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
}

test('v0.3 migration 3: the schema is at version 3 with both new tables', () => {
  assert.equal(LATEST_VERSION, 3);
  const db = openDatabase(':memory:');
  assert.equal(schemaVersion(db), 3);
  assert.ok(tables(db).includes('domain_storage'));
  assert.ok(tables(db).includes('mailbox_signin_grants'));
  db.close();
});

test('v0.3 migration 3 only creates tables, each with IF NOT EXISTS', () => {
  const statements = MIGRATIONS[2]!
    .split(';')
    .map((s) => s.replace(/--.*$/gm, '').trim())
    .filter((s) => s !== '');
  assert.equal(statements.length, 2);
  for (const s of statements) assert.match(s, /^CREATE TABLE IF NOT EXISTS \w+ \(/, s);
});

test('v0.3 migration 3 runs on a database at version 2 that already has its tables and keeps their rows', () => {
  const db = openDatabase(':memory:', { upTo: 2 });
  assert.equal(schemaVersion(db), 2);
  db.exec(MIGRATIONS[2]!);
  db.prepare("INSERT INTO domain_storage VALUES ('alpha.test', ?, ?, 'root@ops.test')").run(5 * GiB, NOW.toISOString());
  db.exec("PRAGMA user_version = 2");
  // what openDatabase does on the next start
  const { migrate } = require('../../src/db/db.js') as typeof import('../../src/db/db.js');
  migrate(db);
  assert.equal(schemaVersion(db), 3);
  assert.equal(storage.getBudget(db, 'alpha.test')?.budgetBytes, 5 * GiB);
  db.close();
});

test('v0.3 storage: a budget per domain, set, read, replaced and cleared; no row means no budget', () => {
  const db = openDatabase(':memory:');
  assert.equal(storage.getBudget(db, 'alpha.test'), null);
  storage.setBudget(db, ' Alpha.Test ', 50 * GiB, 'Root@Ops.Test', NOW);
  assert.deepEqual(storage.getBudget(db, 'alpha.test'), { domain: 'alpha.test', budgetBytes: 50 * GiB, setAt: NOW.toISOString(), setBy: 'root@ops.test' });
  storage.setBudget(db, 'alpha.test', 20 * GiB, 'boss@ops.test', LATER);
  assert.deepEqual(storage.getBudget(db, 'alpha.test'), { domain: 'alpha.test', budgetBytes: 20 * GiB, setAt: LATER.toISOString(), setBy: 'boss@ops.test' });
  storage.setBudget(db, 'beta.test', 10 * GiB, 'root@ops.test', NOW);
  assert.deepEqual([...storage.listBudgets(db).keys()], ['alpha.test', 'beta.test']);
  storage.setBudget(db, 'alpha.test', null, 'root@ops.test', LATER);
  assert.equal(storage.getBudget(db, 'alpha.test'), null);
  assert.deepEqual([...storage.listBudgets(db).keys()], ['beta.test']);
  db.close();
});

test('v0.3 grants: a release per address, stored, replaced, listed and removed', () => {
  const db = openDatabase(':memory:');
  assert.equal(grants.getGrant(db, 'root@ops.test'), null);
  grants.putGrant(db, 'Root@Ops.Test', 'Boss@Ops.Test', NOW);
  assert.deepEqual(grants.getGrant(db, 'root@ops.test'), { email: 'root@ops.test', grantedAt: NOW.toISOString(), grantedBy: 'boss@ops.test' });
  grants.putGrant(db, 'root@ops.test', 'boss@ops.test', LATER);
  assert.equal(grants.getGrant(db, 'root@ops.test')?.grantedAt, LATER.toISOString());
  grants.putGrant(db, 'anna@alpha.test', 'root@ops.test', NOW);
  assert.deepEqual(grants.listGrants(db).map((g) => g.email), ['anna@alpha.test', 'root@ops.test']);
  assert.equal(grants.removeGrant(db, 'ROOT@ops.test'), true);
  assert.equal(grants.removeGrant(db, 'root@ops.test'), false);
  assert.equal(grants.getGrant(db, 'root@ops.test'), null);
  db.close();
});

/** Sessions as the portal writes them: one admin session per way, and a mailbox session. */
function plantSessions(db: DatabaseSync): void {
  const ins = db.prepare(
    "INSERT INTO sessions (id_hash, kind, csrf, data, mailbox, admin_email, admin_sub, created_at, last_seen_at, expires_at) VALUES (?, ?, 'c', ?, ?, ?, ?, ?, ?, ?)",
  );
  const at = NOW.toISOString();
  const until = LATER.toISOString();
  ins.run('h-service', 'admin', '{"via":"service"}', null, 'root@ops.test', 'sub-root', at, at, until);
  ins.run('h-old', 'admin', '{}', null, 'boss@ops.test', 'sub-boss', at, at, until);
  ins.run('h-mailbox-admin', 'admin', '{"via":"mailbox"}', 'anna@alpha.test', 'anna@alpha.test', null, at, at, until);
  ins.run('h-mailbox', 'mailbox', '{}', 'carl@alpha.test', null, null, at, at, until);
}

function sessionIds(db: DatabaseSync): string[] {
  return (db.prepare('SELECT id_hash FROM sessions ORDER BY id_hash').all() as Array<{ id_hash: string }>).map((r) => r.id_hash);
}

test('v0.3 step back: at 3 with a budget and releases → version 2 without the entry of migration 3; the releases and the admin sessions begun with the mailbox password are gone; 0.2.0 opens it; 0.3.0 again finds the budget and no release', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'mailadmin.sqlite');
    const a = openDatabase(file);
    storage.setBudget(a, 'alpha.test', 50 * GiB, 'root@ops.test', NOW);
    grants.putGrant(a, 'root@ops.test', 'boss@ops.test', NOW);
    grants.putGrant(a, 'anna@alpha.test', 'root@ops.test', NOW);
    plantSessions(a);
    const report = stepBackToV2(a);
    assert.equal(schemaVersion(a), 2);
    assert.deepEqual(report, { from: 3, to: 2, kept: { domain_storage: 1 }, removed: { mailbox_signin_grants: 2, mailbox_admin_sessions: 1 } });
    // 0.2.0 has no block for released mailboxes, so no release may wait for a return
    assert.equal((a.prepare('SELECT count(*) AS n FROM mailbox_signin_grants').get() as { n: number }).n, 0, 'the table stays, empty');
    assert.deepEqual(sessionIds(a), ['h-mailbox', 'h-old', 'h-service'], 'only the admin session begun with the mailbox password ends');
    a.close();

    // portal 0.2.0: its newest migration is 2; it opens the file with nothing to do
    const old = openDatabase(file, { upTo: 2 });
    assert.equal(schemaVersion(old), 2);
    assert.deepEqual((old.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map((r) => r.version), [1, 2]);
    old.close();

    const again = openDatabase(file);
    assert.equal(schemaVersion(again), 3);
    assert.equal(storage.getBudget(again, 'alpha.test')?.budgetBytes, 50 * GiB);
    assert.equal(grants.getGrant(again, 'root@ops.test'), null, 'no release comes back');
    assert.deepEqual(grants.listGrants(again), []);
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.3 step back refuses a database that is not at version 3 and changes nothing', () => {
  const two = openDatabase(':memory:', { upTo: 2 });
  assert.throws(() => stepBackToV2(two), (err: Error) => err instanceof StepBackRefused && /version 2, not 3/.test(err.message));
  assert.equal(schemaVersion(two), 2);
  two.close();
  const fresh = new DatabaseSync(':memory:');
  assert.throws(() => stepBackToV2(fresh), StepBackRefused);
  fresh.close();
});

/** Run the command as the image would: node dist/src/cli/db-back-to-v2.js, DATA_DIR from the environment. */
function runCommand(dataDir: string) {
  const cli = path.resolve(__dirname, '../../src/cli/db-back-to-v2.js');
  return spawnSync(process.execPath, [cli], { env: { PATH: process.env.PATH ?? '', DATA_DIR: dataDir }, encoding: 'utf8', timeout: 20_000 });
}

test('v0.3 the command: steps back the database in DATA_DIR and prints what it did; a second run refuses with exit 1', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, DB_FILE);
    const a = openDatabase(file);
    storage.setBudget(a, 'alpha.test', 50 * GiB, 'root@ops.test', NOW);
    grants.putGrant(a, 'anna@alpha.test', 'root@ops.test', NOW);
    grants.putGrant(a, 'root@ops.test', 'boss@ops.test', NOW);
    plantSessions(a);
    a.close();
    const first = runCommand(dir);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /schema version 3 → 2/);
    assert.match(first.stdout, /kept the table domain_storage \(1 row\)/);
    assert.match(first.stdout, /deleted every release in mailbox_signin_grants \(2 rows\), the table stays/);
    assert.match(first.stdout, /ended the admin sessions begun with the mailbox password \(1 session\)/);
    assert.match(first.stdout, /a server admin releases again/);
    const second = runCommand(dir);
    assert.equal(second.status, 1);
    assert.match(second.stderr, /version 2, not 3/);
    const check = new DatabaseSync(file);
    assert.equal(schemaVersion(check), 2);
    check.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.3 the command: no database in DATA_DIR → exit 1, and it creates none', () => {
  const dir = tempDir();
  try {
    const r = runCommand(dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no database/);
    assert.equal(existsSync(path.join(dir, DB_FILE)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('v0.3 deleting a mailbox removes its release too, and nobody else\'s', () => {
  const { deleteMailboxData } = require('../../src/db/mailbox-data.js') as typeof import('../../src/db/mailbox-data.js');
  const db = openDatabase(':memory:');
  grants.putGrant(db, 'root@ops.test', 'boss@ops.test', NOW);
  grants.putGrant(db, 'boss@ops.test', 'root@ops.test', NOW);
  deleteMailboxData(db, 'root@ops.test');
  assert.equal(grants.getGrant(db, 'root@ops.test'), null);
  assert.ok(grants.getGrant(db, 'boss@ops.test'));
  db.close();
});
