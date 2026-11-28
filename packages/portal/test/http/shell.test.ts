import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp } from '../helpers.js';
import { clientIp } from '../../src/http/security.js';
import type { Request } from 'express';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(): Promise<TestApp> {
  const a = await startApp({
    extraRoutes: [
      {
        method: 'GET',
        path: '/__test/boom',
        role: 'public',
        handler: () => {
          throw new Error('secret-internal-detail-4711');
        },
      },
      {
        method: 'GET',
        path: '/__test/server-only',
        role: 'server_admin',
        handler: (ctx) => {
          ctx.res.type('text/plain').send('server-admin-content');
        },
      },
    ],
  });
  apps.push(a);
  return a;
}

function cspOf(res: Response): string {
  return res.headers.get('content-security-policy') ?? '';
}

test('every response carries the security headers and a fresh nonce', async () => {
  const a = await app();
  const paths = ['/healthz', '/does-not-exist', '/__test/boom', '/assets/style.css', '/'];
  const nonces = new Set<string>();
  for (const path of paths) {
    const res = await fetch(a.url + path, { redirect: 'manual' });
    await res.arrayBuffer();
    const csp = cspOf(res);
    assert.match(csp, /default-src 'self'/, path);
    assert.match(csp, /frame-ancestors 'none'/, path);
    assert.doesNotMatch(csp, /unsafe-inline/, path);
    const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];
    assert.ok(nonce, `nonce on ${path}`);
    nonces.add(nonce);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', path);
    assert.match(res.headers.get('strict-transport-security') ?? '', /max-age=\d+/, path);
    assert.equal(res.headers.get('x-powered-by'), null, path);
  }
  assert.equal(nonces.size, paths.length, 'a nonce is never reused');
});

function fakeReq(remoteAddress: string, xff?: string): Request {
  return { socket: { remoteAddress }, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } } as unknown as Request;
}

test('clientIp trusts X-Forwarded-For only from the configured proxies', () => {
  const trusted = ['198.51.100.4'];
  assert.equal(clientIp(fakeReq('198.51.100.4', '203.0.113.9'), trusted), '203.0.113.9');
  assert.equal(clientIp(fakeReq('::ffff:198.51.100.4', '203.0.113.9'), trusted), '203.0.113.9');
  assert.equal(clientIp(fakeReq('198.51.100.1', '203.0.113.9'), trusted), '198.51.100.1');
  assert.equal(clientIp(fakeReq('198.51.100.4', '1.1.1.1, 203.0.113.9'), trusted), '203.0.113.9');
  assert.equal(clientIp(fakeReq('198.51.100.4'), trusted), '198.51.100.4');
  assert.equal(clientIp(fakeReq('198.51.100.4', 'garbage'), trusted), '198.51.100.4');
  assert.equal(clientIp(fakeReq('10.1.2.3', '203.0.113.9'), ['10.0.0.0/8']), '203.0.113.9');
  assert.equal(clientIp(fakeReq('10.1.2.3', '203.0.113.7, 10.9.9.9'), ['10.0.0.0/8']), '203.0.113.7');
});

test('an unknown path answers a 404 page in the request language without a stack trace', async () => {
  const a = await app();
  const en = await fetch(a.url + '/nope', { headers: { 'accept-language': 'en-GB,en;q=0.9' } });
  const enBody = await en.text();
  assert.equal(en.status, 404);
  assert.match(en.headers.get('content-type') ?? '', /text\/html/);
  assert.match(enBody, /Page not found/);
  assert.match(enBody, /<html lang="en"/);
  const de = await fetch(a.url + '/nope', { headers: { 'accept-language': 'de-AT' } });
  const deBody = await de.text();
  assert.equal(de.status, 404);
  assert.match(deBody, /Seite nicht gefunden/);
  assert.doesNotMatch(deBody + enBody, /at .*\.js:\d+/);
});

test('a throwing handler answers a 500 page; the error is logged, not shown', async () => {
  const a = await app();
  const res = await fetch(a.url + '/__test/boom', { headers: { 'accept-language': 'en' } });
  const body = await res.text();
  assert.equal(res.status, 500);
  assert.doesNotMatch(body, /secret-internal-detail-4711/);
  assert.doesNotMatch(body, /Error:|\.js:\d+/);
  assert.ok(a.logs.some((l) => l.level === 'error' && JSON.stringify(l).includes('secret-internal-detail-4711')));
});

test('/healthz answers {"ok":true} and sets no cookie', async () => {
  const a = await app();
  const res = await fetch(a.url + '/healthz');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(res.headers.get('set-cookie'), null);
});

test('a server_admin route without a session redirects to /admin/login and never serves its content', async () => {
  const a = await app();
  const res = await fetch(a.url + '/__test/server-only', { redirect: 'manual' });
  const body = await res.text();
  assert.ok([302, 303].includes(res.status), `status ${res.status}`);
  assert.equal(new URL(res.headers.get('location') ?? '', a.url).pathname, '/admin/login');
  assert.doesNotMatch(body, /server-admin-content/);
});

test('every line the app logs is one JSON object with ts, level and msg; request lines name the route, not the URL', async () => {
  const a = await app();
  await (await fetch(a.url + '/healthz')).text();
  await (await fetch(a.url + '/nope/some-secret-path-token')).text();
  for (const line of a.rawLogs) {
    const obj = JSON.parse(line) as Record<string, unknown>;
    assert.equal(typeof obj.ts, 'string');
    assert.equal(typeof obj.level, 'string');
    assert.equal(typeof obj.msg, 'string');
  }
  assert.ok(a.logs.some((l) => l.msg === 'request' && l.route === '/healthz' && typeof l.reqId === 'string'));
  assert.ok(!a.rawLogs.some((l) => l.includes('some-secret-path-token')));
});
