import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { startApp, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(): Promise<TestApp> {
  const a = await startApp();
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', new Date());
  apps.push(a);
  return a;
}

test('the start page sets no cookie and stores no session', async () => {
  const a = await app();
  const res = await fetch(a.url + '/');
  assert.equal(res.status, 200);
  await res.text();
  assert.deepEqual(res.headers.getSetCookie(), []);
  assert.equal((a.deps.db.prepare('SELECT count(*) AS n FROM sessions').get() as { n: number }).n, 0);
});

test('a form page issues the session cookie with __Host- prefix, Secure, HttpOnly, SameSite=Lax, Path=/ and no Domain', async () => {
  const a = await app();
  const res = await fetch(a.url + '/forgot');
  await res.text();
  const cookies = res.headers.getSetCookie().filter((c) => c.startsWith('__Host-mailadmin='));
  assert.equal(cookies.length, 1);
  const parts = cookies[0]!.split(';').map((p) => p.trim().toLowerCase());
  const value = cookies[0]!.split(';')[0]!.slice('__Host-mailadmin='.length);
  assert.match(value, /^[A-Za-z0-9_-]{43}$/, '32 random bytes, base64url');
  assert.ok(parts.includes('secure'));
  assert.ok(parts.includes('httponly'));
  assert.ok(parts.includes('samesite=lax'));
  assert.ok(parts.includes('path=/'));
  assert.ok(!parts.some((p) => p.startsWith('domain=')));
});

test('the database holds the SHA-256 of the session id, never the id itself', async () => {
  const a = await app();
  const c = a.client();
  await c.csrf('/forgot');
  const id = c.cookies.get('__Host-mailadmin')!;
  const rows = a.deps.db.prepare('SELECT * FROM sessions').all() as Array<Record<string, unknown>>;
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes(id));
  assert.equal(rows[0]!.id_hash, createHash('sha256').update(id).digest('hex'));
});

test('the session id before and after sign-in differs, and the old one is gone', async () => {
  const a = await app();
  await a.signinReady();
  const c = a.client();
  await c.csrf('/forgot');
  const before = c.cookies.get('__Host-mailadmin');
  const start = await c.get('/admin/login');
  const { code, state } = a.stack.authorize(start.headers.get('location')!, { email: 'root@ops.test' });
  const back = await c.get(`/admin/callback?code=${code}&state=${state}`);
  assert.equal(back.status, 303);
  const after = c.cookies.get('__Host-mailadmin');
  assert.ok(before && after && before !== after);
  const old = a.deps.db.prepare('SELECT count(*) AS n FROM sessions WHERE id_hash = ?').get(createHash('sha256').update(before).digest('hex')) as { n: number };
  assert.equal(old.n, 0);
  const admin = await c.get('/admin');
  assert.equal(admin.status, 200);
});

test('an admin session untouched for 1801 s is gone', async () => {
  const a = await app();
  const c = await a.signIn('root@ops.test');
  assert.equal((await c.get('/admin')).status, 200);
  a.clock.advance(1801);
  const res = await c.get('/admin');
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location') ?? '', /^\/admin\/login/);
});

test('an admin session touched every 10 minutes ends after 8 hours', async () => {
  const a = await app();
  const c = await a.signIn('root@ops.test');
  for (let elapsed = 600; elapsed < 28800; elapsed += 600) {
    a.clock.advance(600);
    const res = await c.get('/admin');
    assert.equal(res.status, 200, `at ${elapsed} s`);
    await res.text();
  }
  a.clock.advance(600); // 28800 s since sign-in
  const res = await c.get('/admin');
  assert.equal(res.status, 303);
});

test('logout ends the portal session and sends the browser to the stack logout', async () => {
  const a = await app();
  const c = await a.signIn('root@ops.test');
  const token = await c.csrf('/admin');
  const res = await c.post('/admin/logout', { _csrf: token });
  assert.equal(res.status, 303);
  const location = new URL(res.headers.get('location') ?? '');
  assert.equal(location.origin + location.pathname, `${a.config.oidcIssuer}/protocol/openid-connect/logout`);
  assert.equal(location.searchParams.get('client_id'), 'mailadmin-app');
  assert.equal(location.searchParams.get('post_logout_redirect_uri'), 'https://mailadmin.test/');
  assert.equal((await c.get('/admin')).status, 303, 'signed out');
  assert.equal((a.deps.db.prepare("SELECT count(*) AS n FROM sessions WHERE kind = 'admin'").get() as { n: number }).n, 0);
});
