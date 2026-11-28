import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkScope } from '@mailadmin/contract';
import { openDatabase } from '../../src/db/db.js';
import * as admins from '../../src/db/admins.js';
import { resolveAdmin, protectedAddresses, ensureBootstrapAdmins } from '../../src/auth/principal.js';
import { actorFor } from '../../src/auth/actor.js';

const now = new Date('2026-11-25T10:00:00Z');

test('an admin registered as "Anna@Alpha.Test " who signs in as anna@ALPHA.test is domain admin', () => {
  const db = openDatabase(':memory:');
  admins.addDomainAdmin(db, 'Anna@Alpha.Test ', 'Alpha.Test', 'root@ops.test', now);
  assert.deepEqual(resolveAdmin(db, 'anna@ALPHA.test'), { kind: 'domain_admin', email: 'anna@alpha.test', domains: ['alpha.test'] });
  assert.deepEqual(resolveAdmin(db, ' ANNA@alpha.test'), { kind: 'domain_admin', email: 'anna@alpha.test', domains: ['alpha.test'] });
});

test('BOOTSTRAP_SERVER_ADMINS " Root@Ops.Test ,x@y.test" gives two normalized server admins; a second start adds no duplicate', () => {
  const db = openDatabase(':memory:');
  ensureBootstrapAdmins(db, ' Root@Ops.Test ,x@y.test', now);
  assert.deepEqual(admins.listServerAdmins(db).map((a) => a.email), ['root@ops.test', 'x@y.test']);
  ensureBootstrapAdmins(db, ' Root@Ops.Test ,x@y.test', now);
  ensureBootstrapAdmins(db, 'ROOT@OPS.TEST', now);
  assert.deepEqual(admins.listServerAdmins(db).map((a) => a.email), ['root@ops.test', 'x@y.test']);
});

test('ensureBootstrapAdmins never removes, and skips entries that are no address', () => {
  const db = openDatabase(':memory:');
  admins.addServerAdmin(db, 'kept@ops.test', 'test', now);
  ensureBootstrapAdmins(db, 'root@ops.test, , not-an-address,', now);
  assert.deepEqual(admins.listServerAdmins(db).map((a) => a.email), ['kept@ops.test', 'root@ops.test']);
  ensureBootstrapAdmins(db, '', now);
  assert.equal(admins.listServerAdmins(db).length, 2);
});

test('server admin wins over domain admin; a domain admin without domain is none; an unknown person is none', () => {
  const db = openDatabase(':memory:');
  admins.addServerAdmin(db, 'boss@alpha.test', 'test', now);
  admins.addDomainAdmin(db, 'boss@alpha.test', 'alpha.test', 'test', now);
  assert.deepEqual(resolveAdmin(db, 'boss@alpha.test'), { kind: 'server_admin', email: 'boss@alpha.test' });
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'test', now);
  admins.removeDomainAdmin(db, 'anna@alpha.test', 'alpha.test');
  assert.deepEqual(resolveAdmin(db, 'anna@alpha.test'), { kind: 'none', email: 'anna@alpha.test' });
  assert.deepEqual(resolveAdmin(db, 'nobody@ext.test'), { kind: 'none', email: 'nobody@ext.test' });
});

test('actorFor a domain admin of alpha.test and beta.test: exactly those domains, the admin addresses inside them protected', () => {
  const db = openDatabase(':memory:');
  admins.addServerAdmin(db, 'boss@alpha.test', 'test', now);
  admins.addServerAdmin(db, 'root@ops.test', 'test', now);
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'boss@alpha.test', now);
  admins.addDomainAdmin(db, 'anna@alpha.test', 'beta.test', 'boss@alpha.test', now);
  admins.addDomainAdmin(db, 'mia@beta.test', 'beta.test', 'boss@alpha.test', now);
  admins.addDomainAdmin(db, 'karl@gamma.test', 'gamma.test', 'boss@alpha.test', now);
  const principal = resolveAdmin(db, 'anna@alpha.test');
  const actor = actorFor(principal, db, '203.0.113.9', []);
  assert.equal(actor.kind, 'domain_admin');
  if (actor.kind !== 'domain_admin') return;
  assert.equal(actor.id, 'anna@alpha.test');
  assert.equal(actor.ip, '203.0.113.9');
  assert.deepEqual(actor.domains, ['alpha.test', 'beta.test']);
  assert.ok(actor.protectedAddresses.includes('boss@alpha.test'));
  assert.ok(actor.protectedAddresses.includes('anna@alpha.test'), 'the own address');
  assert.ok(actor.protectedAddresses.includes('mia@beta.test'));
  assert.ok(!actor.protectedAddresses.some((a) => a.endsWith('@gamma.test')));
  assert.ok(!actor.protectedAddresses.includes('root@ops.test'));
  assert.deepEqual(protectedAddresses(db, ['alpha.test', 'beta.test'], []), actor.protectedAddresses);

  const refused = checkScope('mailbox.setPassword', actor, { address: 'boss@alpha.test' });
  assert.deepEqual(refused, { ok: false, reason: 'protected' });
  assert.deepEqual(checkScope('mailbox.setPassword', actor, { address: 'carl@alpha.test' }), { ok: true });
  assert.deepEqual(checkScope('mailbox.setPassword', actor, { address: 'karl@gamma.test' }), { ok: false, reason: 'domain' });
});

test('actorFor server admin and mailbox; none has no actor', () => {
  const db = openDatabase(':memory:');
  assert.deepEqual(actorFor({ kind: 'server_admin', email: 'root@ops.test' }, db, '198.51.100.1', []), {
    kind: 'server_admin',
    id: 'root@ops.test',
    ip: '198.51.100.1',
  });
  assert.deepEqual(actorFor({ kind: 'mailbox', address: 'carl@alpha.test' }, db, '198.51.100.1', []), {
    kind: 'mailbox',
    id: 'carl@alpha.test',
    ip: '198.51.100.1',
  });
  assert.throws(() => actorFor({ kind: 'none', email: 'x@y.test' }, db, '198.51.100.1', []));
});

test('the last server admin cannot be removed; with two, removing one works', () => {
  const db = openDatabase(':memory:');
  admins.addServerAdmin(db, 'root@ops.test', 'test', now);
  assert.throws(() => admins.removeServerAdmin(db, 'root@ops.test'), admins.LastServerAdminError);
  admins.addServerAdmin(db, 'boss@alpha.test', 'test', now);
  assert.equal(admins.removeServerAdmin(db, 'ROOT@ops.test'), true);
  assert.deepEqual(resolveAdmin(db, 'root@ops.test'), { kind: 'none', email: 'root@ops.test' });
});
