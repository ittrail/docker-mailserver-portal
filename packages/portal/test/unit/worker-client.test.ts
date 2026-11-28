import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ERROR_CODES, HTTP_STATUS, type Actor, type ErrorCode } from '@mailadmin/contract';
import { createWorker, WorkerCallError } from '../../src/worker/client.js';
import { guardWorker } from '../../src/worker/guard.js';
import { FakeWorker } from '../fake-worker.js';
import { captureLog, testConfig } from '../helpers.js';

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

interface Stub {
  url: string;
  seen: Seen[];
  reply: (seen: Seen) => { status: number; body: string; delayMs?: number };
  close(): Promise<void>;
}

const stubs: Stub[] = [];
after(async () => {
  for (const s of stubs) await s.close();
});

async function stub(): Promise<Stub> {
  const s: Stub = {
    url: '',
    seen: [],
    reply: () => ({ status: 200, body: JSON.stringify({ ok: true, result: {} }) }),
    close: async () => undefined,
  };
  const server: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const seen = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body };
      s.seen.push(seen);
      const r = s.reply(seen);
      setTimeout(() => {
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(r.body);
      }, r.delayMs ?? 0);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  s.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  s.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  stubs.push(s);
  return s;
}

const admin: Actor = { kind: 'server_admin', id: 'root@ops.test', ip: '203.0.113.9' };

test('a call is POST /v1/tasks/<name> with bearer token, request id and {actor, params}', async () => {
  const s = await stub();
  s.reply = () => ({ status: 200, body: JSON.stringify({ ok: true, result: { address: 'carl@alpha.test' } }) });
  const config = testConfig({ WORKER_URL: s.url });
  const w = createWorker(config, captureLog().log);
  const result = await w.call('mailbox.get', admin, { address: 'carl@alpha.test' }, 'req-123');
  assert.deepEqual(result, { address: 'carl@alpha.test' });
  assert.equal(s.seen.length, 1);
  const seen = s.seen[0]!;
  assert.equal(seen.method, 'POST');
  assert.equal(seen.url, '/v1/tasks/mailbox.get');
  assert.equal(seen.headers.authorization, `Bearer ${config.workerToken}`);
  assert.equal(seen.headers['x-request-id'], 'req-123');
  assert.match(String(seen.headers['content-type']), /^application\/json/);
  assert.deepEqual(JSON.parse(seen.body), { actor: admin, params: { address: 'carl@alpha.test' } });
});

test('every error code arrives as a WorkerCallError with that code, message and details', async () => {
  const s = await stub();
  const w = createWorker(testConfig({ WORKER_URL: s.url }), captureLog().log);
  for (const code of ERROR_CODES) {
    s.reply = () => ({
      status: HTTP_STATUS[code],
      body: JSON.stringify({ ok: false, error: { code, message: `m-${code}`, details: { field: 'address' } } }),
    });
    await assert.rejects(
      w.call('mailbox.get', admin, { address: 'carl@alpha.test' }, 'r'),
      (err: unknown) => err instanceof WorkerCallError && err.code === code && err.details?.field === 'address',
      code,
    );
  }
});

test('an unknown error code is reported as INTERNAL; a body that is no WorkerResponse as WORKER_UNREACHABLE', async () => {
  const s = await stub();
  const w = createWorker(testConfig({ WORKER_URL: s.url }), captureLog().log);
  s.reply = () => ({ status: 500, body: JSON.stringify({ ok: false, error: { code: 'BOGUS', message: 'x' } }) });
  await assert.rejects(w.call('status.get', admin, {}, 'r'), (e: unknown) => e instanceof WorkerCallError && e.code === 'INTERNAL');
  s.reply = () => ({ status: 502, body: '<html>bad gateway</html>' });
  await assert.rejects(w.call('status.get', admin, {}, 'r'), (e: unknown) => e instanceof WorkerCallError && e.code === 'WORKER_UNREACHABLE');
});

test('a closed port answers WORKER_UNREACHABLE with applied "no"', async () => {
  const s = await stub();
  const url = s.url;
  await s.close();
  const w = createWorker(testConfig({ WORKER_URL: url }), captureLog().log);
  await assert.rejects(
    w.call('status.get', admin, {}, 'r'),
    (e: unknown) => e instanceof WorkerCallError && e.code === 'WORKER_UNREACHABLE' && e.details?.applied === 'no',
  );
});

test('a timeout answers WORKER_UNREACHABLE with applied "unknown"', async () => {
  const s = await stub();
  s.reply = () => ({ status: 200, body: JSON.stringify({ ok: true, result: {} }), delayMs: 400 });
  const w = createWorker(testConfig({ WORKER_URL: s.url }), captureLog().log, { timeoutMs: 50 });
  await assert.rejects(
    w.call('mailbox.setPassword', admin, { address: 'carl@alpha.test', password: 'a-long-enough-password' }, 'r'),
    (e: unknown) => e instanceof WorkerCallError && e.code === 'WORKER_UNREACHABLE' && e.details?.applied === 'unknown',
  );
});

test('a call may ask for a shorter timeout than the default (the overview counters)', async () => {
  const s = await stub();
  s.reply = () => ({ status: 200, body: JSON.stringify({ ok: true, result: { total: 3, page: 1, pageSize: 1, items: [] } }), delayMs: 400 });
  const w = createWorker(testConfig({ WORKER_URL: s.url }), captureLog().log);
  const started = Date.now();
  await assert.rejects(
    w.call('fail2ban.bans.list', admin, { page: 1, pageSize: 1 }, 'r', { timeoutMs: 60 }),
    (e: unknown) => e instanceof WorkerCallError && e.code === 'WORKER_UNREACHABLE',
  );
  assert.ok(Date.now() - started < 350, 'it gave up after its own timeout, not the default');
  // without the option the same call waits for the answer
  assert.equal((await w.call('fail2ban.bans.list', admin, { page: 1, pageSize: 1 }, 'r')).total, 3);
});

test('the scope guard passes the timeout on to the worker it wraps', async () => {
  const seen: unknown[] = [];
  const inner = { call: (...args: unknown[]) => (seen.push(args[4]), Promise.resolve({} as never)) };
  const guarded = guardWorker(inner, captureLog().log);
  await guarded.call('status.get', admin, {}, 'r', { timeoutMs: 1234 });
  await guarded.call('status.get', admin, {}, 'r');
  assert.deepEqual(seen, [{ timeoutMs: 1234 }, undefined]);
});

test('the default timeout is 70 seconds', () => {
  const w = createWorker(testConfig(), captureLog().log);
  assert.equal(w.timeoutMs, 70_000);
});

test('the password of a mailbox.setPassword call appears in no log line at any level', async () => {
  const s = await stub();
  const password = 'Secret-Test-Password-9f3c';
  const logs = captureLog('debug');
  const w = createWorker(testConfig({ WORKER_URL: s.url }), logs.log);
  s.reply = () => ({ status: 200, body: JSON.stringify({ ok: true, result: {} }) });
  await w.call('mailbox.setPassword', admin, { address: 'carl@alpha.test', password }, 'r1');
  s.reply = () => ({ status: 409, body: JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'deactivated' } }) });
  await assert.rejects(w.call('mailbox.setPassword', admin, { address: 'carl@alpha.test', password }, 'r2'));
  s.reply = () => ({ status: 200, body: 'not json' });
  await assert.rejects(w.call('mailbox.setPassword', admin, { address: 'carl@alpha.test', password }, 'r3'));
  assert.ok(logs.raw.length >= 3, 'calls are logged');
  for (const line of logs.raw) {
    assert.ok(!line.includes(password), line);
    assert.ok(!line.includes(testConfig().workerToken), line);
  }
});

/* ------------------------------------------------------------- the fake worker */

const anna: Actor = { kind: 'domain_admin', id: 'anna@alpha.test', domains: ['alpha.test', 'beta.test'], protectedAddresses: ['anna@alpha.test'] };

async function code(p: Promise<unknown>): Promise<ErrorCode | 'WORKER_UNREACHABLE' | 'ok'> {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof WorkerCallError) return err.code;
    throw err;
  }
}

test('the fake refuses a domain admin outside their domain with FORBIDDEN_SCOPE and changes nothing', async () => {
  const fake = new FakeWorker();
  const before = JSON.stringify(fake.snapshot());
  assert.equal(await code(fake.call('mailbox.setPassword', anna, { address: 'karl@gamma.test', password: 'a-long-enough-password' }, 'r')), 'FORBIDDEN_SCOPE');
  assert.equal(await code(fake.call('mailboxes.list', anna, { domain: 'gamma.test' }, 'r')), 'FORBIDDEN_SCOPE');
  assert.equal(await code(fake.call('alias.addTarget', anna, { alias: 'x@gamma.test', target: 'carl@alpha.test' }, 'r')), 'FORBIDDEN_SCOPE');
  assert.equal(JSON.stringify(fake.snapshot()), before);
  const err = await fake.call('mailbox.delete', anna, { address: 'karl@gamma.test' }, 'r').catch((e: unknown) => e);
  assert.ok(err instanceof WorkerCallError && err.details?.reason === 'domain');
});

test('the fake applies TASKS[...].actors: a domain admin cannot call server-only tasks', async () => {
  const fake = new FakeWorker();
  for (const task of ['status.get', 'mailbox.restore', 'dkim.createPending', 'fail2ban.bans.list'] as const) {
    const params = task === 'mailbox.restore' ? { trashId: 'trash-00000001', password: 'a-long-enough-password' } : task === 'dkim.createPending' ? { domain: 'alpha.test' } : {};
    const e = await fake.call(task, anna, params as never, 'r').catch((x: unknown) => x);
    assert.ok(e instanceof WorkerCallError && e.code === 'FORBIDDEN_SCOPE' && e.details?.reason === 'kind', task);
  }
});

test('the fake refuses protected addresses and catch-alls for a domain admin', async () => {
  const fake = new FakeWorker();
  const e1 = await fake.call('mailbox.setPassword', anna, { address: 'anna@alpha.test', password: 'a-long-enough-password' }, 'r').catch((x: unknown) => x);
  assert.ok(e1 instanceof WorkerCallError && e1.details?.reason === 'protected');
  const e2 = await fake.call('alias.addTarget', anna, { alias: '@alpha.test', target: 'carl@alpha.test' }, 'r').catch((x: unknown) => x);
  assert.ok(e2 instanceof WorkerCallError && e2.details?.reason === 'catch_all');
});

test('the fake validates input: a non-normalized address is INVALID_INPUT', async () => {
  const fake = new FakeWorker();
  const e = await fake.call('mailbox.get', anna, { address: 'Carl@Alpha.Test' }, 'r').catch((x: unknown) => x);
  assert.ok(e instanceof WorkerCallError && e.code === 'INVALID_INPUT' && e.details?.field === 'address');
});

test('the fake records every call and mirrors the shape of a real server', async () => {
  const fake = new FakeWorker();
  const root: Actor = { kind: 'server_admin', id: 'root@ops.test' };
  const domains = await fake.call('domains.list', root, {}, 'r');
  const catchAlls = domains.filter((d) => d.catchAllTargets !== null);
  assert.ok(catchAlls.length >= 12, 'twelve catch-alls');
  assert.ok(domains.some((d) => d.mailboxes === 0 && d.catchAllTargets !== null), 'alias-only domain');
  assert.ok(domains.some((d) => d.dkimActiveSelector === null), 'a domain without DKIM');
  const aliases = await fake.call('aliases.list', root, {}, 'r');
  assert.ok(aliases.some((a) => a.targets.length > 1), 'several targets');
  assert.ok(aliases.some((a) => a.kind === 'mailbox_forward' && a.keepsLocalCopy === true));
  assert.ok(aliases.some((a) => a.kind === 'mailbox_forward' && a.keepsLocalCopy === false));
  assert.ok(aliases.some((a) => a.danglingTargets.length > 0));
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[0]!.task, 'domains.list');
});

test('the fake honours read-only mode and injected failures', async () => {
  const fake = new FakeWorker({ readOnly: true });
  const root: Actor = { kind: 'server_admin', id: 'root@ops.test' };
  assert.equal(await code(fake.call('mailbox.deactivate', root, { address: 'carl@alpha.test' }, 'r')), 'READ_ONLY');
  assert.equal(await code(fake.call('mailbox.get', root, { address: 'carl@alpha.test' }, 'r')), 'ok');
  fake.readOnly = false;
  fake.failNext('mailbox.deactivate', { code: 'COMMAND_FAILED', message: 'x', details: { applied: 'no' } });
  assert.equal(await code(fake.call('mailbox.deactivate', root, { address: 'carl@alpha.test' }, 'r')), 'COMMAND_FAILED');
  assert.equal(await code(fake.call('mailbox.deactivate', root, { address: 'carl@alpha.test' }, 'r')), 'ok');
  fake.unreachable = true;
  assert.equal(await code(fake.call('mailbox.get', root, { address: 'carl@alpha.test' }, 'r')), 'WORKER_UNREACHABLE');
});

test('errors.ts maps every worker code to a message in both languages; READ_ONLY names the read-only mode', async () => {
  const { workerErrorKey, workerErrorStatus } = await import('../../src/http/errors.js');
  const { t } = await import('../../src/i18n/index.js');
  for (const c of [...ERROR_CODES, 'WORKER_UNREACHABLE'] as const) {
    const key = workerErrorKey(c);
    assert.ok(t('de', key).length > 5 && t('en', key).length > 5, c);
    const status = workerErrorStatus(c);
    assert.ok(status >= 400 && status < 600, c);
  }
  assert.match(t('en', workerErrorKey('READ_ONLY')), /portal is in read-only mode/);
  assert.match(t('de', workerErrorKey('READ_ONLY')), /Nur-Lese-Modus/);
  assert.equal(workerErrorStatus('FORBIDDEN_SCOPE'), 403);
  assert.equal(workerErrorStatus('CONFLICT'), 409);
});

test('a quiet call writes no log line of its own when it fails; the caller writes the one line', async () => {
  const s = await stub();
  s.reply = () => ({ status: 409, body: JSON.stringify({ ok: false, error: { code: 'CONFLICT', message: 'expired', details: { reason: 'expired' } } }) });
  const cap = captureLog();
  const w = createWorker(testConfig({ WORKER_URL: s.url }), cap.log);
  const system: Actor = { kind: 'system', id: 'portal' };
  await assert.rejects(w.call('profile.sign', system, { profile: '<plist/>' }, 'r1', { quiet: true }), (e: WorkerCallError) => e.code === 'CONFLICT');
  s.reply = () => ({ status: 200, body: 'no json' });
  await assert.rejects(w.call('profile.sign', system, { profile: '<plist/>' }, 'r2', { quiet: true }), (e: WorkerCallError) => e.code === 'WORKER_UNREACHABLE');
  const closed = createWorker(testConfig({ WORKER_URL: 'http://127.0.0.1:9' }), cap.log);
  await assert.rejects(closed.call('profile.sign', system, { profile: '<plist/>' }, 'r3', { quiet: true }), (e: WorkerCallError) => e.code === 'WORKER_UNREACHABLE');
  assert.deepEqual(cap.lines.filter((l) => l.level !== 'debug'), [], 'no line at info or above');
  await assert.rejects(w.call('profile.sign', system, { profile: '<plist/>' }, 'r4'));
  assert.equal(cap.lines.filter((l) => l.level !== 'debug').length, 1, 'without quiet the client still logs');
});
