import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { createServer, type TaskRunner } from '../../src/http/server.js';
import { TaskError } from '../../src/http/errors.js';
import { loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/log.js';

const TOKEN = 'test-token-0123456789-abcdefghijklmnop';
const config = loadConfig({ WORKER_TOKEN: TOKEN, MAILSERVER_CONTAINER: 'mailadmin-wdev-mailserver-1' });

async function withServer(run: TaskRunner, fn: (base: string, port: number, logs: string[]) => Promise<void>) {
  const logs: string[] = [];
  const server = createServer(config, createLogger('debug', (l) => logs.push(l)), run);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(`http://127.0.0.1:${port}`, port, logs);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function j(res: Response): Promise<any> { return res.json(); }

const okRunner: TaskRunner = async (name) => ({ ran: name });
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const body = JSON.stringify({ actor: { kind: 'system', id: 'portal' }, params: {} });

test('no Authorization → 401 UNAUTHORIZED', async () => {
  await withServer(okRunner, async (base) => {
    const res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body });
    assert.equal(res.status, 401);
    const json = await j(res);
    assert.deepEqual(json.ok, false);
    assert.equal(json.error.code, 'UNAUTHORIZED');
  });
});

test('wrong token of equal length → 401; wrong scheme → 401', async () => {
  await withServer(okRunner, async (base) => {
    const wrong = TOKEN.slice(0, -1) + (TOKEN.endsWith('p') ? 'q' : 'p');
    let res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body, headers: { authorization: `Bearer ${wrong}` } });
    assert.equal(res.status, 401);
    res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body, headers: { authorization: `Basic ${TOKEN}` } });
    assert.equal(res.status, 401);
  });
});

test('GET /healthz without token → 200 {"ok":true}', async () => {
  await withServer(okRunner, async (base) => {
    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '{"ok":true}');
  });
});

test('correct token runs the task and wraps the result', async () => {
  await withServer(okRunner, async (base) => {
    const res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body, headers: auth });
    assert.equal(res.status, 200);
    assert.deepEqual(await j(res), { ok: true, result: { ran: 'status.get' } });
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  });
});

test('POST /v1/tasks/nope → 404 UNKNOWN_TASK; GET on a task path → 404', async () => {
  let called = false;
  await withServer(async () => { called = true; return {}; }, async (base) => {
    let res = await fetch(`${base}/v1/tasks/nope`, { method: 'POST', body, headers: auth });
    assert.equal(res.status, 404);
    assert.equal((await j(res)).error.code, 'UNKNOWN_TASK');
    res = await fetch(`${base}/v1/tasks/status.get`, { headers: auth });
    assert.equal(res.status, 404);
    assert.equal((await j(res)).error.code, 'UNKNOWN_TASK');
    res = await fetch(`${base}/v1/tasks/constructor`, { method: 'POST', body, headers: auth });
    assert.equal(res.status, 404);
  });
  assert.equal(called, false);
});

test('invalid JSON → 400 INVALID_INPUT', async () => {
  await withServer(okRunner, async (base) => {
    const res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body: '{"actor":', headers: auth });
    assert.equal(res.status, 400);
    assert.equal((await j(res)).error.code, 'INVALID_INPUT');
  });
});

test('body of 65537 bytes → 400 INVALID_INPUT, connection not left hanging', async () => {
  await withServer(okRunner, async (base) => {
    const big = JSON.stringify({ actor: { kind: 'system', id: 'portal' }, params: { pad: 'a'.repeat(65537) } }).slice(0, 65537);
    assert.equal(Buffer.byteLength(big), 65537);
    const res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body: big, headers: auth, signal: AbortSignal.timeout(5000) });
    assert.equal(res.status, 400);
    assert.equal((await j(res)).error.code, 'INVALID_INPUT');
  });
});

test('a chunked body over the limit without Content-Length is cut off as well', async () => {
  await withServer(okRunner, async (_base, port) => {
    const result = await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/tasks/status.get', headers: { authorization: `Bearer ${TOKEN}`, 'transfer-encoding': 'chunked' } }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      });
      req.on('error', reject);
      req.setTimeout(5000, () => reject(new Error('hung')));
      // Keep writing well past the limit; the server must answer and close.
      let sent = 0;
      const pump = () => {
        while (sent < 200_000) {
          sent += 8192;
          if (!req.write('a'.repeat(8192))) { req.once('drain', pump); return; }
        }
        req.end();
      };
      pump();
    });
    assert.equal(result.status, 400);
    assert.equal(JSON.parse(result.text).error.code, 'INVALID_INPUT');
  });
});

test('runner throwing TaskError(CONFLICT) → 409 with the fixed envelope', async () => {
  await withServer(async () => { throw new TaskError('CONFLICT', 'x'); }, async (base) => {
    const res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body, headers: auth });
    assert.equal(res.status, 409);
    assert.deepEqual(await j(res), { ok: false, error: { code: 'CONFLICT', message: 'x' } });
  });
});

test('TaskError details are passed on', async () => {
  await withServer(async () => { throw new TaskError('INVALID_INPUT', 'bad', { field: 'address' }); }, async (base) => {
    const res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body, headers: auth });
    assert.equal(res.status, 400);
    assert.deepEqual((await j(res)).error, { code: 'INVALID_INPUT', message: 'bad', details: { field: 'address' } });
  });
});

test('runner throwing a plain Error → 500 INTERNAL, body does not contain the message, log does', async () => {
  await withServer(async () => { throw new Error('boom'); }, async (base, _port, logs) => {
    const res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body, headers: auth });
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.ok(!text.includes('boom'));
    assert.equal(JSON.parse(text).error.code, 'INTERNAL');
    assert.ok(logs.some((l) => l.includes('boom')));
  });
});

test('x-request-id is echoed, or generated, and handed to the runner', async () => {
  const seen: string[] = [];
  await withServer(async (_n: string, _b: unknown, reqId: string) => { seen.push(reqId); return {}; }, async (base) => {
    let res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body, headers: { ...auth, 'x-request-id': 'abc-123' } });
    assert.equal(res.headers.get('x-request-id'), 'abc-123');
    res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body, headers: auth });
    const generated = res.headers.get('x-request-id');
    assert.match(generated ?? '', /^[0-9a-f-]{36}$/);
    // A request id that is not a plain token is replaced, not echoed.
    res = await fetch(`${base}/v1/tasks/status.get`, { method: 'POST', body, headers: { ...auth, 'x-request-id': 'a"b{}' } });
    assert.match(res.headers.get('x-request-id') ?? '', /^[0-9a-f-]{36}$/);
    assert.deepEqual(seen.slice(0, 2), ['abc-123', generated]);
  });
});

test('unknown paths need the token too and do not reveal anything', async () => {
  await withServer(okRunner, async (base) => {
    let res = await fetch(`${base}/v1/other`);
    assert.equal(res.status, 401);
    res = await fetch(`${base}/v1/other`, { headers: auth });
    assert.equal(res.status, 404);
  });
});

test('slow clients do not keep a socket open forever (headers timeout set)', async () => {
  const server = createServer(config, createLogger('error', () => {}), okRunner);
  assert.ok(server.headersTimeout > 0 && server.headersTimeout <= 30000);
  assert.ok(server.requestTimeout > 0 && server.requestTimeout <= 120000);
  server.close();
  void net;
});
