import test from 'node:test';
import assert from 'node:assert/strict';
import type { AliasInfo, AliasesPointingTo, DomainInfo, MailboxInfo, WorkerStatus } from '@mailadmin/contract';
import { domainAdmin, dovecot, expectCode, harness, mailboxActor, seededShell, serverAdmin, system } from '../helpers.js';
import { PATHS } from '../../src/mailserver/paths.js';
import { FakeShell } from '../fake-shell.js';
import { QUOTA_SCRIPT } from '../../src/mailserver/quota.js';

test('mailboxes.list as domain admin of alpha.test without domain → only alpha.test', async () => {
  const h = harness();
  dovecot(h.shell).missing.add('dora@alpha.test');
  const list = (await h.run('mailboxes.list', domainAdmin(['alpha.test']))) as MailboxInfo[];
  assert.equal(list.length, 9);
  assert.ok(list.every((m) => m.domain === 'alpha.test'));
  assert.deepEqual(list.map((m) => m.address), [...list.map((m) => m.address)].sort());
  const anna = list.find((m) => m.address === 'anna@alpha.test')!;
  assert.deepEqual(anna, {
    address: 'anna@alpha.test', domain: 'alpha.test', status: 'active', usedBytes: 42 * 1024, messages: 1, quotaBytes: null, quotaSource: 'default',
    redirectedTo: ['info@alpha.test'],
  });
  const dora = list.find((m) => m.address === 'dora@alpha.test')!;
  assert.equal(dora.usedBytes, null, 'no size row → null, not an error');
});

test('mailboxes.list with domain beta.test as alpha admin never reaches the handler', async () => {
  const h = harness();
  await expectCode(h.run('mailboxes.list', domainAdmin(['alpha.test']), { domain: 'beta.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  assert.equal(h.shell.calls.length, 0);
});

test('mailboxes.list includes deactivated mailboxes with their status', async () => {
  const h = harness();
  const list = (await h.run('mailboxes.list', serverAdmin, { domain: 'theta.test' })) as MailboxInfo[];
  assert.deepEqual(list.map((m) => [m.address, m.status]), [['tara@theta.test', 'deactivated'], ['tina@theta.test', 'active'], ['tom@theta.test', 'active']]);
  const all = (await h.run('mailboxes.list', system)) as MailboxInfo[];
  assert.equal(all.length, 20);
});

test('sizes are cached for 5 minutes and the cache is dropped by a write task', async () => {
  const h = harness();
  const quotaCalls = () => h.shell.calls.filter((c) => c.argv[0] === 'sh' && c.argv[2] === QUOTA_SCRIPT).length;
  await h.run('mailboxes.list', serverAdmin);
  await h.run('mailboxes.list', serverAdmin);
  assert.equal(quotaCalls(), 1);
  h.now.value = new Date(h.now.value.getTime() + 5 * 60 * 1000 + 1);
  await h.run('mailboxes.list', serverAdmin);
  assert.equal(quotaCalls(), 2);
  // Any write drops it, even a refused one that reached the queue.
  await h.run('mailbox.deactivate', serverAdmin, { address: 'nobody@alpha.test' }).catch(() => undefined);
  await h.run('mailboxes.list', serverAdmin);
  assert.equal(quotaCalls(), 3);
});

test('mailbox.get: active, deactivated, unknown; mailbox actor on itself', async () => {
  const h = harness();
  assert.equal(((await h.run('mailbox.get', serverAdmin, { address: 'Carl@Alpha.Test ' })) as MailboxInfo).status, 'active');
  assert.equal(((await h.run('mailbox.get', serverAdmin, { address: 'tara@theta.test' })) as MailboxInfo).status, 'deactivated');
  await expectCode(h.run('mailbox.get', serverAdmin, { address: 'nobody@alpha.test' }), 'NOT_FOUND');
  assert.equal(((await h.run('mailbox.get', mailboxActor('carl@alpha.test'), { address: 'carl@alpha.test' })) as MailboxInfo).address, 'carl@alpha.test');
  // An alias address is not a mailbox.
  await expectCode(h.run('mailbox.get', serverAdmin, { address: 'office@alpha.test' }), 'NOT_FOUND');
});

test('aliases.list is filtered by scope and domain', async () => {
  const h = harness();
  const mine = (await h.run('aliases.list', domainAdmin(['beta.test']))) as AliasInfo[];
  assert.deepEqual(mine.map((a) => a.alias), ['@beta.test']);
  const alpha = (await h.run('aliases.list', serverAdmin, { domain: 'alpha.test' })) as AliasInfo[];
  assert.deepEqual(alpha.map((a) => a.alias), ['@alpha.test', 'office@alpha.test', 'support@alpha.test', 'hans@alpha.test', 'gina@alpha.test', 'billing@alpha.test']);
  const all = (await h.run('aliases.list', serverAdmin)) as AliasInfo[];
  assert.equal(all.length, 19);
});

test('aliases.pointingTo: catch-all in another domain → outOfScopeCount for the domain admin, by name for the server admin', async () => {
  const h = harness();
  const da = (await h.run('aliases.pointingTo', domainAdmin(['beta.test']), { address: 'bea@beta.test' })) as AliasesPointingTo;
  assert.deepEqual(da, { aliases: ['@beta.test'], outOfScopeCount: 1 });
  const sa = (await h.run('aliases.pointingTo', serverAdmin, { address: 'BEA@beta.test' })) as AliasesPointingTo;
  assert.deepEqual(sa, { aliases: ['@eta.test', '@beta.test'], outOfScopeCount: 0 });
  const anna = (await h.run('aliases.pointingTo', domainAdmin(['alpha.test']), { address: 'anna@alpha.test' })) as AliasesPointingTo;
  assert.deepEqual(anna, { aliases: ['office@alpha.test'], outOfScopeCount: 2 });
  await expectCode(h.run('aliases.pointingTo', domainAdmin(['alpha.test']), { address: 'bea@beta.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
});

test('domains.list is the union of mailboxes, deactivated, aliases and DKIM tables, with counters', async () => {
  const h = harness();
  const list = (await h.run('domains.list', serverAdmin)) as DomainInfo[];
  const names = list.map((d) => d.name);
  assert.deepEqual(names, [...names].sort());
  for (const n of ['alpha.test', 'zeta.test', 'eta.test', 'host.test', 'theta.test', 'pi.test']) assert.ok(names.includes(n), n);
  const alpha = list.find((d) => d.name === 'alpha.test')!;
  assert.deepEqual(alpha, {
    name: 'alpha.test', mailboxes: 9, deactivated: 0, aliases: 6, catchAllTargets: ['info@alpha.test'],
    usedBytes: (42 + 2048 + 7) * 1024, quotaAssignedBytes: 0, unlimitedMailboxes: 9, dkimActiveSelector: 'mail', dkimHasPending: false,
  });
  const theta = list.find((d) => d.name === 'theta.test')!;
  assert.equal(theta.deactivated, 1);
  assert.equal(theta.catchAllTargets, null);
  const host = list.find((d) => d.name === 'host.test')!;
  assert.deepEqual(host, {
    name: 'host.test', mailboxes: 0, deactivated: 0, aliases: 0, catchAllTargets: null, usedBytes: null, quotaAssignedBytes: 0, unlimitedMailboxes: 0,
    dkimActiveSelector: 'mail', dkimHasPending: false,
  });
  const eta = list.find((d) => d.name === 'eta.test')!;
  assert.equal(eta.dkimActiveSelector, null);
  const da = (await h.run('domains.list', domainAdmin(['beta.test', 'unknown.test']))) as DomainInfo[];
  assert.deepEqual(da.map((d) => d.name), ['beta.test']);
});

test('a pending DKIM key in the worker state shows up as dkimHasPending', async () => {
  const sh = seededShell();
  sh.files.set(PATHS.dkimState, JSON.stringify({ version: 1, domains: { 'new.test': { pending: { selector: 'mail202611', createdAt: '2026-11-25T09:00:00.000Z' }, retired: [] } } }));
  const h = harness(sh);
  const list = (await h.run('domains.list', serverAdmin)) as DomainInfo[];
  assert.deepEqual(list.find((d) => d.name === 'new.test'), {
    name: 'new.test', mailboxes: 0, deactivated: 0, aliases: 0, catchAllTargets: null, usedBytes: null, quotaAssignedBytes: 0, unlimitedMailboxes: 0,
    dkimActiveSelector: null, dkimHasPending: true,
  });
});

test('missing files read as empty: a fresh mailserver lists nothing and does not fail', async () => {
  const h = harness(new FakeShell());
  assert.deepEqual(await h.run('mailboxes.list', serverAdmin), []);
  assert.deepEqual(await h.run('aliases.list', serverAdmin), []);
  assert.deepEqual(await h.run('domains.list', serverAdmin), []);
});

test('status.get with the container stopped → running false, no throw', async () => {
  const sh = seededShell();
  sh.running = false;
  const h = harness(sh);
  const st = (await h.run('status.get', serverAdmin)) as WorkerStatus;
  assert.equal(st.mailserver.running, false);
  assert.equal(st.mailserver.reachable, true);
  assert.equal(st.mailserver.version, null);
  assert.equal(st.mailserver.container, 'mailadmin-wdev-mailserver-1');
  assert.equal(st.worker.readOnly, false);
  assert.equal(st.worker.maxDeletesPerHour, 10);
  assert.equal(st.worker.trashRetentionDays, 14);
  assert.match(st.worker.version, /^\d+\.\d+\.\d+$/);
  sh.reachable = false;
  const st2 = (await h.run('status.get', system)) as WorkerStatus;
  assert.equal(st2.mailserver.reachable, false);
  sh.reachable = true;
  sh.running = true;
  assert.equal(((await h.run('status.get', serverAdmin)) as WorkerStatus).mailserver.version, 'v16.0.1');
});

test('VERSION equals package.json version', async () => {
  const { VERSION } = await import('../../src/version.js');
  const pkg = JSON.parse(require('node:fs').readFileSync(require('node:path').resolve(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
  assert.equal(VERSION, pkg.version);
});

test('read tasks against a stopped mailserver answer MAILSERVER_UNAVAILABLE', async () => {
  const sh = seededShell();
  sh.running = false;
  const h = harness(sh);
  await expectCode(h.run('mailboxes.list', serverAdmin), 'MAILSERVER_UNAVAILABLE');
});
