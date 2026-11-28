/**
 * The FakeWorker computes the two 1.1.0 fields the way their doc comments in
 * packages/contract/src/tasks.ts define them (docs/dms-notes.md F5 and F11), so the portal's
 * pages are tested against the same answers the real worker gives.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AliasInfo, MailboxInfo, ServerAdminActor } from '@mailadmin/contract';
import { FakeWorker } from '../fake-worker.js';

const ROOT: ServerAdminActor = { kind: 'server_admin', id: 'root@ops.test' };

async function mailbox(w: FakeWorker, address: string): Promise<MailboxInfo> {
  return w.call('mailbox.get', ROOT, { address }, 'r');
}

async function alias(w: FakeWorker, address: string): Promise<AliasInfo> {
  const list = await w.call('aliases.list', ROOT, { domain: address.slice(address.indexOf('@') + 1) }, 'r');
  const a = list.find((x) => x.alias === address);
  assert.ok(a, address);
  return a;
}

test('redirectedTo: catch-all without a line of its own → the catch-all targets; own line or catch-all target → null', async () => {
  const w = new FakeWorker();
  // alpha.test: @alpha.test → info; info has `info info`; hugo has `hugo → emil`
  assert.deepEqual((await mailbox(w, 'dora@alpha.test')).redirectedTo, ['info@alpha.test']);
  assert.equal((await mailbox(w, 'info@alpha.test')).redirectedTo, null, 'identity line');
  assert.deepEqual((await mailbox(w, 'hugo@alpha.test')).redirectedTo, ['emil@alpha.test'], 'its own line leaves it out');
  // the catch-all on itself, a catch-all to another domain, no catch-all at all
  assert.equal((await mailbox(w, 'post@epsilon.test')).redirectedTo, null);
  assert.deepEqual((await mailbox(w, 'kontakt@zeta.test')).redirectedTo, ['info@alpha.test']);
  assert.equal((await mailbox(w, 'paul@theta.test')).redirectedTo, null);
  // a deactivated mailbox is computed the same way
  assert.equal((await mailbox(w, 'old@theta.test')).redirectedTo, null);
  // every list carries it too
  const list = await w.call('mailboxes.list', ROOT, { domain: 'beta.test' }, 'r');
  assert.deepEqual(
    list.map((m) => [m.address, m.redirectedTo]),
    [
      ['office@beta.test', null],
      ['mia@beta.test', ['office@beta.test']],
    ],
  );
});

test('redirectedTo follows alias changes: an identity line ends it; a copy line keeps the mailbox; removing it brings the catch-all back', async () => {
  const w = new FakeWorker();
  await w.call('alias.addTarget', ROOT, { alias: 'dora@alpha.test', target: 'dora@alpha.test' }, 'r');
  assert.equal((await mailbox(w, 'dora@alpha.test')).redirectedTo, null);
  await w.call('alias.addTarget', ROOT, { alias: 'dora@alpha.test', target: 'x@example.test' }, 'r');
  assert.equal((await mailbox(w, 'dora@alpha.test')).redirectedTo, null, 'a copy stays');
  await w.call('alias.removeTarget', ROOT, { alias: 'dora@alpha.test', target: 'dora@alpha.test' }, 'r');
  assert.deepEqual((await mailbox(w, 'dora@alpha.test')).redirectedTo, ['x@example.test'], 'forward only');
  await w.call('alias.removeTarget', ROOT, { alias: 'dora@alpha.test', target: 'x@example.test' }, 'r');
  assert.deepEqual((await mailbox(w, 'dora@alpha.test')).redirectedTo, ['info@alpha.test']);
  // a new mailbox in a catch-all domain starts redirected; create answers with the field set
  const created = await w.call('mailbox.create', ROOT, { address: 'neu@alpha.test', password: 'a fresh password 2026' }, 'r');
  assert.deepEqual(created.redirectedTo, ['info@alpha.test']);
});

test('loginPasswordOf: the first account line containing the first target, when that is another mailbox', async () => {
  const w = new FakeWorker();
  // iota.test: accounts frida@iota.test then ida@iota.test; info@iota.test → ida@iota.test
  assert.equal((await alias(w, 'info@iota.test')).loginPasswordOf, 'frida@iota.test');
  // a login for the target itself, a catch-all, an external target, a dangling target
  assert.equal((await alias(w, 'sales@alpha.test')).loginPasswordOf, null);
  assert.equal((await alias(w, '@alpha.test')).loginPasswordOf, null);
  assert.equal((await alias(w, 'ext@alpha.test')).loginPasswordOf, null);
  assert.equal((await alias(w, 'team@alpha.test')).loginPasswordOf, null, 'finn first; ghost is dangling');
  // a mailbox that is also an alias: its own account line comes first, so it logs in as itself
  assert.equal((await alias(w, 'hugo@alpha.test')).loginPasswordOf, null);
});

test('loginPasswordOf survives deactivating the target (the text still matches frida) and is never set for a catch-all', async () => {
  const w = new FakeWorker();
  await w.call('mailbox.deactivate', ROOT, { address: 'ida@iota.test' }, 'r');
  const info = await alias(w, 'info@iota.test');
  assert.equal(info.loginPasswordOf, 'frida@iota.test');
  assert.deepEqual(info.danglingTargets, ['ida@iota.test']);
  await w.call('alias.addTarget', ROOT, { alias: '@iota.test', target: 'ida@iota.test' }, 'r');
  assert.equal((await alias(w, '@iota.test')).loginPasswordOf, null);
  // only a different account whose address contains the target counts
  await w.call('mailbox.create', ROOT, { address: 'lida@iota.test', password: 'a fresh password 2026' }, 'r');
  await w.call('alias.addTarget', ROOT, { alias: 'l@iota.test', target: 'lida@iota.test' }, 'r');
  assert.equal((await alias(w, 'l@iota.test')).loginPasswordOf, null);
});

test('loginPasswordOf: the first target the accounts file contains counts; an external or unknown first target is skipped', async () => {
  const w = new FakeWorker();
  // contract comment on AliasInfo.loginPasswordOf: "the first target of the line, in written
  // order, that the image finds anywhere in the accounts file (an external first target is skipped)"
  w.state.aliases.push(
    { alias: 'kontakt@iota.test', targets: ['someone@example.org', 'ida@iota.test'] },
    { alias: 'presse@iota.test', targets: ['niemand@iota.test', 'ida@iota.test'] },
    { alias: 'mix@iota.test', targets: ['frida@iota.test', 'ida@iota.test'] },
    { alias: 'teil@iota.test', targets: ['da@iota.test'] },
  );
  assert.equal((await alias(w, 'kontakt@iota.test')).loginPasswordOf, 'frida@iota.test', 'external first target skipped');
  assert.equal((await alias(w, 'presse@iota.test')).loginPasswordOf, 'frida@iota.test', 'unknown first target skipped');
  assert.equal((await alias(w, 'mix@iota.test')).loginPasswordOf, null, 'the first found target is a mailbox and matches itself first');
  assert.equal((await alias(w, 'teil@iota.test')).loginPasswordOf, 'frida@iota.test', 'a target found only as part of an account address');
  // still null while the alias address is itself an active mailbox, and for a catch-all
  w.state.aliases.push({ alias: 'ida@iota.test', targets: ['someone@example.org', 'ida@iota.test'] });
  assert.equal((await alias(w, 'ida@iota.test')).loginPasswordOf, null);
  w.state.aliases.push({ alias: '@iota.test', targets: ['someone@example.org', 'ida@iota.test'] });
  assert.equal((await alias(w, '@iota.test')).loginPasswordOf, null);
});

test('aliases.pointingTo lists an identity line like any other alias (the real worker does)', async () => {
  const w = new FakeWorker();
  const r = await w.call('aliases.pointingTo', ROOT, { address: 'info@alpha.test' }, 'r');
  assert.ok(r.aliases.includes('info@alpha.test'));
  assert.ok(r.aliases.includes('@alpha.test'));
});
