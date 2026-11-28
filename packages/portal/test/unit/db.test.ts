import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase, migrate, schemaVersion, LATEST_VERSION } from '../../src/db/db.js';
import * as admins from '../../src/db/admins.js';
import * as domains from '../../src/db/domains.js';
import * as recovery from '../../src/db/recovery.js';
import { deleteMailboxData } from '../../src/db/mailbox-data.js';

const NOW = new Date('2026-11-25T10:00:00.000Z');

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'mailadmin-db-'));
}

test('opening twice runs the migrations once and leaves one schema version', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'mailadmin.sqlite');
    const a = openDatabase(file);
    assert.equal(schemaVersion(a), LATEST_VERSION);
    a.close();
    const b = openDatabase(file);
    assert.equal(schemaVersion(b), LATEST_VERSION);
    const rows = b.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>;
    assert.deepEqual(rows.map((r) => r.version), Array.from({ length: LATEST_VERSION }, (_, i) => i + 1));
    assert.equal((b.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys, 1);
    assert.equal((b.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
    assert.ok((b.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout >= 1000);
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a database made by migration 1 alone is brought to the latest version on the next start', () => {
  assert.ok(LATEST_VERSION >= 2, 'there is more than one migration');
  const dir = tempDir();
  try {
    const file = path.join(dir, 'mailadmin.sqlite');
    const a = openDatabase(file, { upTo: 1 });
    assert.equal(schemaVersion(a), 1);
    admins.addServerAdmin(a, 'root@ops.test', 'test', NOW);
    a.close();
    const b = openDatabase(file);
    assert.equal(schemaVersion(b), LATEST_VERSION);
    assert.deepEqual(admins.listServerAdmins(b).map((r) => r.email), ['root@ops.test'], 'data survives');
    // tables of the later migrations exist
    b.prepare('SELECT count(*) AS n FROM audit').get();
    b.prepare('SELECT count(*) AS n FROM dns_results').get();
    b.prepare('SELECT count(*) AS n FROM fail2ban_notes').get();
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('migrate on an up-to-date database changes nothing', () => {
  const db = openDatabase(':memory:');
  migrate(db);
  migrate(db);
  assert.equal(schemaVersion(db), LATEST_VERSION);
  assert.equal((db.prepare('SELECT count(*) AS n FROM schema_migrations').get() as { n: number }).n, LATEST_VERSION);
});

test('every address column stores the normalized form', () => {
  const db = openDatabase(':memory:');
  admins.addServerAdmin(db, ' Root@Ops.Test ', 'Boss@Ops.Test', NOW);
  admins.addDomainAdmin(db, 'Anna@Alpha.Test ', ' Alpha.TEST', 'root@ops.test', NOW);
  domains.upsertDomain(db, ' Beta.Test ', 'root@ops.test', NOW);
  recovery.setRecoveryContact(db, { mailbox: 'Carl@Alpha.Test ', value: ' Carl.Private@Example.ORG', verifiedAt: NOW, setBy: 'Root@Ops.Test' }, NOW);

  assert.deepEqual(admins.listServerAdmins(db).map((r) => [r.email, r.addedBy]), [['root@ops.test', 'boss@ops.test']]);
  assert.deepEqual(admins.listDomainAdmins(db).map((r) => [r.email, r.domain]), [['anna@alpha.test', 'alpha.test']]);
  assert.deepEqual(admins.domainsOf(db, 'ANNA@alpha.test'), ['alpha.test']);
  assert.ok(admins.isServerAdmin(db, 'root@OPS.test '));
  assert.deepEqual(domains.listDomains(db).map((d) => d.name), ['beta.test']);
  const contact = recovery.getRecoveryContact(db, 'carl@ALPHA.test');
  assert.equal(contact?.mailbox, 'carl@alpha.test');
  assert.equal(contact?.value, 'carl.private@example.org');
  assert.equal(contact?.setBy, 'root@ops.test');
  assert.equal(contact?.type, 'email');
});

test('adding the same admin twice keeps one row', () => {
  const db = openDatabase(':memory:');
  admins.addServerAdmin(db, 'root@ops.test', 'x', NOW);
  admins.addServerAdmin(db, 'ROOT@ops.test', 'x', NOW);
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'x', NOW);
  admins.addDomainAdmin(db, 'Anna@alpha.test', 'ALPHA.test', 'x', NOW);
  assert.equal(admins.listServerAdmins(db).length, 1);
  assert.equal(admins.listDomainAdmins(db).length, 1);
});

test('deleting a mailbox removes its recovery contact, links and sessions and nothing of another mailbox', () => {
  const db = openDatabase(':memory:');
  const exp = new Date(NOW.getTime() + 3600_000).toISOString();
  for (const mb of ['carl@alpha.test', 'dora@alpha.test']) {
    recovery.setRecoveryContact(db, { mailbox: mb, value: `${mb.split('@')[0]}@example.org`, verifiedAt: NOW, setBy: 'owner' }, NOW);
    db.prepare(`INSERT INTO links (token_hash, kind, mailbox, data, created_at, expires_at) VALUES (?, 'reset', ?, '{}', ?, ?)`).run(`h-${mb}`, mb, NOW.toISOString(), exp);
    db.prepare(
      `INSERT INTO sessions (id_hash, kind, csrf, data, mailbox, created_at, last_seen_at, expires_at) VALUES (?, 'mailbox', 'c', '{}', ?, ?, ?, ?)`,
    ).run(`s-${mb}`, mb, NOW.toISOString(), NOW.toISOString(), exp);
  }
  deleteMailboxData(db, ' Carl@Alpha.Test');
  const count = (sql: string, mb: string) => (db.prepare(sql).get(mb) as { n: number }).n;
  for (const [mb, expected] of [['carl@alpha.test', 0], ['dora@alpha.test', 1]] as const) {
    assert.equal(count('SELECT count(*) AS n FROM recovery_contacts WHERE mailbox = ?', mb), expected, `recovery ${mb}`);
    assert.equal(count('SELECT count(*) AS n FROM links WHERE mailbox = ?', mb), expected, `links ${mb}`);
    assert.equal(count('SELECT count(*) AS n FROM sessions WHERE mailbox = ?', mb), expected, `sessions ${mb}`);
  }
});

test('removing the last server admin throws; with two, one can go', () => {
  const db = openDatabase(':memory:');
  admins.addServerAdmin(db, 'root@ops.test', 'x', NOW);
  assert.throws(() => admins.removeServerAdmin(db, 'root@ops.test'), admins.LastServerAdminError);
  admins.addServerAdmin(db, 'second@ops.test', 'x', NOW);
  admins.removeServerAdmin(db, 'Root@Ops.test');
  assert.deepEqual(admins.listServerAdmins(db).map((r) => r.email), ['second@ops.test']);
});

test('the mailbox limit of a portal domain can be set and cleared', () => {
  const db = openDatabase(':memory:');
  domains.upsertDomain(db, 'alpha.test', 'x', NOW);
  domains.setMailboxLimit(db, 'Alpha.Test', 3, 'x', NOW);
  assert.equal(domains.getDomain(db, 'alpha.test')?.mailboxLimit, 3);
  domains.setMailboxLimit(db, 'alpha.test', null, 'x', NOW);
  assert.equal(domains.getDomain(db, 'alpha.test')?.mailboxLimit, null);
  // setting a limit on a domain only the mailserver knows creates the portal row
  domains.setMailboxLimit(db, 'gamma.test', 2, 'x', NOW);
  assert.equal(domains.getDomain(db, 'gamma.test')?.mailboxLimit, 2);
});
