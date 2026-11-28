import test from 'node:test';
import assert from 'node:assert/strict';
import type { AliasInfo } from '@mailadmin/contract';
import { PATHS } from '../../src/mailserver/paths.js';
import { WRITE_SCRIPT } from '../../src/mailserver/files.js';
import { domainAdmin, expectCode, fixture, harness, seededShell, serverAdmin } from '../helpers.js';

const virtualOf = (h: { shell: { files: Map<string, string> } }) => h.shell.files.get(PATHS.virtual)!;

/** Every line of `before` except the one(s) named is unchanged in `after`, in the same order. */
function onlyChanged(before: string, after: string, changedPrefix: string | null, appended: string[] = []): void {
  const b = before.split('\n');
  const a = after.split('\n');
  const keep = (lines: string[]) => lines.filter((l) => changedPrefix === null || !l.startsWith(changedPrefix + ' '));
  const aKept = keep(a).filter((l) => !appended.includes(l));
  assert.deepEqual(aKept, keep(b));
}

test('add to a new alias appends one line; every other line is byte-identical', async () => {
  const h = harness();
  const before = virtualOf(h);
  const info = (await h.run('alias.addTarget', domainAdmin(['alpha.test']), { alias: 'new-list@alpha.test', target: 'ext@example.org' })) as AliasInfo;
  assert.deepEqual(info, { alias: 'new-list@alpha.test', domain: 'alpha.test', kind: 'alias', targets: ['ext@example.org'], danglingTargets: [], keepsLocalCopy: null, loginPasswordOf: null });
  assert.equal(virtualOf(h), before + 'new-list@alpha.test ext@example.org\n');
});

test('add to an existing single-target alias and to the comma line', async () => {
  const h = harness();
  const before = virtualOf(h);
  await h.run('alias.addTarget', serverAdmin, { alias: 'support@alpha.test', target: 'emil@alpha.test' });
  assert.ok(virtualOf(h).split('\n').includes('support@alpha.test dora@alpha.test,emil@alpha.test'));
  onlyChanged(before, virtualOf(h), 'support@alpha.test');
  const mid = virtualOf(h);
  const info = (await h.run('alias.addTarget', serverAdmin, { alias: 'office@alpha.test', target: 'dora@alpha.test' })) as AliasInfo;
  assert.deepEqual(info.targets, ['anna@alpha.test', 'boss@alpha.test', 'carl@alpha.test', 'dora@alpha.test']);
  assert.ok(virtualOf(h).split('\n').includes('office@alpha.test anna@alpha.test,boss@alpha.test,carl@alpha.test,dora@alpha.test'));
  onlyChanged(mid, virtualOf(h), 'office@alpha.test');
});

test('an already listed target → CONFLICT; nothing written', async () => {
  const h = harness();
  await expectCode(h.run('alias.addTarget', serverAdmin, { alias: 'office@alpha.test', target: 'Boss@Alpha.test' }), 'CONFLICT');
  assert.equal(h.shell.callsTo('sh', '-c', WRITE_SCRIPT).length, 0);
});

test('remove the middle target of three, then the others; the line disappears with its last target', async () => {
  const h = harness();
  const before = virtualOf(h);
  const r1 = (await h.run('alias.removeTarget', serverAdmin, { alias: 'office@alpha.test', target: 'boss@alpha.test' })) as { alias: AliasInfo | null };
  assert.deepEqual(r1.alias!.targets, ['anna@alpha.test', 'carl@alpha.test']);
  assert.ok(virtualOf(h).split('\n').includes('office@alpha.test anna@alpha.test,carl@alpha.test'));
  onlyChanged(before, virtualOf(h), 'office@alpha.test');
  await h.run('alias.removeTarget', serverAdmin, { alias: 'office@alpha.test', target: 'carl@alpha.test' });
  assert.ok(virtualOf(h).split('\n').includes('office@alpha.test anna@alpha.test'));
  const r3 = (await h.run('alias.removeTarget', serverAdmin, { alias: 'office@alpha.test', target: 'anna@alpha.test' })) as { alias: AliasInfo | null };
  assert.equal(r3.alias, null);
  assert.equal(virtualOf(h), before.split('\n').filter((l) => !l.startsWith('office@alpha.test ')).join('\n'));
});

test('remove: unknown alias / unlisted target → NOT_FOUND', async () => {
  const h = harness();
  await expectCode(h.run('alias.removeTarget', serverAdmin, { alias: 'nope@alpha.test', target: 'anna@alpha.test' }), 'NOT_FOUND');
  await expectCode(h.run('alias.removeTarget', serverAdmin, { alias: 'office@alpha.test', target: 'dora@alpha.test' }), 'NOT_FOUND');
});

test('catch-all add and remove as server admin; a domain admin never reaches the handler', async () => {
  const h = harness();
  const ca = (await h.run('alias.addTarget', serverAdmin, { alias: '@theta.test', target: 'tom@theta.test' })) as AliasInfo;
  assert.equal(ca.kind, 'catch_all');
  assert.ok(virtualOf(h).endsWith('\n@theta.test tom@theta.test\n'));
  const calls = h.shell.calls.length;
  await expectCode(h.run('alias.addTarget', domainAdmin(['theta.test']), { alias: '@theta.test', target: 'tina@theta.test' }), 'FORBIDDEN_SCOPE', { reason: 'catch_all' });
  await expectCode(h.run('alias.removeTarget', domainAdmin(['alpha.test']), { alias: '@alpha.test', target: 'info@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'catch_all' });
  assert.equal(h.shell.calls.length, calls);
  const r = (await h.run('alias.removeTarget', serverAdmin, { alias: '@theta.test', target: 'tom@theta.test' })) as { alias: AliasInfo | null };
  assert.equal(r.alias, null);
  assert.equal(virtualOf(h), fixture('virtual.cf'));
});

test('a forward on a mailbox address is allowed whatever its local part; a new odd alias is not', async () => {
  const sh = seededShell();
  sh.files.set(PATHS.accounts, sh.files.get(PATHS.accounts)! + '\nodd+tag@alpha.test|{SHA512-CRYPT}$6$x$y');
  const h = harness(sh);
  const f = (await h.run('alias.addTarget', serverAdmin, { alias: 'odd+tag@alpha.test', target: 'anna@alpha.test' })) as AliasInfo;
  assert.equal(f.kind, 'mailbox_forward');
  assert.equal(f.keepsLocalCopy, false);
  await expectCode(h.run('alias.addTarget', serverAdmin, { alias: 'other+tag@alpha.test', target: 'anna@alpha.test' }), 'INVALID_INPUT', { field: 'alias' });
});

test('a file without final newline: the new line goes on its own line and the file ends with \\n', async () => {
  const sh = seededShell();
  sh.files.set(PATHS.virtual, 'a@alpha.test anna@alpha.test');
  const h = harness(sh);
  await h.run('alias.addTarget', serverAdmin, { alias: 'b@alpha.test', target: 'anna@alpha.test' });
  assert.equal(virtualOf(h), 'a@alpha.test anna@alpha.test\nb@alpha.test anna@alpha.test\n');
  // Changing a line of a file without final newline also leaves it with one.
  sh.files.set(PATHS.virtual, 'a@alpha.test anna@alpha.test\nc@alpha.test anna@alpha.test');
  await h.run('alias.removeTarget', serverAdmin, { alias: 'c@alpha.test', target: 'anna@alpha.test' });
  assert.equal(virtualOf(h), 'a@alpha.test anna@alpha.test\n');
});

test('CRLF file and odd spacing: only the changed line differs and keeps its CR', async () => {
  const sh = seededShell();
  sh.files.set(PATHS.virtual, 'a@alpha.test   anna@alpha.test , boss@alpha.test\r\n# keep me\r\nb@alpha.test carl@alpha.test\r\n');
  const h = harness(sh);
  await h.run('alias.removeTarget', serverAdmin, { alias: 'a@alpha.test', target: 'anna@alpha.test' });
  assert.equal(virtualOf(h), 'a@alpha.test   boss@alpha.test\r\n# keep me\r\nb@alpha.test carl@alpha.test\r\n');
  await h.run('alias.addTarget', serverAdmin, { alias: 'b@alpha.test', target: 'dora@alpha.test' });
  assert.equal(virtualOf(h), 'a@alpha.test   boss@alpha.test\r\n# keep me\r\nb@alpha.test carl@alpha.test,dora@alpha.test\r\n');
  await h.run('alias.addTarget', serverAdmin, { alias: 'c@alpha.test', target: 'dora@alpha.test' });
  assert.ok(virtualOf(h).endsWith('\r\nc@alpha.test dora@alpha.test\r\n'));
});

test('alias changes never touch the accounts file', async () => {
  const h = harness();
  const accounts = h.shell.files.get(PATHS.accounts);
  await h.run('alias.addTarget', serverAdmin, { alias: 'carl@alpha.test', target: 'carl@alpha.test' });
  await h.run('alias.removeTarget', serverAdmin, { alias: 'gina@alpha.test', target: 'fritz@alpha.test' });
  assert.equal(h.shell.files.get(PATHS.accounts), accounts);
});
