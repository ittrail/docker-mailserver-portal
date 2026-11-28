import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRequest } from '../../src/tasks/params.js';
import { TaskError } from '../../src/http/errors.js';

const admin = { kind: 'server_admin', id: 'root@ops.test' };
const anna = { kind: 'domain_admin', id: 'anna@alpha.test', domains: ['alpha.test'], protectedAddresses: ['boss@alpha.test'] };

function invalid(fn: () => unknown, field?: string): TaskError {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof TaskError, String(e));
    assert.equal(e.code, 'INVALID_INPUT');
    if (field !== undefined) assert.equal(e.details?.field, field);
    return e;
  }
  assert.fail('expected INVALID_INPUT');
}

test('body must be an object with actor and params only', () => {
  invalid(() => parseRequest('status.get', undefined), 'body');
  invalid(() => parseRequest('status.get', []), 'body');
  invalid(() => parseRequest('status.get', 'x'), 'body');
  invalid(() => parseRequest('status.get', { params: {} }), 'actor');
  invalid(() => parseRequest('status.get', { actor: admin, params: {}, extra: 1 }), 'extra');
  // params may be omitted for tasks without parameters
  assert.deepEqual(parseRequest('status.get', { actor: admin }).params, {});
});

test('actor shapes', () => {
  invalid(() => parseRequest('status.get', { actor: { kind: 'root', id: 'x@y.test' } }), 'actor.kind');
  invalid(() => parseRequest('status.get', { actor: { kind: 'system', id: 'other' } }), 'actor.id');
  invalid(() => parseRequest('status.get', { actor: { kind: 'server_admin', id: 'no-at-sign' } }), 'actor.id');
  invalid(() => parseRequest('status.get', { actor: { ...admin, extra: true } }), 'actor.extra');
  invalid(() => parseRequest('status.get', { actor: { ...admin, ip: '1.2.3.999' } }), 'actor.ip');
  invalid(() => parseRequest('domains.list', { actor: { ...anna, domains: [] } }), 'actor.domains');
  invalid(() => parseRequest('domains.list', { actor: { ...anna, domains: ['not a domain'] } }), 'actor.domains');
  invalid(() => parseRequest('domains.list', { actor: { ...anna, protectedAddresses: 'boss@alpha.test' } }), 'actor.protectedAddresses');
  invalid(() => parseRequest('domains.list', { actor: { ...anna, protectedAddresses: ['x;rm -rf /@alpha.test'] } }), 'actor.protectedAddresses');
  invalid(() => parseRequest('domains.list', { actor: { kind: 'domain_admin', id: 'anna@alpha.test', domains: ['alpha.test'] } }), 'actor.protectedAddresses');
  invalid(() => parseRequest('mailbox.get', { actor: { kind: 'mailbox', id: 'not an address' }, params: { address: 'x@alpha.test' } }), 'actor.id');
});

test('actor values are normalized', () => {
  const p = parseRequest('domains.list', {
    actor: { kind: 'domain_admin', id: ' Anna@Alpha.TEST ', domains: [' Alpha.Test'], protectedAddresses: ['Boss@Alpha.test '], ip: ' 2001:DB8:0::1 ' },
    params: {},
  });
  assert.deepEqual(p.actor, { kind: 'domain_admin', id: 'anna@alpha.test', domains: ['alpha.test'], protectedAddresses: ['boss@alpha.test'], ip: '2001:db8::1' });
});

test('unknown params are rejected', () => {
  invalid(() => parseRequest('mailbox.get', { actor: admin, params: { address: 'x@alpha.test', more: 1 } }), 'more');
  invalid(() => parseRequest('status.get', { actor: admin, params: { a: 1 } }), 'a');
  invalid(() => parseRequest('status.get', { actor: admin, params: [] }), 'params');
});

test('addresses are normalized before anything else; passwords are not touched', () => {
  const p = parseRequest('mailbox.setPassword', { actor: admin, params: { address: ' X@Alpha.Test', password: '  Abc def ghi jkl  '.trim() + 'X' } });
  assert.deepEqual(p.params, { address: 'x@alpha.test', password: 'Abc def ghi jklX' });
  assert.deepEqual(p.target, { address: 'x@alpha.test' });
});

test('password shape: 11 characters → INVALID_INPUT field password, message without the password', () => {
  const pw = 'Elevenchars';
  assert.equal(pw.length, 11);
  const e = invalid(() => parseRequest('mailbox.setPassword', { actor: admin, params: { address: 'x@alpha.test', password: pw } }), 'password');
  assert.ok(!e.message.includes(pw));
  assert.ok(!JSON.stringify(e.details).includes(pw));
  invalid(() => parseRequest('mailbox.create', { actor: admin, params: { address: 'x@alpha.test', password: 'a'.repeat(129) } }), 'password');
  invalid(() => parseRequest('mailbox.create', { actor: admin, params: { address: 'x@alpha.test', password: ' leadingspace1' } }), 'password');
  invalid(() => parseRequest('mailbox.create', { actor: admin, params: { address: 'x@alpha.test', password: 'umlaut-ä-123456' } }), 'password');
  invalid(() => parseRequest('mailbox.restore', { actor: admin, params: { trashId: '20261125-abcdefgh', password: 'short' } }), 'password');
});

test('verifyPassword accepts any current password without control characters', () => {
  const p = parseRequest('mailbox.verifyPassword', { actor: { kind: 'mailbox', id: 'x@alpha.test' }, params: { address: 'x@alpha.test', password: 'short' } });
  assert.equal((p.params as { password: string }).password, 'short');
  invalid(() => parseRequest('mailbox.verifyPassword', { actor: { kind: 'mailbox', id: 'x@alpha.test' }, params: { address: 'x@alpha.test', password: '' } }), 'password');
  invalid(() => parseRequest('mailbox.verifyPassword', { actor: { kind: 'mailbox', id: 'x@alpha.test' }, params: { address: 'x@alpha.test', password: 'a\nb' } }), 'password');
  invalid(() => parseRequest('mailbox.verifyPassword', { actor: { kind: 'mailbox', id: 'x@alpha.test' }, params: { address: 'x@alpha.test', password: 'a'.repeat(1025) } }), 'password');
});

test('create uses the strict rule for new addresses; existing targets the safe rule', () => {
  invalid(() => parseRequest('mailbox.create', { actor: admin, params: { address: 'a+b@alpha.test', password: 'Long-enough-pw-1' } }), 'address');
  invalid(() => parseRequest('mailbox.create', { actor: admin, params: { address: '-x@alpha.test', password: 'Long-enough-pw-1' } }), 'address');
  assert.equal((parseRequest('mailbox.get', { actor: admin, params: { address: 'a+b@alpha.test' } }).params as { address: string }).address, 'a+b@alpha.test');
});

test('shell metacharacters, ../, newlines and NUL bytes are refused everywhere', () => {
  const evil = ['x;rm -rf /@alpha.test', '../x@alpha.test', 'x@alpha.test\n', 'x@alpha.test\u0000', '$(id)@alpha.test', 'x@../../etc', 'x y@alpha.test', '`id`@alpha.test'];
  for (const value of evil) {
    invalid(() => parseRequest('mailbox.get', { actor: admin, params: { address: value } }), 'address');
    invalid(() => parseRequest('alias.addTarget', { actor: admin, params: { alias: value, target: 'a@b.test' } }), 'alias');
    invalid(() => parseRequest('alias.addTarget', { actor: admin, params: { alias: 'a@alpha.test', target: value } }), 'target');
  }
  invalid(() => parseRequest('dkim.get', { actor: admin, params: { domain: '../etc' } }), 'domain');
  invalid(() => parseRequest('dkim.get', { actor: admin, params: { domain: 'alpha.test;id' } }), 'domain');
  invalid(() => parseRequest('mailbox.restore', { actor: admin, params: { trashId: '../x', password: 'Long-enough-pw-1' } }), 'trashId');
  invalid(() => parseRequest('fail2ban.unban', { actor: admin, params: { ip: '1.2.3.4;id', mode: 'once' } }), 'ip');
});

test('aliases: catch-all or safe address as source, safe address as target', () => {
  const p = parseRequest('alias.addTarget', { actor: admin, params: { alias: ' @Alpha.Test', target: 'Ext@Example.ORG' } });
  assert.deepEqual(p.params, { alias: '@alpha.test', target: 'ext@example.org' });
  assert.deepEqual(p.target, { alias: '@alpha.test' });
  invalid(() => parseRequest('alias.addTarget', { actor: admin, params: { alias: 'x@alpha.test', target: '@beta.test' } }), 'target');
  invalid(() => parseRequest('alias.removeTarget', { actor: admin, params: { alias: 'x@alpha.test' } }), 'target');
});

test('fail2ban.unban: single IP for once/until_restart, IP or network for permanent', () => {
  assert.deepEqual(parseRequest('fail2ban.unban', { actor: admin, params: { ip: '203.0.113.7', mode: 'once' } }).params, { ip: '203.0.113.7', mode: 'once' });
  invalid(() => parseRequest('fail2ban.unban', { actor: admin, params: { ip: '203.0.113.0/24', mode: 'once' } }), 'ip');
  invalid(() => parseRequest('fail2ban.unban', { actor: admin, params: { ip: '203.0.113.0/24', mode: 'until_restart' } }), 'ip');
  assert.deepEqual(parseRequest('fail2ban.unban', { actor: admin, params: { ip: '203.0.113.0/24', mode: 'permanent' } }).params, { ip: '203.0.113.0/24', mode: 'permanent' });
  invalid(() => parseRequest('fail2ban.unban', { actor: admin, params: { ip: '10.0.0.0/8', mode: 'permanent' } }), 'ip');
  invalid(() => parseRequest('fail2ban.unban', { actor: admin, params: { ip: '1.2.3.4', mode: 'forever' } }), 'mode');
  assert.deepEqual(parseRequest('fail2ban.unban', { actor: admin, params: { ip: '2001:DB8::0:1', mode: 'once' } }).params, { ip: '2001:db8::1', mode: 'once' });
  assert.equal(parseRequest('fail2ban.unban', { actor: admin, params: { ip: '1.2.3.4', mode: 'once' } }).trailTarget, '1.2.3.4');
});

test('fail2ban.bans.list filter, page and pageSize', () => {
  const p = parseRequest('fail2ban.bans.list', { actor: admin, params: { filter: { ip: '203.0.113.', login: 'Info@Alpha.Test', domain: 'Alpha.Test', jail: 'dovecot' }, page: 2, pageSize: 50 } });
  assert.deepEqual(p.params, { filter: { ip: '203.0.113.', login: 'info@alpha.test', domain: 'alpha.test', jail: 'dovecot' }, page: 2, pageSize: 50 });
  invalid(() => parseRequest('fail2ban.bans.list', { actor: admin, params: { pageSize: 201 } }), 'pageSize');
  invalid(() => parseRequest('fail2ban.bans.list', { actor: admin, params: { page: 0 } }), 'page');
  invalid(() => parseRequest('fail2ban.bans.list', { actor: admin, params: { filter: { other: 1 } } }), 'filter.other');
  invalid(() => parseRequest('fail2ban.bans.list', { actor: admin, params: { filter: { ip: '1.2.3.4/8' } } }), 'filter.ip');
  invalid(() => parseRequest('fail2ban.bans.list', { actor: admin, params: { filter: { jail: 'Dovecot!' } } }), 'filter.jail');
});

test('fail2ban.ignore.remove scope', () => {
  assert.deepEqual(parseRequest('fail2ban.ignore.remove', { actor: admin, params: { ip: '10.1.0.0/16', scope: 'permanent' } }).params, { ip: '10.1.0.0/16', scope: 'permanent' });
  invalid(() => parseRequest('fail2ban.ignore.remove', { actor: admin, params: { ip: '10.1.0.0/16', scope: 'all' } }), 'scope');
});

test('list tasks take an optional domain that becomes the scope target', () => {
  assert.deepEqual(parseRequest('mailboxes.list', { actor: admin, params: {} }).target, {});
  assert.deepEqual(parseRequest('mailboxes.list', { actor: admin, params: { domain: 'Beta.Test' } }).target, { domain: 'beta.test' });
  assert.deepEqual(parseRequest('trash.list', { actor: admin, params: { domain: 'beta.test' } }).target, { domain: 'beta.test' });
  assert.deepEqual(parseRequest('aliases.pointingTo', { actor: admin, params: { address: 'x@beta.test' } }).target, { address: 'x@beta.test' });
  assert.deepEqual(parseRequest('mailbox.restore', { actor: admin, params: { trashId: '20261125-abcdefgh', password: 'Long-enough-pw-1' } }).target, {});
});

test('wrong types are refused, not coerced', () => {
  invalid(() => parseRequest('mailbox.get', { actor: admin, params: { address: 42 } }), 'address');
  invalid(() => parseRequest('mailbox.get', { actor: admin, params: { address: ['x@alpha.test'] } }), 'address');
  invalid(() => parseRequest('fail2ban.bans.list', { actor: admin, params: { page: '2' } }), 'page');
  invalid(() => parseRequest('mailbox.get', { actor: admin, params: {} }), 'address');
});
