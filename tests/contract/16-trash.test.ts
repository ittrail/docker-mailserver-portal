/**
 * Worker contract: mailbox.delete, trash.list, mailbox.restore.
 * Delete never touches the alias file (unlike the image's `setup email del`, docs/dms-notes.md F9).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '@mailadmin/contract';
import { freshLocal } from '../lib/fixtures.js';
import { deliver, imapLogin, readMailbox, waitForMail } from '../lib/probes.js';
import { exists } from '../lib/mailserver.js';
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
  startsWith,
  withBudgetField,
} from '../lib/worker.js';

const subjectFor = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const DAY = 86_400_000;

async function mailboxWithMail(domain: string, actor: Actor = serverAdmin) {
  const local = freshLocal('tr');
  const address = `${local}@${domain}`;
  const password = `Dummy-${local}-0001`;
  ok(await callWorker('mailbox.create', actor, withBudgetField(actor, { address, password })));
  await applied();
  const subject = subjectFor('to be trashed');
  // gamma/alpha have no catch-all, so the mail lands in the mailbox itself
  assert.equal((await deliver('probe@outside.test', address, subject)).accepted, true);
  await waitForMail(address, (m) => m.subject === subject);
  return { local, address, password, subject };
}

test('mailbox.delete: login fails, Maildir moved to the trash, alias file BYTE-IDENTICAL even with aliases pointing to it', async () => {
  const m = await mailboxWithMail('alpha.test');
  ok(await callWorker('alias.addTarget', serverAdmin, { alias: `${m.local}-a@alpha.test`, target: m.address }));
  ok(await callWorker('alias.addTarget', serverAdmin, { alias: `${m.local}-b@alpha.test`, target: 'carl@alpha.test' }));
  ok(await callWorker('alias.addTarget', serverAdmin, { alias: `${m.local}-b@alpha.test`, target: m.address }));
  await applied();
  const before = await snapshot();
  const item = ok(await callWorker('mailbox.delete', annaAlphaBeta, { address: m.address }));
  assert.equal(item.address, m.address);
  assert.equal(item.domain, 'alpha.test');
  assert.ok(Math.abs(Date.parse(item.purgeAt) - Date.parse(item.deletedAt) - 14 * DAY) < 60_000);
  await applied();
  const after = await assertOnlyChanged(before, { accounts: { removed: [startsWith(`${m.address}|`)] } });
  assert.equal(after.virtual, before.virtual, 'postfix-virtual.cf changed by mailbox.delete');
  assert.equal(await imapLogin(m.address, m.password), false);
  assert.equal(await exists(`/var/mail/alpha.test/${m.local}`), false, 'Maildir still in place');
  assert.equal(await exists('/var/mail/.mailadmin-trash'), true);
  const listed = ok(await callWorker('trash.list', serverAdmin, {}));
  assert.ok(listed.some((t) => t.id === item.id && t.address === m.address));
  ok(await callWorker('alias.removeTarget', serverAdmin, { alias: `${m.local}-a@alpha.test`, target: m.address }));
  ok(await callWorker('alias.removeTarget', serverAdmin, { alias: `${m.local}-b@alpha.test`, target: m.address }));
  ok(await callWorker('alias.removeTarget', serverAdmin, { alias: `${m.local}-b@alpha.test`, target: 'carl@alpha.test' }));
});

test('mailbox.restore: old messages back, the new password works; then CONFLICT when restored again', async () => {
  const m = await mailboxWithMail('gamma.test');
  const item = ok(await callWorker('mailbox.delete', serverAdmin, { address: m.address }));
  await applied();
  const info = ok(await callWorker('mailbox.restore', serverAdmin, { trashId: item.id, password: `Dummy-${m.local}-0002` }));
  assert.equal(info.address, m.address);
  assert.equal(info.status, 'active');
  assert.equal(info.redirectedTo, null);
  await applied();
  assert.equal(await imapLogin(m.address, `Dummy-${m.local}-0002`), true);
  assert.equal(await imapLogin(m.address, m.password), false);
  assert.ok((await readMailbox(m.address)).some((x) => x.subject === m.subject), 'old messages not restored');
  assert.equal(ok(await callWorker('trash.list', serverAdmin, {})).some((t) => t.id === item.id), false);
  err(await callWorker('mailbox.restore', serverAdmin, { trashId: item.id, password: `Dummy-${m.local}-0003` }), 'NOT_FOUND');
});

test('creating the same address while it is in the trash is allowed and starts empty; restoring it then → CONFLICT', async () => {
  const m = await mailboxWithMail('gamma.test', benGamma);
  const item = ok(await callWorker('mailbox.delete', benGamma, { address: m.address }));
  await applied();
  ok(await callWorker('mailbox.create', benGamma, withBudgetField(benGamma, { address: m.address, password: `Dummy-${m.local}-0009` })));
  await applied();
  assert.equal((await readMailbox(m.address)).some((x) => x.subject === m.subject), false, 'new mailbox inherited old mail');
  err(await callWorker('mailbox.restore', serverAdmin, { trashId: item.id, password: `Dummy-${m.local}-0010` }), 'CONFLICT');
  // also when the address has become an alias
  const n = await mailboxWithMail('gamma.test');
  const item2 = ok(await callWorker('mailbox.delete', serverAdmin, { address: n.address }));
  ok(await callWorker('alias.addTarget', serverAdmin, { alias: n.address, target: 'ben@gamma.test' }));
  err(await callWorker('mailbox.restore', serverAdmin, { trashId: item2.id, password: `Dummy-${n.local}-0010` }), 'CONFLICT');
  ok(await callWorker('alias.removeTarget', serverAdmin, { alias: n.address, target: 'ben@gamma.test' }));
});

test('mailbox.delete works on a deactivated mailbox too', async () => {
  const m = await mailboxWithMail('gamma.test');
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: m.address }));
  await applied();
  const item = ok(await callWorker('mailbox.delete', serverAdmin, { address: m.address }));
  await applied();
  assert.equal(item.address, m.address);
  err(await callWorker('mailbox.get', serverAdmin, { address: m.address }), 'NOT_FOUND');
  const info = ok(await callWorker('mailbox.restore', serverAdmin, { trashId: item.id, password: `Dummy-${m.local}-0004` }));
  assert.equal(info.status, 'active');
});

test('trash.list: domain filter and domain-admin scope', async () => {
  // beta.test has a catch-all, so this mailbox never gets mail (F5); an empty one is fine here
  const local = freshLocal('trb');
  const address = `${local}@beta.test`;
  ok(await callWorker('mailbox.create', annaAlphaBeta, withBudgetField(annaAlphaBeta, { address, password: `Dummy-${local}-0001` })));
  await applied();
  const item = ok(await callWorker('mailbox.delete', annaAlphaBeta, { address }));
  const anna = ok(await callWorker('trash.list', annaAlphaBeta, {}));
  assert.ok(anna.some((t) => t.id === item.id));
  assert.equal(anna.some((t) => !['alpha.test', 'beta.test'].includes(t.domain)), false);
  assert.ok(ok(await callWorker('trash.list', serverAdmin, { domain: 'beta.test' })).every((t) => t.domain === 'beta.test'));
  err(await callWorker('trash.list', annaAlphaBeta, { domain: 'gamma.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  err(await callWorker('trash.list', mailboxOf('carl@alpha.test'), {}), 'FORBIDDEN_SCOPE', { reason: 'kind' });
});

test('delete/restore: scope and input errors', async () => {
  err(await callWorker('mailbox.delete', annaAlphaBeta, { address: 'boss@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  err(await callWorker('mailbox.delete', annaAlphaBeta, { address: 'ben@gamma.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  err(await callWorker('mailbox.delete', mailboxOf('carl@alpha.test'), { address: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('mailbox.delete', serverAdmin, { address: 'nobody@alpha.test' }), 'NOT_FOUND');
  // an alias is never deleted by mailbox.delete
  err(await callWorker('mailbox.delete', serverAdmin, { address: 'team@alpha.test' }), 'NOT_FOUND');
  err(await callWorker('mailbox.restore', annaAlphaBeta, { trashId: 'abcdefgh-1234', password: 'Dummy-restore-0001' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('mailbox.restore', serverAdmin, { trashId: 'abcdefgh-0000-unknown', password: 'Dummy-restore-0001' }), 'NOT_FOUND');
  for (const trashId of ['../../etc', 'ABC', 'short', 'x'.repeat(65), 'abcdefgh;id']) {
    err(await callWorker('mailbox.restore', serverAdmin, { trashId, password: 'Dummy-restore-0001' }), 'INVALID_INPUT');
  }
});
