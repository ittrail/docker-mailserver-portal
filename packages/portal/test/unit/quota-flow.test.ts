/**
 * Quota per mailbox and the budget per domain, without HTTP.
 * Contract 1.3.0 rule 2: a domain admin's mailbox.create and mailbox.setQuota carry
 * `budgetBytes` (the domain's budget or null); a server admin's never carry the field.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowSetup } from '../flow-helpers.js';
import { createMailbox } from '../../src/flows/mailboxes.js';
import * as storage from '../../src/db/storage.js';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const NOW = new Date('2026-11-25T10:00:00Z');

const create = (local: string) => ({ local, mode: 'password' as const, password: 'Correct-Horse-Battery-9', password2: 'Correct-Horse-Battery-9', delivery: 'send_only' as const });

test('v0.3 create: a server admin\'s call carries no budgetBytes; a domain admin\'s carries null, or the budget once one is set', async () => {
  const s = flowSetup();
  await createMailbox(s.d, s.server(), 'beta.test', create('one'));
  assert.equal(Object.prototype.hasOwnProperty.call(s.fake.callsOf('mailbox.create')[0]!.params, 'budgetBytes'), false);

  await createMailbox(s.d, s.domainAdmin('office@beta.test', ['beta.test']), 'beta.test', create('two'));
  assert.equal(s.fake.callsOf('mailbox.create')[1]!.params.budgetBytes, null);

  storage.setBudget(s.d.db, 'beta.test', 5 * GiB, 'root@ops.test', NOW);
  await createMailbox(s.d, s.domainAdmin('office@beta.test', ['beta.test']), 'beta.test', { ...create('three'), quotaBytes: GiB });
  assert.equal(s.fake.callsOf('mailbox.create')[2]!.params.budgetBytes, 5 * GiB);
  assert.equal(s.fake.callsOf('mailbox.create')[2]!.params.quotaBytes, GiB);

  // the server admin again: still no field, even with a budget set
  await createMailbox(s.d, s.server(), 'beta.test', create('four'));
  assert.equal(Object.prototype.hasOwnProperty.call(s.fake.callsOf('mailbox.create')[3]!.params, 'budgetBytes'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(s.fake.callsOf('mailbox.create')[3]!.params, 'quotaBytes'), false, 'no size given, no quota sent');
});

test('v0.3 setQuota: a server admin\'s call carries no budgetBytes; a domain admin\'s carries null, or the budget once one is set', async () => {
  const s = flowSetup();
  const { setQuota, removeQuota } = await import('../../src/flows/mailboxes.js');
  await setQuota(s.d, s.server(), 'mia@beta.test', { text: '1', unit: 'GB' });
  assert.deepEqual(s.fake.callsOf('mailbox.setQuota')[0]!.params, { address: 'mia@beta.test', quotaBytes: GiB });

  const anna = s.domainAdmin('office@beta.test', ['beta.test']);
  await setQuota(s.d, anna, 'mia@beta.test', { text: '512', unit: 'MB' });
  assert.deepEqual(s.fake.callsOf('mailbox.setQuota')[1]!.params, { address: 'mia@beta.test', quotaBytes: 512 * MiB, budgetBytes: null });

  storage.setBudget(s.d.db, 'beta.test', 5 * GiB, 'root@ops.test', NOW);
  await setQuota(s.d, anna, 'mia@beta.test', { text: '2', unit: 'GB' });
  assert.deepEqual(s.fake.callsOf('mailbox.setQuota')[2]!.params, { address: 'mia@beta.test', quotaBytes: 2 * GiB, budgetBytes: 5 * GiB });

  await removeQuota(s.d, s.server(), 'mia@beta.test');
  assert.deepEqual(s.fake.callsOf('mailbox.setQuota')[3]!.params, { address: 'mia@beta.test', quotaBytes: null });
});

test('v0.3 setQuota: the result names the limit before and after, and a server admin learns when the domain is over its budget', async () => {
  const s = flowSetup();
  const { setQuota } = await import('../../src/flows/mailboxes.js');
  const first = await setQuota(s.d, s.server(), 'mia@beta.test', { text: '1', unit: 'GB' });
  assert.equal(first.before, null);
  assert.equal(first.info.quotaBytes, GiB);
  assert.equal(first.overBudget, null, 'no budget, nothing to be over');
  storage.setBudget(s.d.db, 'beta.test', GiB, 'root@ops.test', NOW);
  const second = await setQuota(s.d, s.server(), 'office@beta.test', { text: '512', unit: 'MB' });
  assert.deepEqual(second.overBudget, { assignedBytes: GiB + 512 * MiB, budgetBytes: GiB });
});
