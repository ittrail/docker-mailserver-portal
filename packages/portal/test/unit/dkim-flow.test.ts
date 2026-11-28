import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitTxtValue, quotedForm, joinQuoted, removableFrom, switchKey, createPendingKey, discardPendingKey } from '../../src/flows/dkim.js';
import { fakeKey } from '../fake-worker.js';
import { splitTxt } from '../fake-dns.js';
import { flowSetup } from '../flow-helpers.js';

test('the split form of a 2048-bit record has strings of at most 255 characters and joins back', () => {
  const key = fakeKey('alpha.test', 'mail202611', '2026-11-25T10:00:00.000Z');
  assert.ok(key.dnsValue.length > 255, `${key.dnsValue.length} characters`);
  const parts = splitTxtValue(key.dnsValue);
  assert.ok(parts.length >= 2);
  assert.ok(parts.every((p) => p.length <= 255));
  const quoted = quotedForm(key.dnsValue);
  assert.match(quoted, /^"[^"]+"( "[^"]+")+$/);
  assert.equal(joinQuoted(quoted), key.dnsValue);
  assert.equal(joinQuoted('( "v=DKIM1; k=rsa; "\n  "p=ABC" )'), 'v=DKIM1; k=rsa; p=ABC');
});

test('the old record may go 7 days after the switch', () => {
  assert.equal(removableFrom('2026-11-25T10:00:00.000Z').toISOString(), '2026-12-02T10:00:00.000Z');
});

test('switch: DNS red → the worker is not asked; green → asked once; rolled back → said so', async () => {
  const s = flowSetup();
  const root = s.server();
  const created = await createPendingKey(s.d, root, 'alpha.test');
  const pending = created.pending!;
  const refused = await switchKey(s.d, root, 'alpha.test');
  assert.equal(refused.kind, 'dns_not_green');
  assert.equal(refused.kind === 'dns_not_green' && refused.check.reason, 'dkim_none');
  assert.equal(s.fake.callsOf('dkim.activatePending').length, 0);

  s.dns.setTxt(pending.dnsName, splitTxt(pending.dnsValue));
  s.fake.failNext('dkim.activatePending', { code: 'COMMAND_FAILED', message: 'self-check failed', details: { rolledBack: true, applied: 'no' } });
  const back = await switchKey(s.d, root, 'alpha.test');
  assert.equal(back.kind, 'rolled_back');
  assert.equal(s.fake.callsOf('dkim.activatePending').length, 1);

  const done = await switchKey(s.d, root, 'alpha.test');
  assert.equal(done.kind, 'switched');
  assert.equal(s.fake.callsOf('dkim.activatePending').length, 2);
  assert.equal(done.kind === 'switched' && done.state.active?.selector, pending.selector);
  assert.equal(done.kind === 'switched' && done.state.retired[0]?.selector, 'mail');

  assert.equal((await switchKey(s.d, root, 'alpha.test')).kind, 'no_pending');
});

test('create and discard a pending key; one audit entry each', async () => {
  const s = flowSetup();
  const root = s.server();
  assert.ok((await createPendingKey(s.d, root, 'beta.test')).pending);
  assert.equal((await discardPendingKey(s.d, root, 'beta.test')).pending, null);
  const actions = (s.d.db.prepare('SELECT action, outcome FROM audit ORDER BY id').all() as Array<{ action: string; outcome: string }>).map((r) => `${r.action}:${r.outcome}`);
  assert.deepEqual(actions, ['dkim.create_pending:ok', 'dkim.discard_pending:ok']);
});
