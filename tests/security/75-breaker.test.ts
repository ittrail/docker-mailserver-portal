/**
 * The delete breaker as the portal shows it: portal-alt sits in
 * front of worker-breaker (MAX_DELETES_PER_HOUR=10). The worker keeps the count in memory, so
 * a restart of worker-breaker starts the hour afresh. Ten deletes through the portal work, the
 * eleventh is refused with LIMIT_EXCEEDED and the mailbox is still there.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshLocal } from '../lib/fixtures.js';
import { imapLogin } from '../lib/probes.js';
import { restart } from '../lib/docker.js';
import { applied, callWorker, ok, serverAdmin } from '../lib/worker.js';
import { has, PORTAL_ALT_URL, signInWhenReady } from '../lib/portal.js';
import { recordSecret } from '../lib/secrets.js';
import { ENV } from '../lib/env.js';

test('portal-alt → worker-breaker: 10 deletes through the portal, the 11th → LIMIT_EXCEEDED shown, mailbox kept', async () => {
  await restart(ENV.workerBreakerContainer, 30);
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${ENV.workerBreakerUrl}/healthz`)).ok) break;
    } catch {
      /* starting */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const root = await signInWhenReady('root@ops.test', PORTAL_ALT_URL);
  const boxes: Array<{ address: string; password: string }> = [];
  for (let i = 0; i < 11; i++) {
    const local = freshLocal('brk');
    const b = { address: `${local}@gamma.test`, password: `Dummy-${local}-0001` };
    recordSecret(b.password);
    ok(await callWorker('mailbox.create', serverAdmin, b));
    boxes.push(b);
  }
  await applied();
  const results: string[] = [];
  for (const [i, b] of boxes.entries()) {
    const page = `/admin/domains/gamma.test/mailboxes/${encodeURIComponent(b.address)}/delete`;
    const r = await root.post(page, { confirm: b.address }, { csrfPage: page });
    const deleted = has(r.body, 'flash-deleted');
    const limited = /LIMIT_EXCEEDED/.test(r.body);
    results.push(`${i + 1}:${deleted ? 'deleted' : limited ? 'LIMIT_EXCEEDED' : `status ${r.status}`}`);
    if (i < 10) assert.ok(deleted, `delete #${i + 1} through the portal: ${results.at(-1)}`);
    else assert.ok(limited && !deleted, `delete #11 must show LIMIT_EXCEEDED: ${results.at(-1)}`);
  }
  const last = boxes[10]!;
  assert.equal(await imapLogin(last.address, last.password), true, 'the 11th mailbox still exists');
  ok(await callWorker('mailbox.delete', serverAdmin, { address: last.address }));
});
