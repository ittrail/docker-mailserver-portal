/**
 * The rules of the admin sign-in with the mailbox password,
 * without HTTP. A release counts only while it is strictly newer than every role row of
 * its address; a bootstrap address is released while ADMIN_SIGNIN is off; recovery is
 * blocked while a release row exists or the address is such a bootstrap address.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, migrate, schemaVersion } from '../../src/db/db.js';
import * as admins from '../../src/db/admins.js';
import { getGrant, putGrant } from '../../src/db/grants.js';
import { stepBackToV2 } from '../../src/db/step-back.js';
import { mailboxSigninAllowed, recoveryBlocked, releaseOf } from '../../src/auth/mailbox-signin.js';
import { protectedAddresses } from '../../src/auth/principal.js';
import { testConfig } from '../helpers.js';

const T0 = Date.parse('2026-11-28T10:00:00.000Z');
const at = (seconds: number, ms = 0) => new Date(T0 + seconds * 1000 + ms);

const SWITCH = testConfig({ ADMIN_MAILBOX_SIGNIN: 'on', BOOTSTRAP_SERVER_ADMINS: 'root@ops.test' });
const MAILBOX_ONLY = testConfig({ ADMIN_SIGNIN: 'off', ADMIN_MAILBOX_SIGNIN: 'on', BOOTSTRAP_SERVER_ADMINS: 'root@ops.test' });
const STACK = testConfig({ BOOTSTRAP_SERVER_ADMINS: 'root@ops.test' });
const BOTH_OFF = testConfig({ ADMIN_SIGNIN: 'off', BOOTSTRAP_SERVER_ADMINS: 'root@ops.test' });

test('v0.3 a release counts only while it is strictly newer than every role row; written with the same timestamp it does not count', () => {
  const db = openDatabase(':memory:');
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', at(0));
  putGrant(db, 'anna@alpha.test', 'root@ops.test', at(0));
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'anna@alpha.test'), false, 'the same timestamp');
  putGrant(db, 'anna@alpha.test', 'root@ops.test', at(0, 1));
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'anna@alpha.test'), true, 'one millisecond later');
  assert.equal(mailboxSigninAllowed(db, SWITCH, ' Anna@Alpha.Test '), true, 'the address as typed');
  // a further role, newer than the release
  admins.addDomainAdmin(db, 'anna@alpha.test', 'beta.test', 'root@ops.test', at(10));
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'anna@alpha.test'), false);
  putGrant(db, 'anna@alpha.test', 'root@ops.test', at(11));
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'anna@alpha.test'), true);
  // and server admin on top
  admins.addServerAdmin(db, 'anna@alpha.test', 'root@ops.test', at(20));
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'anna@alpha.test'), false);
});

test('v0.3 without a role, without a release, or with the switch off: no sign-in with the mailbox password', () => {
  const db = openDatabase(':memory:');
  putGrant(db, 'carl@alpha.test', 'root@ops.test', at(5));
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'carl@alpha.test'), false, 'a release, but no role');
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', at(0));
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'anna@alpha.test'), false, 'a role, but no release');
  putGrant(db, 'anna@alpha.test', 'root@ops.test', at(1));
  assert.equal(mailboxSigninAllowed(db, STACK, 'anna@alpha.test'), false, 'the switch is off');
  assert.deepEqual(releaseOf(db, STACK, 'anna@alpha.test'), { kind: 'granted', grantedAt: at(1).toISOString(), grantedBy: 'root@ops.test' });
});

test('v0.3 a bootstrap address is released while no sign-in service is on, computed and never stored; switching a service on ends it', () => {
  const db = openDatabase(':memory:');
  admins.addServerAdmin(db, 'root@ops.test', 'bootstrap', at(0));
  assert.deepEqual(releaseOf(db, MAILBOX_ONLY, 'root@ops.test'), { kind: 'bootstrap' });
  assert.equal(mailboxSigninAllowed(db, MAILBOX_ONLY, 'root@ops.test'), true);
  assert.equal(getGrant(db, 'root@ops.test'), null, 'nothing stored');
  assert.equal(releaseOf(db, SWITCH, 'root@ops.test'), null, 'a service is on');
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'root@ops.test'), false);
  // removed from the server admins: no role, no sign-in (and no recovery either)
  admins.addServerAdmin(db, 'other@ops.test', 'test', at(1));
  admins.removeServerAdmin(db, 'root@ops.test');
  assert.equal(mailboxSigninAllowed(db, MAILBOX_ONLY, 'root@ops.test'), false);
  assert.equal(recoveryBlocked(db, MAILBOX_ONLY, 'root@ops.test'), true);
  // an address that is not in the list is not released by the mode
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', at(2));
  assert.equal(releaseOf(db, MAILBOX_ONLY, 'anna@alpha.test'), null);
});

test('v0.3 recoveryBlocked: while a release row exists, also one that no longer counts, and for a bootstrap address in mode off', () => {
  const db = openDatabase(':memory:');
  assert.equal(recoveryBlocked(db, SWITCH, 'anna@alpha.test'), false);
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', at(0));
  putGrant(db, 'anna@alpha.test', 'root@ops.test', at(1));
  assert.equal(recoveryBlocked(db, SWITCH, 'anna@alpha.test'), true);
  admins.addDomainAdmin(db, 'anna@alpha.test', 'beta.test', 'root@ops.test', at(2));
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'anna@alpha.test'), false);
  assert.equal(recoveryBlocked(db, SWITCH, 'anna@alpha.test'), true, 'the row still stands');
  assert.equal(recoveryBlocked(db, STACK, 'anna@alpha.test'), true, 'with the switch off too');
  // the bootstrap address: in mode off, whether the switch is on or not; never with a service
  assert.equal(recoveryBlocked(db, MAILBOX_ONLY, 'root@ops.test'), true);
  assert.equal(recoveryBlocked(db, BOTH_OFF, 'root@ops.test'), true);
  assert.equal(recoveryBlocked(db, SWITCH, 'root@ops.test'), false);
});

test('a role removed and given again under schema 2, then schema 3 again: the old release does not count', () => {
  const db = openDatabase(':memory:');
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', at(0));
  putGrant(db, 'anna@alpha.test', 'root@ops.test', at(1));
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'anna@alpha.test'), true);
  stepBackToV2(db);
  assert.equal(schemaVersion(db), 2);
  // portal 0.2.0 knows no releases: it removes the role and gives it again
  admins.removeDomainAdmin(db, 'anna@alpha.test', 'alpha.test');
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', at(5));
  migrate(db);
  assert.equal(schemaVersion(db), 3);
  // the step back deletes every release, so none survives the detour
  assert.equal(getGrant(db, 'anna@alpha.test'), null, 'the step back deleted the release');
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'anna@alpha.test'), false);
  // the timestamp rule stays the net under it: a release row as old as before (a copy of the
  // database put back by hand, say) does not count against the role given under 0.2.0
  putGrant(db, 'anna@alpha.test', 'root@ops.test', at(1));
  assert.equal(mailboxSigninAllowed(db, SWITCH, 'anna@alpha.test'), false);
});

test('v0.3 protection: every bootstrap address in the given domains is protected in every mode, also after its removal from the server admins', () => {
  const db = openDatabase(':memory:');
  admins.addServerAdmin(db, 'root@ops.test', 'test', at(0));
  admins.addServerAdmin(db, 'boss@alpha.test', 'bootstrap', at(0));
  admins.removeServerAdmin(db, 'boss@alpha.test');
  for (const config of [STACK, SWITCH, MAILBOX_ONLY, BOTH_OFF]) {
    const list = testConfig({ ...envOf(config), BOOTSTRAP_SERVER_ADMINS: 'root@ops.test, Boss@Alpha.Test, not-an-address' }).bootstrapAddresses;
    assert.deepEqual(protectedAddresses(db, ['alpha.test'], list), ['boss@alpha.test'], config.adminSignin);
    assert.deepEqual(protectedAddresses(db, ['alpha.test', 'ops.test'], list), ['boss@alpha.test', 'root@ops.test']);
    assert.deepEqual(protectedAddresses(db, ['beta.test'], list), []);
  }
});

function envOf(config: ReturnType<typeof testConfig>): Record<string, string> {
  return { ADMIN_SIGNIN: config.adminSignin, ...(config.adminMailboxSignin ? { ADMIN_MAILBOX_SIGNIN: 'on' } : {}) };
}
