/**
 * Worker guards: token, read-only instance, delete breaker, body limit, hostile input,
 * mailserver outage — and, last, secrecy of the worker's log over the whole suite.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HEALTH_PATH, MAX_BODY_BYTES, TASKS, TASK_NAMES, type TaskName } from '@mailadmin/contract';
import { ENV } from '../lib/env.js';
import { freshLocal } from '../lib/fixtures.js';
import { logs } from '../lib/docker.js';
import { exists, must, startMailserver, stopMailserver } from '../lib/mailserver.js';
import { thresholdState } from '../lib/routes.js';
import {
  applied,
  assertOnlyChanged,
  AWKWARD_PASSWORDS,
  callTaskPath,
  callWorker,
  err,
  ok,
  serverAdmin,
  snapshot,
} from '../lib/worker.js';

test('GET /healthz answers {"ok":true} without a token', async () => {
  const res = await fetch(`${ENV.workerUrl}${HEALTH_PATH}`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test('missing and wrong token → UNAUTHORIZED, for a read and a write task; nothing written', async () => {
  const before = await snapshot();
  const local = freshLocal('tok');
  for (const token of [null, '', 'wrong-token-0123456789abcdef0123456789', `${ENV.workerToken}x`, ENV.workerToken.slice(0, -1)]) {
    err(await callWorker('status.get', serverAdmin, {}, { token }), 'UNAUTHORIZED');
    err(await callWorker('mailbox.create', serverAdmin, { address: `${local}@alpha.test`, password: 'Dummy-token-0001' }, { token }), 'UNAUTHORIZED');
  }
  err(await callWorker('status.get', serverAdmin, {}, { headers: { authorization: `Basic ${Buffer.from(`x:${ENV.workerToken}`).toString('base64')}` }, token: null }), 'UNAUTHORIZED');
  await assertOnlyChanged(before, {});
});

/** Valid parameters for every write task, so READ_ONLY is the only reason to refuse. */
const writeParams: Partial<Record<TaskName, unknown>> = {
  'mailbox.create': { address: 'ro-new@gamma.test', password: 'Dummy-readonly-0001' },
  'mailbox.setPassword': { address: 'gina@gamma.test', password: 'Dummy-readonly-0002' },
  'mailbox.deactivate': { address: 'gina@gamma.test' },
  'mailbox.reactivate': { address: 'gina@gamma.test' },
  'mailbox.delete': { address: 'gina@gamma.test' },
  'mailbox.restore': { trashId: 'abcdefgh-1234', password: 'Dummy-readonly-0003' },
  'alias.addTarget': { alias: 'ro-alias@gamma.test', target: 'ben@gamma.test' },
  'alias.removeTarget': { alias: 'team@alpha.test', target: 'carl@alpha.test' },
  'dkim.createPending': { domain: 'gamma.test' },
  'dkim.discardPending': { domain: 'gamma.test' },
  'dkim.activatePending': { domain: 'gamma.test' },
  'fail2ban.unban': { ip: '192.0.2.99', mode: 'permanent' },
  'fail2ban.ignore.remove': { ip: '192.0.2.99', scope: 'runtime' },
  // contract 1.2.0 (profile.sign is no write: it runs in read-only mode, 18-profile)
  'fail2ban.settings.set': { maxRetry: 2, findTimeSeconds: 600, banTimeSeconds: 600 },
  'fail2ban.settings.reset': {},
  // contract 1.3.0 (19-quota checks READ_ONLY for it as well, with the quota file)
  'mailbox.setQuota': { address: 'gina@gamma.test', quotaBytes: 104_857_600 },
};

test('WORKER_READ_ONLY=true: every write task → READ_ONLY, files unchanged; reads work; status says readOnly', async () => {
  const before = await snapshot();
  const thresholdsBefore = await thresholdState();
  const writes = TASK_NAMES.filter((t) => TASKS[t].write);
  assert.deepEqual(writes.sort(), Object.keys(writeParams).sort(), 'the test does not cover every write task');
  for (const task of writes) {
    const r = await callTaskPath(`/v1/tasks/${task}`, { actor: serverAdmin, params: writeParams[task] }, { url: ENV.workerReadOnlyUrl });
    err(r, 'READ_ONLY');
  }
  await assertOnlyChanged(before, {});
  assert.equal(await thresholdState(), thresholdsBefore, 'the fail2ban thresholds changed');
  const st = ok(await callWorker('status.get', serverAdmin, {}, { url: ENV.workerReadOnlyUrl }));
  assert.equal(st.worker.readOnly, true);
  ok(await callWorker('mailboxes.list', serverAdmin, { domain: 'alpha.test' }, { url: ENV.workerReadOnlyUrl }));
});

test('delete breaker: the 11th delete within the hour → LIMIT_EXCEEDED (MAX_DELETES_PER_HOUR=10)', async (t) => {
  const st = ok(await callWorker('status.get', serverAdmin, {}, { url: ENV.workerBreakerUrl }));
  assert.equal(st.worker.maxDeletesPerHour, 10);
  // Fresh stack (tests/run.sh): this instance has deleted nothing yet → exactly 10 pass.
  // A second run on the same stack within the hour finds the breaker partly used.
  const earlier = ((await logs(ENV.workerBreakerContainer)).match(/mailbox\.delete/g) ?? []).length;
  const addrs: string[] = [];
  for (let i = 0; i < 11; i++) {
    const local = freshLocal(`brk${i}`);
    addrs.push(`${local}@gamma.test`);
    ok(await callWorker('mailbox.create', serverAdmin, { address: `${local}@gamma.test`, password: `Dummy-${local}-0001` }));
  }
  await applied();
  let passed = 0;
  let refused: Awaited<ReturnType<typeof callWorker<'mailbox.delete'>>> | null = null;
  for (const address of addrs) {
    const r = await callWorker('mailbox.delete', serverAdmin, { address }, { url: ENV.workerBreakerUrl });
    if (r.ok) passed++;
    else {
      refused = r;
      break;
    }
  }
  assert.ok(refused, 'eleven deletes in a row passed');
  err(refused, 'LIMIT_EXCEEDED');
  if (earlier === 0) assert.equal(passed, 10, 'deletes before LIMIT_EXCEEDED on a fresh breaker');
  else t.diagnostic(`breaker already used (${earlier} earlier log mentions); ${passed} passed before LIMIT_EXCEEDED`);
  assert.ok(passed <= 10);
  await applied();
  const before = await snapshot();
  const rest = addrs.slice(passed);
  err(await callWorker('mailbox.delete', serverAdmin, { address: rest[0]! }, { url: ENV.workerBreakerUrl }), 'LIMIT_EXCEEDED');
  await assertOnlyChanged(before, {});
  // the other worker instance has its own (high) limit; it also cleans up
  for (const address of rest) ok(await callWorker('mailbox.delete', serverAdmin, { address }));
});

test('a body over 64 kB → INVALID_INPUT', async () => {
  const big = JSON.stringify({ actor: serverAdmin, params: { domain: 'alpha.test', pad: 'x'.repeat(MAX_BODY_BYTES) } });
  const r = await callTaskPath('/v1/tasks/mailboxes.list', null, { rawBody: big });
  err(r, 'INVALID_INPUT');
});

test('malformed requests → INVALID_INPUT: not JSON, no actor, unknown actor kind, unknown parameter, wrong types', async () => {
  err(await callTaskPath('/v1/tasks/status.get', null, { rawBody: '{not json' }), 'INVALID_INPUT');
  err(await callTaskPath('/v1/tasks/status.get', { params: {} }), 'INVALID_INPUT');
  err(await callTaskPath('/v1/tasks/status.get', { actor: { kind: 'root', id: 'x' }, params: {} }), 'INVALID_INPUT');
  err(await callTaskPath('/v1/tasks/mailbox.get', { actor: serverAdmin, params: { address: 'carl@alpha.test', extra: 1 } }), 'INVALID_INPUT');
  err(await callTaskPath('/v1/tasks/mailbox.get', { actor: serverAdmin, params: { address: ['carl@alpha.test'] } }), 'INVALID_INPUT');
  err(await callTaskPath('/v1/tasks/mailbox.get', { actor: serverAdmin, params: { address: 42 } }), 'INVALID_INPUT');
});

test('shell metacharacters, ../, newlines and NUL bytes → INVALID_INPUT, nothing executed, nothing written', async () => {
  const before = await snapshot();
  const evil = [
    'x$(touch /tmp/pwned-1)@alpha.test',
    'x`touch /tmp/pwned-2`@alpha.test',
    'x;touch /tmp/pwned-3@alpha.test',
    'x|touch /tmp/pwned-4@alpha.test',
    '../../../etc/passwd@alpha.test',
    'x@../../etc',
    'x\n@alpha.test',
    'x@alpha.test\nevil@alpha.test|{PLAIN}x',
    'x\u0000@alpha.test',
    "x'@alpha.test",
    'x"@alpha.test',
  ];
  for (const address of evil) {
    err(await callWorker('mailbox.create', serverAdmin, { address, password: 'Dummy-evil-0000001' }), 'INVALID_INPUT');
    err(await callWorker('mailbox.get', serverAdmin, { address }), 'INVALID_INPUT');
    err(await callWorker('alias.addTarget', serverAdmin, { alias: 'ok-evil@alpha.test', target: address }), 'INVALID_INPUT');
  }
  // A leading '-' is only refused for NEW addresses (validate.ts NEW_LOCAL). For an existing
  // address it is a valid shape (SAFE_LOCAL allows '-'), so get/delete answer NOT_FOUND, and
  // the name must not turn into a command option on the way (doveadm kick -- …).
  err(await callWorker('mailbox.create', serverAdmin, { address: '-rf@alpha.test', password: 'Dummy-evil-0000001' }), 'INVALID_INPUT');
  err(await callWorker('mailbox.get', serverAdmin, { address: '-rf@alpha.test' }), 'NOT_FOUND');
  err(await callWorker('mailbox.delete', serverAdmin, { address: '-rf@alpha.test' }), 'NOT_FOUND');
  err(await callWorker('mailbox.create', serverAdmin, { address: 'evilpw@alpha.test', password: 'Dummy\u0000nul-000001' }), 'INVALID_INPUT');
  err(await callWorker('dkim.get', serverAdmin, { domain: 'alpha.test/../../x' }), 'INVALID_INPUT');
  for (let i = 1; i <= 4; i++) assert.equal(await exists(`/tmp/pwned-${i}`), false, `command ${i} was executed`);
  await assertOnlyChanged(before, {});
});

test('mailserver stopped → MAILSERVER_UNAVAILABLE; it works again after the start without restarting the worker', async () => {
  await stopMailserver();
  try {
    err(await callWorker('mailboxes.list', serverAdmin, {}), 'MAILSERVER_UNAVAILABLE');
    err(await callWorker('mailbox.create', serverAdmin, { address: `${freshLocal('down')}@gamma.test`, password: 'Dummy-down-000001' }), 'MAILSERVER_UNAVAILABLE');
    const st = ok(await callWorker('status.get', serverAdmin, {}));
    assert.equal(st.mailserver.running, false);
  } finally {
    await startMailserver();
  }
  ok(await callWorker('mailboxes.list', serverAdmin, { domain: 'alpha.test' }));
  assert.equal(ok(await callWorker('status.get', serverAdmin, {})).mailserver.running, true);
});

test('a change the mailserver does not apply → COMMAND_FAILED (change detector stopped; F4)', async () => {
  // errors.ts: COMMAND_FAILED = "a command … failed or the change did not take effect".
  await must(['supervisorctl', 'stop', 'changedetector']);
  try {
    const local = freshLocal('nodet');
    const r = await callWorker('mailbox.create', serverAdmin, { address: `${local}@gamma.test`, password: `Dummy-${local}-0001` }, { timeoutMs: 180_000 });
    err(r, 'COMMAND_FAILED');
  } finally {
    await must(['supervisorctl', 'start', 'changedetector']);
  }
  await applied();
  ok(await callWorker('mailboxes.list', serverAdmin, { domain: 'gamma.test' }));
});

test('secrecy (after the whole contract suite): the worker logs contain no password, no hash, no token', async () => {
  for (const container of [ENV.workerContainer, ENV.workerBreakerContainer, 'mailadmin-test-worker-ro-1']) {
    const text = await logs(container);
    assert.ok(text.length > 0, `${container}: empty log`);
    assert.equal(text.includes('Dummy-'), false, `${container}: a test password in the log`);
    for (const p of AWKWARD_PASSWORDS) assert.equal(text.includes(p), false, `${container}: an awkward test password in the log`);
    assert.equal(/\$6\$|\{SHA512-CRYPT\}|\$2[aby]\$/.test(text), false, `${container}: a password hash in the log`);
    assert.equal(text.includes(ENV.workerToken), false, `${container}: the worker token in the log`);
    assert.equal(/BEGIN (RSA )?PRIVATE KEY/.test(text), false, `${container}: a private key in the log`);
  }
});
