import test from 'node:test';
import assert from 'node:assert/strict';
import { accounts, findAccount, hashOf, isAccount, parseAccounts, serializeAccounts, withAppended, withHash, without } from '../../src/mailserver/accounts.js';
import { parseVirtual, serializeVirtual } from '../../src/mailserver/aliases.js';
import { fixture } from '../helpers.js';

function variants(text: string): Record<string, string> {
  const noFinal = text.endsWith('\n') ? text.slice(0, -1) : text;
  return {
    asIs: text,
    withFinalNewline: noFinal + '\n',
    withoutFinalNewline: noFinal,
    crlf: noFinal.replace(/\n/g, '\r\n'),
    crlfWithFinal: noFinal.replace(/\n/g, '\r\n') + '\r\n',
    twoFinalNewlines: noFinal + '\n\n',
    latin1Comment: '# Café ü\n' + noFinal,
  };
}

test('parse∘serialize is the identity for every fixture and variant', () => {
  for (const name of ['accounts.cf', 'deactivated.cf']) {
    for (const [kind, text] of Object.entries(variants(fixture(name)))) {
      assert.equal(serializeAccounts(parseAccounts(text)), text, `${name} ${kind}`);
    }
  }
  for (const [kind, text] of Object.entries(variants(fixture('virtual.cf')))) {
    assert.equal(serializeVirtual(parseVirtual(text)), text, `virtual.cf ${kind}`);
  }
  for (const text of ['', '\n', 'a@b.test|h', '\r\n', '   ', '#only a comment']) {
    assert.equal(serializeAccounts(parseAccounts(text)), text, JSON.stringify(text));
    assert.equal(serializeVirtual(parseVirtual(text)), text, JSON.stringify(text));
  }
});

test('the fixture parses to the right accounts; comment and blank lines are kept as raw', () => {
  const file = parseAccounts(fixture('accounts.cf'));
  assert.equal(file.endsWithNewline, false);
  const list = accounts(file);
  assert.equal(list.length, 19);
  assert.equal(file.lines.filter((l) => !isAccount(l)).length, 2);
  assert.equal(new Set(list.map((a) => a.address)).size, 19);
  const info = findAccount(file, 'info@alpha.test')!;
  assert.ok(info.rest.includes('|userdb_quota_rule'), 'the third field stays in rest');
  assert.equal(hashOf(info).startsWith('{SHA512-CRYPT}$6$'), true);
  assert.ok(!hashOf(info).includes('|'));
});

test('addresses are compared normalized; the raw line is kept', () => {
  const file = parseAccounts('Info@Alpha.TEST|{SHA512-CRYPT}$6$a$b\r\n  # x\n');
  const a = findAccount(file, 'info@alpha.test')!;
  assert.equal(a.address, 'info@alpha.test');
  assert.equal(a.raw, 'Info@Alpha.TEST|{SHA512-CRYPT}$6$a$b\r');
  assert.equal(hashOf(a), '{SHA512-CRYPT}$6$a$b');
});

test('withHash changes only the hash of that one line; third field, CR and the rest stay; the result ends with \\n', () => {
  const text = fixture('accounts.cf');
  assert.equal(text.endsWith('\n'), false, 'the fixture has no final newline');
  const file = parseAccounts(text);
  const next = serializeAccounts(withHash(file, 'info@alpha.test', '{SHA512-CRYPT}$6$new$NEW'));
  const before = text.split('\n');
  const after = next.split('\n');
  assert.equal(after.length, before.length + 1);
  assert.equal(after.at(-1), '', 'exactly one final newline');
  assert.notEqual(after.at(-2), '');
  for (let i = 0; i < before.length; i++) {
    if (before[i]!.startsWith('info@')) assert.equal(after[i], 'info@alpha.test|{SHA512-CRYPT}$6$new$NEW|userdb_quota_rule=*:storage=1G');
    else assert.equal(after[i], before[i]);
  }
  const crlf = parseAccounts('a@b.test|old|x\r\nc@d.test|old2\r\n');
  assert.equal(serializeAccounts(withHash(crlf, 'a@b.test', 'NEW')), 'a@b.test|NEW|x\r\nc@d.test|old2\r\n');
  assert.throws(() => withHash(file, 'nobody@alpha.test', 'x'));
});

test('withAppended keeps the line ending, always ends with \\n; parses to old accounts plus one', () => {
  const cases: Array<[string, string]> = [
    ['a@b.test|h1', 'a@b.test|h1\nn@b.test|h2\n'],
    ['a@b.test|h1\n', 'a@b.test|h1\nn@b.test|h2\n'],
    ['a@b.test|h1\r\n', 'a@b.test|h1\r\nn@b.test|h2\r\n'],
    ['', 'n@b.test|h2\n'],
    ['# only a comment', '# only a comment\nn@b.test|h2\n'],
    ['a@b.test|h1\n\n', 'a@b.test|h1\n\nn@b.test|h2\n'],
  ];
  for (const [before, expected] of cases) {
    const next = serializeAccounts(withAppended(parseAccounts(before), 'n@b.test|h2'));
    assert.equal(next, expected, JSON.stringify(before));
    assert.equal(accounts(parseAccounts(next)).length, accounts(parseAccounts(before)).length + 1);
  }
});

test('without removes exactly that line and returns it verbatim', () => {
  const text = fixture('accounts.cf');
  const { file, removed } = without(parseAccounts(text), 'carl@alpha.test');
  assert.ok(removed.raw.startsWith('carl@alpha.test|'));
  const next = serializeAccounts(file);
  assert.equal(next, text.split('\n').filter((l) => !l.startsWith('carl@')).join('\n') + '\n');
  // The result always ends with \n; an empty result stays empty.
  const last = without(parseAccounts('a@b.test|1\nc@d.test|2'), 'c@d.test');
  assert.equal(serializeAccounts(last.file), 'a@b.test|1\n');
  const lastNl = without(parseAccounts('a@b.test|1\nc@d.test|2\n'), 'c@d.test');
  assert.equal(serializeAccounts(lastNl.file), 'a@b.test|1\n');
  const only = without(parseAccounts('c@d.test|2'), 'c@d.test');
  assert.equal(serializeAccounts(only.file), '');
});
