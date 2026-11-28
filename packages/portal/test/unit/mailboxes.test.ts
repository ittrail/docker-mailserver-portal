import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AliasInfo } from '@mailadmin/contract';
import { deliveryOf, catchAllOf } from '../../src/flows/mailboxes.js';
import { FakeWorker } from '../fake-worker.js';

async function aliases(domain: string): Promise<AliasInfo[]> {
  const fake = new FakeWorker();
  return fake.call('aliases.list', { kind: 'server_admin', id: 'root@ops.test' }, { domain }, 'r');
}

test('delivery: a mailbox with no line of its own in a catch-all domain gets nothing; its mail goes to the catch-all target', async () => {
  const list = await aliases('alpha.test');
  assert.deepEqual(catchAllOf(list), ['info@alpha.test']);
  assert.deepEqual(deliveryOf('dora@alpha.test', list), { kind: 'catch_all', targets: ['info@alpha.test'] });
  assert.deepEqual(deliveryOf('info@alpha.test', list), { kind: 'own' }, 'the catch-all target keeps its mail');
  assert.deepEqual(deliveryOf('hugo@alpha.test', list), { kind: 'forward_only', targets: ['emil@alpha.test'] });
});

test('delivery: a line with the mailbox among its targets keeps a copy; no catch-all means own delivery', async () => {
  const list: AliasInfo[] = [
    { alias: 'x@d.test', domain: 'd.test', kind: 'mailbox_forward', targets: ['x@d.test', 'y@e.test'], danglingTargets: [], keepsLocalCopy: true },
  ];
  assert.deepEqual(deliveryOf('x@d.test', list), { kind: 'own_and_forward', targets: ['y@e.test'] });
  assert.deepEqual(deliveryOf('z@d.test', list), { kind: 'own' });
  const self: AliasInfo[] = [{ alias: '@d.test', domain: 'd.test', kind: 'catch_all', targets: ['z@d.test'], danglingTargets: [], keepsLocalCopy: null }];
  assert.deepEqual(deliveryOf('z@d.test', self), { kind: 'own' });
  assert.deepEqual(deliveryOf('q@d.test', self), { kind: 'catch_all', targets: ['z@d.test'] });
});
