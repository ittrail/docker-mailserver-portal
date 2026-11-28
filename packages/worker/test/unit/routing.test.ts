/**
 * Contract 1.1.0: MailboxInfo.redirectedTo (docs/dms-notes.md F5) and AliasInfo.loginPasswordOf
 * (F11), and identity lines (`addr addr`) through alias.addTarget.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AliasInfo, MailboxInfo } from '@mailadmin/contract';
import { accounts, parseAccounts } from '../../src/mailserver/accounts.js';
import { classifyAliases, loginPasswordOf, parseVirtual, redirectedTo, findAlias } from '../../src/mailserver/aliases.js';
import { PATHS } from '../../src/mailserver/paths.js';
import { domainAdmin, expectCode, fixture, harness, serverAdmin } from '../helpers.js';

const V = parseVirtual(fixture('virtual.cf'));

/* ------------------------------------------------------------------ redirectedTo */

test('redirectedTo: own line that leaves the mailbox out → its targets', () => {
  assert.deepEqual(redirectedTo('gina@alpha.test', V), ['fritz@alpha.test']);
  const v = parseVirtual('x@a.test y@a.test,ext@example.org\n');
  assert.deepEqual(redirectedTo('x@a.test', v), ['y@a.test', 'ext@example.org']);
});

test('redirectedTo: own line that includes the mailbox (identity line) → null, even with a catch-all', () => {
  assert.equal(redirectedTo('hans@alpha.test', V), null);
  assert.equal(redirectedTo('x@a.test', parseVirtual('@a.test c@a.test\nx@a.test y@a.test,x@a.test\n')), null);
});

test('redirectedTo: no own line, catch-all without the mailbox → the catch-all targets', () => {
  assert.deepEqual(redirectedTo('kai@kappa.test', V), ['kim@kappa.test']);
  assert.deepEqual(redirectedTo('carl@alpha.test', V), ['info@alpha.test']);
  assert.deepEqual(redirectedTo('x@a.test', parseVirtual('@a.test c@a.test,d@b.test\n')), ['c@a.test', 'd@b.test']);
});

test('redirectedTo: no own line, catch-all that includes the mailbox → null', () => {
  assert.equal(redirectedTo('kim@kappa.test', V), null);
  assert.equal(redirectedTo('info@alpha.test', V), null);
});

test('redirectedTo: no own line and no catch-all → null; first hop only', () => {
  assert.equal(redirectedTo('tina@theta.test', V), null);
  assert.equal(redirectedTo('x@a.test', parseVirtual('')), null);
  // gina → fritz, and fritz itself sits behind @alpha.test: only the first hop is reported.
  assert.deepEqual(redirectedTo('gina@alpha.test', V), ['fritz@alpha.test']);
});

test('redirectedTo is set (never undefined) in mailboxes.list and mailbox.get, also for deactivated mailboxes', async () => {
  const h = harness();
  const list = (await h.run('mailboxes.list', serverAdmin)) as MailboxInfo[];
  for (const m of list) assert.notEqual(m.redirectedTo, undefined, m.address);
  const by = (a: string) => list.find((m) => m.address === a)!;
  assert.deepEqual(by('kai@kappa.test').redirectedTo, ['kim@kappa.test']);
  assert.equal(by('kim@kappa.test').redirectedTo, null);
  assert.deepEqual(by('gina@alpha.test').redirectedTo, ['fritz@alpha.test']);
  assert.equal(by('tara@theta.test').status, 'deactivated');
  assert.equal(by('tara@theta.test').redirectedTo, null);
  assert.deepEqual(((await h.run('mailbox.get', serverAdmin, { address: 'carl@alpha.test' })) as MailboxInfo).redirectedTo, ['info@alpha.test']);
});

test('redirectedTo is set in the results of create, deactivate, reactivate and restore', async () => {
  const h = harness();
  const created = (await h.run('mailbox.create', serverAdmin, { address: 'neu@kappa.test', password: 'New-Strong-Pass-1' })) as MailboxInfo;
  assert.deepEqual(created.redirectedTo, ['kim@kappa.test']);
  const d = (await h.run('mailbox.deactivate', serverAdmin, { address: 'tina@theta.test' })) as MailboxInfo;
  assert.equal(d.redirectedTo, null);
  const d2 = (await h.run('mailbox.deactivate', serverAdmin, { address: 'kai@kappa.test' })) as MailboxInfo;
  assert.deepEqual(d2.redirectedTo, ['kim@kappa.test']);
  const r = (await h.run('mailbox.reactivate', serverAdmin, { address: 'kai@kappa.test' })) as MailboxInfo;
  assert.deepEqual(r.redirectedTo, ['kim@kappa.test']);
  const item = (await h.run('mailbox.delete', serverAdmin, { address: 'kai@kappa.test' })) as { id: string };
  const restored = (await h.run('mailbox.restore', serverAdmin, { trashId: item.id, password: 'New-Strong-Pass-2' })) as MailboxInfo;
  assert.deepEqual(restored.redirectedTo, ['kim@kappa.test']);
});

/* ------------------------------------------------------------------ loginPasswordOf */

function lpo(virtualText: string, accountsText: string, alias: string, deactivated: string[] = []): string | null | undefined {
  const accts = parseAccounts(accountsText);
  const active = new Set(accounts(accts).map((a) => a.address));
  return classifyAliases(parseVirtual(virtualText), active, new Set(deactivated), accts).find((a) => a.alias === alias)?.loginPasswordOf;
}

const IDA = 'frida@beta.test|{SHA512-CRYPT}$6$f$F\nida@beta.test|{SHA512-CRYPT}$6$i$I\n';

test('loginPasswordOf: the target is a substring of an EARLIER account line → that account', () => {
  assert.equal(lpo('info@beta.test ida@beta.test\n', IDA, 'info@beta.test'), 'frida@beta.test');
  // Later in the file: the target's own line is found first → null.
  assert.equal(lpo('info@beta.test ida@beta.test\n', 'ida@beta.test|h1\nfrida@beta.test|h2\n', 'info@beta.test'), null);
  // `grep` treats '.' as any character: a.b@x also matches an earlier axb@x.
  assert.equal(lpo('al@x.test a.b@x.test\n', 'axb@x.test|h\na.b@x.test|h\n', 'al@x.test'), 'axb@x.test');
});

test('loginPasswordOf: the first target that matches any line decides', () => {
  // ext@example.org matches nothing; ida does (through frida first).
  assert.equal(lpo('info@beta.test ext@example.org,ida@beta.test\n', IDA, 'info@beta.test'), 'frida@beta.test');
  // frida is listed first and matches itself → null, even though ida would be shadowed.
  assert.equal(lpo('info@beta.test frida@beta.test,ida@beta.test\n', IDA, 'info@beta.test'), null);
});

test('loginPasswordOf: null for catch-alls, for external-only targets, for a plain alias, for a forward of an active mailbox', () => {
  assert.equal(lpo('@beta.test ida@beta.test\n', IDA, '@beta.test'), null);
  assert.equal(lpo('info@beta.test ext@example.org\n', IDA, 'info@beta.test'), null);
  assert.equal(lpo('info@beta.test frida@beta.test\n', IDA, 'info@beta.test'), null);
  // frida is a mailbox itself: its own account line comes first in Dovecot's userdb.
  assert.equal(lpo('frida@beta.test ida@beta.test\n', IDA, 'frida@beta.test'), null);
});

test('loginPasswordOf: an alias line on a DEACTIVATED mailbox is a login of its own again', () => {
  const accts = 'frida@beta.test|h\nida@beta.test|h\n';
  assert.equal(lpo('gone@beta.test ida@beta.test\n', accts, 'gone@beta.test', ['gone@beta.test']), 'frida@beta.test');
});

test('loginPasswordOf is set (never undefined) for every alias of the fixture', () => {
  const accts = parseAccounts(fixture('accounts.cf'));
  const list = classifyAliases(V, new Set(accounts(accts).map((a) => a.address)), new Set(['tara@theta.test']), accts);
  for (const a of list) assert.equal(a.loginPasswordOf, null, a.alias);
});

test('aliases.list and the addTarget / removeTarget results carry loginPasswordOf', async () => {
  const h = harness();
  h.shell.files.set(PATHS.accounts, h.shell.files.get(PATHS.accounts)! + '\nfrida@beta.test|{SHA512-CRYPT}$6$f$F\nida@beta.test|{SHA512-CRYPT}$6$i$I\n');
  const added = (await h.run('alias.addTarget', domainAdmin(['beta.test']), { alias: 'info@beta.test', target: 'ida@beta.test' })) as AliasInfo;
  assert.equal(added.loginPasswordOf, 'frida@beta.test');
  const listed = (await h.run('aliases.list', serverAdmin, { domain: 'beta.test' })) as AliasInfo[];
  assert.equal(listed.find((a) => a.alias === 'info@beta.test')!.loginPasswordOf, 'frida@beta.test');
  assert.equal(listed.find((a) => a.alias === '@beta.test')!.loginPasswordOf, null);
  const more = (await h.run('alias.addTarget', serverAdmin, { alias: 'info@beta.test', target: 'ext@example.org' })) as AliasInfo;
  assert.equal(more.loginPasswordOf, 'frida@beta.test');
  const r = (await h.run('alias.removeTarget', serverAdmin, { alias: 'info@beta.test', target: 'ida@beta.test' })) as { alias: AliasInfo };
  assert.equal(r.alias.loginPasswordOf, null, 'only an external target is left');
});

/* ------------------------------------------------------------------ identity lines */

test('identity line: alias.addTarget addr → addr on a mailbox is accepted, written verbatim, mailbox_forward keeping a local copy', async () => {
  const h = harness();
  const before = h.shell.files.get(PATHS.virtual)!;
  assert.deepEqual(((await h.run('mailbox.get', serverAdmin, { address: 'kai@kappa.test' })) as MailboxInfo).redirectedTo, ['kim@kappa.test']);
  const info = (await h.run('alias.addTarget', domainAdmin(['kappa.test']), { alias: 'kai@kappa.test', target: 'kai@kappa.test' })) as AliasInfo;
  assert.deepEqual(info, {
    alias: 'kai@kappa.test', domain: 'kappa.test', kind: 'mailbox_forward', targets: ['kai@kappa.test'],
    danglingTargets: [], keepsLocalCopy: true, loginPasswordOf: null,
  });
  const after = h.shell.files.get(PATHS.virtual)!;
  assert.equal(after, before + 'kai@kappa.test kai@kappa.test\n');
  assert.equal(((await h.run('mailbox.get', serverAdmin, { address: 'kai@kappa.test' })) as MailboxInfo).redirectedTo, null);
  // A second identical request is a conflict, not a second line.
  await expectCode(h.run('alias.addTarget', serverAdmin, { alias: 'kai@kappa.test', target: 'kai@kappa.test' }), 'CONFLICT');
  // removeTarget of the pair removes the line again.
  const r = (await h.run('alias.removeTarget', serverAdmin, { alias: 'kai@kappa.test', target: 'kai@kappa.test' })) as { alias: AliasInfo | null };
  assert.equal(r.alias, null);
  assert.equal(h.shell.files.get(PATHS.virtual), before);
  assert.equal(findAlias(parseVirtual(h.shell.files.get(PATHS.virtual)!), 'kai@kappa.test'), undefined);
  assert.deepEqual(((await h.run('mailbox.get', serverAdmin, { address: 'kai@kappa.test' })) as MailboxInfo).redirectedTo, ['kim@kappa.test']);
});
