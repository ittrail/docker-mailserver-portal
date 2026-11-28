/**
 * Worker contract: aliases.list, aliases.pointingTo, alias.addTarget, alias.removeTarget —
 * mail arrives / is rejected, and the alias file changes only in the intended line.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshLocal, passwordOf } from '../lib/fixtures.js';
import { deliver, readMailbox, waitForMail } from '../lib/probes.js';
import { doveadmLogin, setup } from '../lib/mailserver.js';
import {
  annaAlphaBeta,
  applied,
  assertOnlyChanged,
  benGamma,
  callWorker,
  err,
  mailboxOf,
  ok,
  serverAdmin,
  snapshot,
  system,
} from '../lib/worker.js';

const subjectFor = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

test('aliases.list (server_admin, beta.test): kinds, targets in file order, local copy, catch-all', async () => {
  const list = ok(await callWorker('aliases.list', serverAdmin, { domain: 'beta.test' }));
  const by = new Map(list.map((a) => [a.alias, a]));
  assert.equal(by.get('@beta.test')?.kind, 'catch_all');
  assert.deepEqual(by.get('@beta.test')?.targets, ['dora@beta.test']);
  assert.equal(by.get('@beta.test')?.keepsLocalCopy, null);
  assert.equal(by.get('sales@beta.test')?.kind, 'alias');
  assert.deepEqual(by.get('sales@beta.test')?.targets, ['dora@beta.test', 'emil@beta.test']);
  assert.equal(by.get('frida@beta.test')?.kind, 'mailbox_forward');
  assert.equal(by.get('frida@beta.test')?.keepsLocalCopy, false);
  assert.equal(by.get('hans@beta.test')?.kind, 'mailbox_forward');
  assert.equal(by.get('hans@beta.test')?.keepsLocalCopy, true);
  for (const a of list) assert.equal(a.domain, 'beta.test');
  assert.equal(list.length, 6);
});

test('aliases.list: loginPasswordOf (contract 1.1.0) is set on every alias and matches what Dovecot actually does', async () => {
  const all = ok(await callWorker('aliases.list', serverAdmin, {}));
  for (const a of all) assert.notEqual(a.loginPasswordOf, undefined, `${a.alias}: loginPasswordOf missing (the worker always sets it)`);
  const of = (alias: string) => all.find((a) => a.alias === alias)?.loginPasswordOf;
  // the substring pair (F11): the login info@beta.test takes FRIDA's password into IDA's Maildir
  assert.equal(of('info@beta.test'), 'frida@beta.test');
  assert.deepEqual(await doveadmLogin('info@beta.test', passwordOf('frida@beta.test')), { ok: true, home: '/var/mail/beta.test/ida/home' });
  assert.equal((await doveadmLogin('info@beta.test', passwordOf('ida@beta.test'))).ok, false);
  // ordinary alias logins: the (first) target's own password → null
  assert.equal(of('team@alpha.test'), null);
  assert.equal((await doveadmLogin('team@alpha.test', passwordOf('carl@alpha.test'))).home, '/var/mail/alpha.test/carl/home');
  assert.equal(of('sales@beta.test'), null);
  assert.equal((await doveadmLogin('sales@beta.test', passwordOf('dora@beta.test'))).ok, true);
  // an alias line on an ACTIVE mailbox: the account comes first in userdb and wins (worker
  // choice 17, portal request 3) → null; proof: gert's password does not log in as frida
  assert.equal(of('frida@beta.test'), null);
  assert.equal((await doveadmLogin('frida@beta.test', passwordOf('gert@beta.test'))).ok, false);
  // never for a catch-all; an external target is no login
  assert.equal(of('@beta.test'), null);
  assert.equal(of('ext@alpha.test'), null);
});

test('identity line (decision 3): alias.addTarget(a, a) makes a mailbox behind a catch-all receive; removeTarget(a, a) sends its mail to the catch-all again', async () => {
  const local = freshLocal('id');
  const address = `${local}@beta.test`;
  ok(await callWorker('mailbox.create', serverAdmin, { address, password: `Dummy-${local}-0001` }));
  await applied();
  const get = async () => ok(await callWorker('mailbox.get', serverAdmin, { address })).redirectedTo;
  assert.deepEqual(await get(), ['dora@beta.test']);
  const s0 = subjectFor('send-only');
  assert.equal((await deliver('probe@outside.test', address, s0)).accepted, true);
  await waitForMail('dora@beta.test', (m) => m.subject === s0);

  const b0 = await snapshot();
  const line = ok(await callWorker('alias.addTarget', annaAlphaBeta, { alias: address, target: address }));
  assert.equal(line.kind, 'mailbox_forward');
  assert.equal(line.keepsLocalCopy, true);
  assert.deepEqual(line.targets, [address]);
  assert.equal(line.loginPasswordOf, null);
  await applied();
  const b1 = await assertOnlyChanged(b0, { virtual: { added: [(l) => l === `${address} ${address}`] } });
  assert.equal(await get(), null);
  const s1 = subjectFor('receiving');
  assert.equal((await deliver('probe@outside.test', address, s1)).accepted, true);
  await waitForMail(address, (m) => m.subject === s1);
  assert.equal((await readMailbox('dora@beta.test')).some((m) => m.subject === s1), false, 'the catch-all target got it too');
  err(await callWorker('alias.addTarget', annaAlphaBeta, { alias: address, target: address }), 'CONFLICT');

  const gone = ok(await callWorker('alias.removeTarget', annaAlphaBeta, { alias: address, target: address }));
  assert.equal(gone.alias, null);
  await applied();
  await assertOnlyChanged(b1, { virtual: { removed: [(l) => l === `${address} ${address}`] } });
  assert.equal((await snapshot()).virtual, b0.virtual, 'alias file not back to the bytes before');
  assert.deepEqual(await get(), ['dora@beta.test']);
  const s2 = subjectFor('send-only again');
  assert.equal((await deliver('probe@outside.test', address, s2)).accepted, true);
  await waitForMail('dora@beta.test', (m) => m.subject === s2);
  assert.equal((await readMailbox(address)).some((m) => m.subject === s2), false);
});

test('aliases.list: an external target is not dangling; a local non-existing one is', async () => {
  const alpha = ok(await callWorker('aliases.list', serverAdmin, { domain: 'alpha.test' }));
  const ext = alpha.find((a) => a.alias === 'ext@alpha.test');
  assert.deepEqual(ext?.targets, ['someone@external.test']);
  assert.deepEqual(ext?.danglingTargets, []);
  const local = freshLocal('al');
  ok(await callWorker('alias.addTarget', serverAdmin, { alias: `${local}@alpha.test`, target: `ghost-${local}@alpha.test` }));
  const again = ok(await callWorker('aliases.list', serverAdmin, { domain: 'alpha.test' }));
  assert.deepEqual(again.find((a) => a.alias === `${local}@alpha.test`)?.danglingTargets, [`ghost-${local}@alpha.test`]);
  ok(await callWorker('alias.removeTarget', serverAdmin, { alias: `${local}@alpha.test`, target: `ghost-${local}@alpha.test` }));
});

test('aliases.list: domain admin scope; mailbox kind refused', async () => {
  const anna = ok(await callWorker('aliases.list', annaAlphaBeta, {}));
  assert.deepEqual([...new Set(anna.map((a) => a.domain))].sort(), ['alpha.test', 'beta.test']);
  err(await callWorker('aliases.list', annaAlphaBeta, { domain: 'zeta.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  err(await callWorker('aliases.list', mailboxOf('carl@alpha.test'), {}), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('aliases.list', system, {}), 'FORBIDDEN_SCOPE', { reason: 'kind' });
});

test('aliases.pointingTo: in-scope aliases listed, the others only counted', async () => {
  const all = ok(await callWorker('aliases.pointingTo', serverAdmin, { address: 'dora@beta.test' }));
  assert.deepEqual([...all.aliases].sort(), ['@beta.test', '@eta.test', 'info@zeta.test', 'sales@beta.test'].sort());
  assert.equal(all.outOfScopeCount, 0);
  const anna = ok(await callWorker('aliases.pointingTo', annaAlphaBeta, { address: 'dora@beta.test' }));
  assert.deepEqual([...anna.aliases].sort(), ['@beta.test', 'sales@beta.test']);
  assert.equal(anna.outOfScopeCount, 2);
  const carl = ok(await callWorker('aliases.pointingTo', annaAlphaBeta, { address: 'carl@alpha.test' }));
  assert.deepEqual(carl.aliases, ['team@alpha.test']);
  assert.equal(carl.outOfScopeCount, 2); // @zeta.test and @theta.test lie outside alpha/beta
  err(await callWorker('aliases.pointingTo', benGamma, { address: 'dora@beta.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
});

test('alias.addTarget / removeTarget: new alias, second target, removal of the last target; mail follows; only that line changes', async () => {
  const local = freshLocal('al');
  const alias = `${local}@alpha.test`;
  const b0 = await snapshot();
  const created = ok(await callWorker('alias.addTarget', annaAlphaBeta, { alias, target: 'carl@alpha.test' }));
  assert.deepEqual(created.targets, ['carl@alpha.test']);
  assert.equal(created.kind, 'alias');
  await applied();
  const b1 = await assertOnlyChanged(b0, { virtual: { added: [(l) => l === `${alias} carl@alpha.test`] } });
  const s1 = subjectFor('alias one');
  assert.equal((await deliver('probe@outside.test', alias, s1)).accepted, true);
  await waitForMail('carl@alpha.test', (m) => m.subject === s1);

  const two = ok(await callWorker('alias.addTarget', annaAlphaBeta, { alias, target: 'dana@alpha.test' }));
  assert.deepEqual(two.targets, ['carl@alpha.test', 'dana@alpha.test']);
  await applied();
  const b2 = await assertOnlyChanged(b1, { virtual: { removed: [(l) => l === `${alias} carl@alpha.test`], added: [(l) => l === `${alias} carl@alpha.test,dana@alpha.test`] } });
  const s2 = subjectFor('alias two');
  assert.equal((await deliver('probe@outside.test', alias, s2)).accepted, true);
  await waitForMail('carl@alpha.test', (m) => m.subject === s2);
  await waitForMail('dana@alpha.test', (m) => m.subject === s2);

  err(await callWorker('alias.addTarget', annaAlphaBeta, { alias, target: 'dana@alpha.test' }), 'CONFLICT');

  const r1 = ok(await callWorker('alias.removeTarget', annaAlphaBeta, { alias, target: 'carl@alpha.test' }));
  assert.deepEqual(r1.alias?.targets, ['dana@alpha.test']);
  await applied();
  const b3 = await assertOnlyChanged(b2, { virtual: { removed: [(l) => l === `${alias} carl@alpha.test,dana@alpha.test`], added: [(l) => l === `${alias} dana@alpha.test`] } });

  const r2 = ok(await callWorker('alias.removeTarget', annaAlphaBeta, { alias, target: 'dana@alpha.test' }));
  assert.equal(r2.alias, null);
  await applied();
  await assertOnlyChanged(b3, { virtual: { removed: [(l) => l === `${alias} dana@alpha.test`] } });
  const r = await deliver('probe@outside.test', alias, subjectFor('alias gone'));
  assert.equal(r.accepted, false);
  assert.match(r.reply, /^550 /m);
  err(await callWorker('alias.removeTarget', annaAlphaBeta, { alias, target: 'dana@alpha.test' }), 'NOT_FOUND');
});

test('alias.addTarget on a mailbox address makes a forward; with the mailbox itself among the targets it keeps a copy', async () => {
  const local = freshLocal('fw');
  const address = `${local}@alpha.test`;
  ok(await callWorker('mailbox.create', serverAdmin, { address, password: `Dummy-${local}-0001` }));
  await applied();
  const fw = ok(await callWorker('alias.addTarget', annaAlphaBeta, { alias: address, target: 'carl@alpha.test' }));
  assert.equal(fw.kind, 'mailbox_forward');
  assert.equal(fw.keepsLocalCopy, false);
  await applied();
  const s1 = subjectFor('forward only');
  assert.equal((await deliver('probe@outside.test', address, s1)).accepted, true);
  await waitForMail('carl@alpha.test', (m) => m.subject === s1);
  assert.equal((await readMailbox(address)).some((m) => m.subject === s1), false);
  const copy = ok(await callWorker('alias.addTarget', annaAlphaBeta, { alias: address, target: address }));
  assert.equal(copy.keepsLocalCopy, true);
  await applied();
  const s2 = subjectFor('forward and copy');
  assert.equal((await deliver('probe@outside.test', address, s2)).accepted, true);
  await waitForMail(address, (m) => m.subject === s2);
  await waitForMail('carl@alpha.test', (m) => m.subject === s2);
  ok(await callWorker('alias.removeTarget', annaAlphaBeta, { alias: address, target: 'carl@alpha.test' }));
  ok(await callWorker('alias.removeTarget', annaAlphaBeta, { alias: address, target: address }));
});

test('alias.addTarget: external targets are allowed; a catch-all only for the server admin', async () => {
  const local = freshLocal('ext');
  ok(await callWorker('alias.addTarget', annaAlphaBeta, { alias: `${local}@beta.test`, target: 'someone@external.test' }));
  ok(await callWorker('alias.removeTarget', annaAlphaBeta, { alias: `${local}@beta.test`, target: 'someone@external.test' }));
  err(await callWorker('alias.addTarget', annaAlphaBeta, { alias: '@beta.test', target: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'catch_all' });
  err(await callWorker('alias.removeTarget', annaAlphaBeta, { alias: '@beta.test', target: 'dora@beta.test' }), 'FORBIDDEN_SCOPE', { reason: 'catch_all' });
  const b0 = await snapshot();
  const ca = ok(await callWorker('alias.addTarget', serverAdmin, { alias: '@zeta.test', target: 'dana@alpha.test' }));
  assert.equal(ca.kind, 'catch_all');
  assert.deepEqual(ca.targets, ['carl@alpha.test', 'dana@alpha.test']);
  await applied();
  await assertOnlyChanged(b0, { virtual: { removed: [(l) => l === '@zeta.test carl@alpha.test'], added: [(l) => l === '@zeta.test carl@alpha.test,dana@alpha.test'] } });
  ok(await callWorker('alias.removeTarget', serverAdmin, { alias: '@zeta.test', target: 'dana@alpha.test' }));
  await applied();
  assert.equal((await snapshot()).virtual, b0.virtual);
});

test('alias tasks: scope and input errors; nothing written', async () => {
  const before = await snapshot();
  err(await callWorker('alias.addTarget', annaAlphaBeta, { alias: 'boss@alpha.test', target: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  err(await callWorker('alias.addTarget', annaAlphaBeta, { alias: 'x@gamma.test', target: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  err(await callWorker('alias.addTarget', mailboxOf('carl@alpha.test'), { alias: 'x@alpha.test', target: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('alias.addTarget', serverAdmin, { alias: 'bad alias@alpha.test', target: 'carl@alpha.test' }), 'INVALID_INPUT');
  err(await callWorker('alias.addTarget', serverAdmin, { alias: 'ok@alpha.test', target: 'carl@alpha.test,dana@alpha.test' }), 'INVALID_INPUT');
  err(await callWorker('alias.addTarget', serverAdmin, { alias: 'ok@alpha.test', target: 'carl@alpha.test\n@alpha.test evil@x.test' }), 'INVALID_INPUT');
  err(await callWorker('alias.addTarget', serverAdmin, { alias: 'ok@alpha.test', target: 'nodomain' }), 'INVALID_INPUT');
  err(await callWorker('alias.removeTarget', serverAdmin, { alias: 'team@alpha.test', target: 'nobody@alpha.test' }), 'NOT_FOUND');
  err(await callWorker('alias.removeTarget', serverAdmin, { alias: 'nothing-here@alpha.test', target: 'carl@alpha.test' }), 'NOT_FOUND');
  await assertOnlyChanged(before, {});
});

test('alias writes keep lines added in between with `setup alias add` byte-identical', async () => {
  const local = freshLocal('mix');
  assert.equal((await setup(['alias', 'add', `${local}-hand@gamma.test`, 'ben@gamma.test'])).exitCode, 0);
  await applied();
  const before = await snapshot();
  ok(await callWorker('alias.addTarget', benGamma, { alias: `${local}-api@gamma.test`, target: 'ben@gamma.test' }));
  await applied();
  await assertOnlyChanged(before, { virtual: { added: [(l) => l === `${local}-api@gamma.test ben@gamma.test`] } });
  ok(await callWorker('alias.removeTarget', benGamma, { alias: `${local}-api@gamma.test`, target: 'ben@gamma.test' }));
  await applied();
  assert.equal((await snapshot()).virtual, before.virtual);
});
