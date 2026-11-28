import test from 'node:test';
import assert from 'node:assert/strict';
import { aliasLines, classifyAliases, parseVirtual } from '../../src/mailserver/aliases.js';
import { accounts, parseAccounts } from '../../src/mailserver/accounts.js';
import { fixture } from '../helpers.js';

const NONE = parseAccounts('');

function classified() {
  const virtual = parseVirtual(fixture('virtual.cf'));
  const active = new Set(accounts(parseAccounts(fixture('accounts.cf'))).map((a) => a.address));
  const deactivated = new Set(accounts(parseAccounts(fixture('deactivated.cf'))).map((a) => a.address));
  const list = classifyAliases(virtual, active, deactivated, parseAccounts(fixture('accounts.cf')));
  const by = (alias: string) => list.find((a) => a.alias === alias)!;
  return { list, by };
}

test('parseVirtual: alias and targets, normalized, in file order', () => {
  const v = parseVirtual('Office@Alpha.Test  A@alpha.test, b@alpha.test,c@alpha.test\r\n# note\n\n@x.test y@z.test');
  const lines = aliasLines(v);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0]!.targets, ['a@alpha.test', 'b@alpha.test', 'c@alpha.test']);
  assert.equal(lines[0]!.alias, 'office@alpha.test');
  assert.equal(lines[1]!.alias, '@x.test');
});

test('each catch-all is catch_all with its targets', () => {
  const { list, by } = classified();
  const catchAlls = list.filter((a) => a.kind === 'catch_all');
  assert.equal(catchAlls.length, 11);
  assert.deepEqual(by('@zeta.test'), { alias: '@zeta.test', domain: 'zeta.test', kind: 'catch_all', targets: ['anna@alpha.test'], danglingTargets: [], keepsLocalCopy: null, loginPasswordOf: null });
  assert.deepEqual(by('@delta.test').targets, ['dan@delta.test']);
  assert.equal(by('@alpha.test').kind, 'catch_all');
});

test('an alias on a mailbox address is mailbox_forward with keepsLocalCopy true/false', () => {
  const { by } = classified();
  assert.equal(by('hans@alpha.test').kind, 'mailbox_forward');
  assert.equal(by('hans@alpha.test').keepsLocalCopy, true);
  assert.equal(by('gina@alpha.test').kind, 'mailbox_forward');
  assert.equal(by('gina@alpha.test').keepsLocalCopy, false);
  assert.equal(by('office@alpha.test').kind, 'alias');
  assert.equal(by('office@alpha.test').keepsLocalCopy, null);
  assert.deepEqual(by('office@alpha.test').targets, ['anna@alpha.test', 'boss@alpha.test', 'carl@alpha.test']);
});

test('dangling: a target in a known domain that is neither active mailbox nor alias; external never', () => {
  const { by, list } = classified();
  // gone@theta.test does not exist; tara@theta.test is deactivated (mail to it is refused).
  assert.deepEqual(by('team@theta.test').danglingTargets, ['gone@theta.test', 'tara@theta.test']);
  assert.deepEqual(by('news@theta.test').danglingTargets, []);
  assert.deepEqual(by('news@theta.test').targets, ['ext@example.org']);
  for (const a of list) assert.ok(!a.danglingTargets.includes('ext@example.org'));
});

test('a target in a catch-all domain is still dangling (contract: neither mailbox nor alias)', () => {
  const v = parseVirtual('x@zeta.test nobody@alpha.test\n@alpha.test info@alpha.test\n');
  const list = classifyAliases(v, new Set(['info@alpha.test']), new Set(), NONE);
  assert.deepEqual(list[0]!.danglingTargets, ['nobody@alpha.test']);
  // An alias source as target is not dangling.
  const v3 = parseVirtual('x@zeta.test office@alpha.test\noffice@alpha.test info@alpha.test\n');
  assert.deepEqual(classifyAliases(v3, new Set(['info@alpha.test']), new Set(), NONE)[0]!.danglingTargets, []);
  const v2 = parseVirtual('x@zeta.test nobody@alpha.test\n');
  const list2 = classifyAliases(v2, new Set(['info@alpha.test']), new Set(), NONE);
  assert.deepEqual(list2[0]!.danglingTargets, ['nobody@alpha.test']);
});

test('an alias on a deactivated mailbox is still mailbox_forward', () => {
  const v = parseVirtual('tara@theta.test tom@theta.test\n');
  const list = classifyAliases(v, new Set(['tom@theta.test']), new Set(['tara@theta.test']), NONE);
  assert.equal(list[0]!.kind, 'mailbox_forward');
  assert.equal(list[0]!.keepsLocalCopy, false);
});
