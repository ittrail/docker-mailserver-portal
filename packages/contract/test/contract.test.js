'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../dist/index.js');

const serverAdmin = { kind: 'server_admin', id: 'boss@ops.example' };
const system = { kind: 'system', id: 'portal' };
const domainAdmin = {
  kind: 'domain_admin',
  id: 'anna@alpha.test',
  domains: ['alpha.test', 'beta.test'],
  protectedAddresses: ['anna@alpha.test', 'boss@alpha.test'],
};
const mailbox = { kind: 'mailbox', id: 'carl@alpha.test' };

test('every task has metadata and a path', () => {
  assert.equal(c.TASK_NAMES.length, 29);
  for (const name of c.TASK_NAMES) {
    assert.ok(c.isTaskName(name));
    assert.equal(c.taskPath(name), `/v1/tasks/${name}`);
    assert.ok(c.TASKS[name].actors.length > 0, name);
    for (const kind of c.TASKS[name].actors) assert.ok(c.ACTOR_KINDS.includes(kind), `${name}: ${kind}`);
  }
  assert.equal(c.isTaskName('mailbox.format'), false);
  assert.equal(c.isTaskName('constructor'), false);
});

test('system may only read', () => {
  for (const name of c.TASK_NAMES) {
    if (c.TASKS[name].actors.includes('system')) assert.equal(c.TASKS[name].write, false, name);
  }
});

test('only verifyPassword and setPassword are open to a mailbox actor besides reading itself', () => {
  const open = c.TASK_NAMES.filter((n) => c.TASKS[n].actors.includes('mailbox')).sort();
  assert.deepEqual(open, ['mailbox.get', 'mailbox.setPassword', 'mailbox.verifyPassword']);
});

test('server-admin-only tasks', () => {
  const only = c.TASK_NAMES.filter((n) => c.TASKS[n].actors.length === 1 && c.TASKS[n].actors[0] === 'server_admin').sort();
  assert.deepEqual(only, [
    'dkim.activatePending',
    'dkim.createPending',
    'dkim.discardPending',
    'fail2ban.bans.list',
    'fail2ban.ignore.remove',
    'fail2ban.ignores.list',
    'fail2ban.settings.get',
    'fail2ban.settings.reset',
    'fail2ban.settings.set',
    'fail2ban.unban',
    'mailbox.restore',
  ]);
});

test('1.2.0: threshold tasks write except get; profile.sign is a read for the system only', () => {
  assert.equal(c.TASKS['fail2ban.settings.get'].write, false);
  assert.equal(c.TASKS['fail2ban.settings.set'].write, true);
  assert.equal(c.TASKS['fail2ban.settings.reset'].write, true);
  assert.deepEqual(c.TASKS['profile.sign'], { write: false, actors: ['system'] });
});

test('1.3.0: version, and mailbox.setQuota is a write for both kinds of admin', () => {
  assert.equal(c.CONTRACT_VERSION, '1.3.0');
  assert.deepEqual(c.TASKS['mailbox.setQuota'], { write: true, actors: ['server_admin', 'domain_admin'] });
});

test('mailbox quota: whole MiB from 10 MiB to 1 TiB', () => {
  const MiB = 1024 * 1024;
  assert.equal(c.LIMITS.QUOTA_STEP_BYTES, MiB);
  assert.equal(c.LIMITS.QUOTA_MIN_BYTES, 10 * MiB);
  assert.equal(c.LIMITS.QUOTA_MAX_BYTES, 1024 * 1024 * MiB);
  for (const ok of [10 * MiB, 11 * MiB, 5120 * MiB, 1024 * 1024 * MiB]) assert.equal(c.isValidQuotaBytes(ok), true, String(ok));
  for (const bad of [
    0, MiB, 9 * MiB, 10 * MiB - 1, 10 * MiB + 1, 10.5 * MiB, 1024 * 1024 * MiB + MiB, -10 * MiB,
    Number.NaN, Number.POSITIVE_INFINITY, '10485760', null, undefined, {}, [10 * MiB], true,
  ]) {
    assert.equal(c.isValidQuotaBytes(bad), false, String(bad));
  }
});

test('domain budget: null, or whole MiB from 10 MiB to 1024 TiB', () => {
  const MiB = 1024 * 1024;
  const TiB = 1024 * 1024 * MiB;
  assert.equal(c.LIMITS.BUDGET_MIN_BYTES, 10 * MiB);
  assert.equal(c.LIMITS.BUDGET_MAX_BYTES, 1024 * TiB);
  assert.ok(Number.isSafeInteger(c.LIMITS.BUDGET_MAX_BYTES));
  for (const ok of [null, 10 * MiB, 50 * 1024 * MiB, 1024 * TiB]) assert.equal(c.isValidBudgetBytes(ok), true, String(ok));
  for (const bad of [undefined, 0, 9 * MiB, 10 * MiB + 1, 1024 * TiB + MiB, 2.5 * MiB, '52428800', {}, false]) {
    assert.equal(c.isValidBudgetBytes(bad), false, String(bad));
  }
});

test('scope: a quota is a write on the mailbox', () => {
  const task = 'mailbox.setQuota';
  assert.deepEqual(c.checkScope(task, serverAdmin, { address: 'boss@alpha.test' }), { ok: true });
  assert.deepEqual(c.checkScope(task, domainAdmin, { address: 'carl@alpha.test' }), { ok: true });
  assert.deepEqual(c.checkScope(task, domainAdmin, { address: 'carl@gamma.test' }), { ok: false, reason: 'domain' });
  assert.deepEqual(c.checkScope(task, domainAdmin, { address: 'boss@alpha.test' }), { ok: false, reason: 'protected' });
  assert.deepEqual(c.checkScope(task, mailbox, { address: 'carl@alpha.test' }), { ok: false, reason: 'kind' });
  assert.deepEqual(c.checkScope(task, system, { address: 'carl@alpha.test' }), { ok: false, reason: 'kind' });
});

test('fail2ban thresholds', () => {
  const ok = { maxRetry: 6, findTimeSeconds: 604800, banTimeSeconds: 604800 };
  assert.equal(c.isValidThresholds(ok), true);
  assert.equal(c.isValidThresholds({ ...ok, extra: 1 }), true);
  for (const [key, min, max] of [
    ['maxRetry', 2, 100],
    ['findTimeSeconds', 600, 2592000],
    ['banTimeSeconds', 600, 31536000],
  ]) {
    assert.equal(c.isValidThresholds({ ...ok, [key]: min }), true, `${key} min`);
    assert.equal(c.isValidThresholds({ ...ok, [key]: max }), true, `${key} max`);
    assert.equal(c.isValidThresholds({ ...ok, [key]: min - 1 }), false, `${key} below`);
    assert.equal(c.isValidThresholds({ ...ok, [key]: max + 1 }), false, `${key} above`);
    assert.equal(c.isValidThresholds({ ...ok, [key]: min + 0.5 }), false, `${key} float`);
    assert.equal(c.isValidThresholds({ ...ok, [key]: String(min) }), false, `${key} string`);
    const missing = { ...ok };
    delete missing[key];
    assert.equal(c.isValidThresholds(missing), false, `${key} missing`);
  }
  for (const bad of [null, undefined, 'x', 7, [], { maxRetry: NaN, findTimeSeconds: 600, banTimeSeconds: 600 }]) {
    assert.equal(c.isValidThresholds(bad), false);
  }
  assert.equal(c.LIMITS.F2B_BANTIME_MAX_S, 365 * 86400);
  assert.equal(c.LIMITS.F2B_FINDTIME_MAX_S, 30 * 86400);
});

test('signable profile', () => {
  const profile =
    '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>PayloadType</key><string>Configuration</string></dict></plist>\n';
  assert.equal(c.isSignableProfile(profile), true);
  assert.equal(c.isSignableProfile(' ' + profile), false);
  assert.equal(c.isSignableProfile('client_random server_random params'), false);
  assert.equal(c.isSignableProfile(profile.replace('<plist', '<dict')), false);
  assert.equal(c.isSignableProfile(profile.replace('<key>PayloadType</key>', '')), false);
  assert.equal(c.isSignableProfile(profile.replace('Configuration', 'x\u0000y')), false);
  assert.equal(c.isSignableProfile(123), false);
  assert.equal(c.LIMITS.PROFILE_MAX_BYTES, 32768);
  const filler = (bytes) => profile.replace('</dict>', `<!--${'a'.repeat(bytes - Buffer.byteLength(profile) - 7)}--></dict>`);
  assert.equal(Buffer.byteLength(filler(32768)), 32768);
  assert.equal(c.isSignableProfile(filler(32768)), true);
  assert.equal(c.isSignableProfile(filler(32769)), false);
  // The limit counts bytes, not characters: 17000 times "ä" is 34000 bytes.
  const umlauts = profile.replace('</dict>', `<!--${'ä'.repeat(17000)}--></dict>`);
  assert.ok(umlauts.length < 32768);
  assert.equal(c.isSignableProfile(umlauts), false);
});

test('every error code has an HTTP status', () => {
  for (const code of c.ERROR_CODES) assert.equal(typeof c.HTTP_STATUS[code], 'number', code);
  assert.equal(c.HTTP_STATUS.READ_ONLY, 423);
});

test('domains', () => {
  for (const ok of ['example.com', 'test.local', 'host1.home.example.at', 'a-b.example.co.at', 'xn--bcher-kva.example']) {
    assert.equal(c.isValidDomain(ok), true, ok);
  }
  for (const bad of ['', 'localhost', 'Example.com', 'a..b', '-a.example', 'a-.example', 'a_b.example', 'example.com.', ' example.com', 'a.' + 'b'.repeat(64) + '.com', 'exa mple.com', 'example.com;rm']) {
    assert.equal(c.isValidDomain(bad), false, JSON.stringify(bad));
  }
});

test('addresses', () => {
  for (const ok of ['a@example.com', 'first.last@example.com', 'a_b-c@test.local', 'tag+x@example.com', 'x%y@example.com']) {
    assert.equal(c.isSafeAddress(ok), true, ok);
  }
  for (const bad of ['', 'a', '@example.com', 'a@', 'a@@example.com', 'a@b@example.com', 'A@example.com', '.a@example.com', 'a.@example.com', 'a..b@example.com', 'a b@example.com', "a'b@example.com", 'a|b@example.com', 'a$(id)@example.com', 'a@example', 'a\n@example.com', 'a@example.com\n', 'x'.repeat(65) + '@example.com']) {
    assert.equal(c.isSafeAddress(bad), false, JSON.stringify(bad));
  }
  assert.equal(c.isNewAddress('first.last@example.com'), true);
  assert.equal(c.isNewAddress('a@example.com'), true);
  for (const bad of ['tag+x@example.com', '-a@example.com', 'a-@example.com', '_a@example.com', 'a..b@example.com', 'x%y@example.com', 'A@example.com']) {
    assert.equal(c.isNewAddress(bad), false, bad);
  }
});

test('alias sources and catch-alls', () => {
  assert.equal(c.isCatchAll('@example.com'), true);
  assert.equal(c.isCatchAll('a@example.com'), false);
  assert.equal(c.isCatchAll('@'), false);
  assert.equal(c.isAliasSource('@example.com'), true);
  assert.equal(c.isAliasSource('info@example.com'), true);
  assert.equal(c.isAliasSource('info'), false);
  assert.equal(c.domainOf('@example.com'), 'example.com');
  assert.equal(c.domainOf('a@example.com'), 'example.com');
  assert.equal(c.domainOf('nothing'), '');
  assert.equal(c.normalize('  Info@Example.COM '), 'info@example.com');
});

test('password shape', () => {
  assert.equal(c.isValidPasswordShape('correct horse'), true);
  assert.equal(c.isValidPasswordShape('a'.repeat(12)), true);
  assert.equal(c.isValidPasswordShape('a'.repeat(128)), true);
  assert.equal(c.isValidPasswordShape('P@ss w0rd!{}|"\'$`\\'), true);
  for (const bad of ['a'.repeat(11), 'a'.repeat(129), ' leading space1', 'trailing space1 ', 'umlaut-passwört1', 'tab\tinside-pass', 'new\nline-passwd', '', 12345678901234]) {
    assert.equal(c.isValidPasswordShape(bad), false, JSON.stringify(bad));
  }
});

test('ips and networks', () => {
  for (const ok of ['203.0.113.7', '2001:db8::1', '::1']) assert.equal(c.isValidIp(ok), true, ok);
  for (const bad of ['', '203.0.113', '203.0.113.256', '203.0.113.7/32', 'fe80::1%eth0', '[::1]', 'example.com', '1.2.3.4; id']) {
    assert.equal(c.isValidIp(bad), false, bad);
  }
  for (const ok of ['203.0.113.7', '203.0.113.0/24', '10.20.0.0/16', '2001:db8::/32', '2001:db8::1/128']) {
    assert.equal(c.isValidIpOrCidr(ok), true, ok);
  }
  for (const bad of ['0.0.0.0/0', '10.0.0.0/8', '10.0.0.0/15', '10.0.0.0/33', '2001:db8::/31', '::/0', '203.0.113.0/', '203.0.113.0/2x', '203.0.113.0/24/1']) {
    assert.equal(c.isValidIpOrCidr(bad), false, bad);
  }
  assert.equal(c.isValidIpPrefix('203.0.113.'), true);
  assert.equal(c.isValidIpPrefix('2001:db8:'), true);
  assert.equal(c.isValidIpPrefix('203.0.113.*'), false);
});

test('selectors, trash ids, paging, filters', () => {
  assert.equal(c.isValidSelector('mail202611'), true);
  assert.equal(c.isValidSelector('mail-2026'), false);
  assert.equal(c.isValidSelector('../x'), false);
  assert.equal(c.isValidTrashId('20261125-ab12cd34'), true);
  assert.equal(c.isValidTrashId('../../etc'), false);
  assert.equal(c.isValidTrashId('short'), false);
  assert.equal(c.isValidPage(1), true);
  assert.equal(c.isValidPage(0), false);
  assert.equal(c.isValidPage(1.5), false);
  assert.equal(c.isValidPageSize(200), true);
  assert.equal(c.isValidPageSize(201), false);
  assert.equal(c.isValidLoginFilter('info@example.com'), true);
  assert.equal(c.isValidLoginFilter('info@example.com OR 1=1'), false);
  assert.equal(c.isValidJailName('postfix-sasl'), true);
  assert.equal(c.isValidJailName('postfix sasl'), false);
});

test('scope: server admin and system', () => {
  assert.deepEqual(c.checkScope('mailbox.delete', serverAdmin, { address: 'x@gamma.test' }), { ok: true });
  assert.deepEqual(c.checkScope('alias.addTarget', serverAdmin, { alias: '@gamma.test' }), { ok: true });
  assert.deepEqual(c.checkScope('mailbox.get', system, { address: 'x@gamma.test' }), { ok: true });
  assert.deepEqual(c.checkScope('mailbox.setPassword', system, { address: 'x@gamma.test' }), { ok: false, reason: 'kind' });
  assert.deepEqual(c.checkScope('fail2ban.unban', system, {}), { ok: false, reason: 'kind' });
});

test('scope: domain admin stays inside own domains', () => {
  assert.deepEqual(c.checkScope('mailbox.create', domainAdmin, { address: 'new@alpha.test' }), { ok: true });
  assert.deepEqual(c.checkScope('mailbox.create', domainAdmin, { address: 'new@beta.test' }), { ok: true });
  assert.deepEqual(c.checkScope('mailbox.create', domainAdmin, { address: 'new@gamma.test' }), { ok: false, reason: 'domain' });
  assert.deepEqual(c.checkScope('mailboxes.list', domainAdmin, { domain: 'gamma.test' }), { ok: false, reason: 'domain' });
  assert.deepEqual(c.checkScope('mailboxes.list', domainAdmin, {}), { ok: true });
  assert.deepEqual(c.checkScope('dkim.get', domainAdmin, { domain: 'alpha.test' }), { ok: true });
  assert.deepEqual(c.checkScope('dkim.createPending', domainAdmin, { domain: 'alpha.test' }), { ok: false, reason: 'kind' });
  assert.deepEqual(c.checkScope('fail2ban.bans.list', domainAdmin, {}), { ok: false, reason: 'kind' });
  assert.deepEqual(c.checkScope('mailbox.restore', domainAdmin, {}), { ok: false, reason: 'kind' });
  // a sub-domain or a look-alike is a different domain
  assert.deepEqual(c.checkScope('mailbox.create', domainAdmin, { address: 'x@sub.alpha.test' }), { ok: false, reason: 'domain' });
  assert.deepEqual(c.checkScope('mailbox.create', domainAdmin, { address: 'x@notalpha.test' }), { ok: false, reason: 'domain' });
  assert.deepEqual(c.checkScope('alias.addTarget', domainAdmin, { alias: 'nodomain' }), { ok: false, reason: 'domain' });
});

test('scope: domain admin, protected addresses and catch-alls', () => {
  assert.deepEqual(c.checkScope('mailbox.setPassword', domainAdmin, { address: 'boss@alpha.test' }), { ok: false, reason: 'protected' });
  assert.deepEqual(c.checkScope('mailbox.create', domainAdmin, { address: 'boss@alpha.test' }), { ok: false, reason: 'protected' });
  assert.deepEqual(c.checkScope('mailbox.delete', domainAdmin, { address: 'anna@alpha.test' }), { ok: false, reason: 'protected' });
  assert.deepEqual(c.checkScope('alias.addTarget', domainAdmin, { alias: 'boss@alpha.test' }), { ok: false, reason: 'protected' });
  assert.deepEqual(c.checkScope('alias.removeTarget', domainAdmin, { alias: 'boss@alpha.test' }), { ok: false, reason: 'protected' });
  // reading a protected mailbox is allowed
  assert.deepEqual(c.checkScope('mailbox.get', domainAdmin, { address: 'boss@alpha.test' }), { ok: true });
  assert.deepEqual(c.checkScope('aliases.pointingTo', domainAdmin, { address: 'boss@alpha.test' }), { ok: true });
  // catch-all: visible, not changeable
  assert.deepEqual(c.checkScope('alias.addTarget', domainAdmin, { alias: '@alpha.test' }), { ok: false, reason: 'catch_all' });
  assert.deepEqual(c.checkScope('alias.removeTarget', domainAdmin, { alias: '@alpha.test' }), { ok: false, reason: 'catch_all' });
  assert.deepEqual(c.checkScope('alias.addTarget', domainAdmin, { alias: '@gamma.test' }), { ok: false, reason: 'domain' });
  assert.deepEqual(c.checkScope('alias.addTarget', domainAdmin, { alias: 'info@alpha.test' }), { ok: true });
});

test('scope: mailbox actor only reaches itself', () => {
  assert.deepEqual(c.checkScope('mailbox.verifyPassword', mailbox, { address: 'carl@alpha.test' }), { ok: true });
  assert.deepEqual(c.checkScope('mailbox.setPassword', mailbox, { address: 'carl@alpha.test' }), { ok: true });
  assert.deepEqual(c.checkScope('mailbox.setPassword', mailbox, { address: 'dora@alpha.test' }), { ok: false, reason: 'not_self' });
  assert.deepEqual(c.checkScope('mailbox.get', mailbox, {}), { ok: false, reason: 'not_self' });
  assert.deepEqual(c.checkScope('mailbox.get', mailbox, { address: 'carl@alpha.test', domain: 'alpha.test' }), { ok: false, reason: 'not_self' });
  assert.deepEqual(c.checkScope('mailbox.delete', mailbox, { address: 'carl@alpha.test' }), { ok: false, reason: 'kind' });
  assert.deepEqual(c.checkScope('aliases.list', mailbox, {}), { ok: false, reason: 'kind' });
});

test('list visibility', () => {
  assert.equal(c.domainVisibleTo(serverAdmin, 'gamma.test'), true);
  assert.equal(c.domainVisibleTo(system, 'gamma.test'), true);
  assert.equal(c.domainVisibleTo(domainAdmin, 'beta.test'), true);
  assert.equal(c.domainVisibleTo(domainAdmin, 'gamma.test'), false);
  assert.equal(c.domainVisibleTo(mailbox, 'alpha.test'), true);
  assert.equal(c.domainVisibleTo(mailbox, 'beta.test'), false);
});
