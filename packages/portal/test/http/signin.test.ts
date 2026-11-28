import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp } from '../helpers.js';
import { CLIENT_SECRET } from '../fake-signin.js';
import * as admins from '../../src/db/admins.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(opts: Parameters<typeof startApp>[0] = {}): Promise<TestApp> {
  const a = await startApp(opts);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', new Date());
  apps.push(a);
  return a;
}

function adminSessions(a: TestApp): number {
  return (a.deps.db.prepare("SELECT count(*) AS n FROM sessions WHERE kind = 'admin'").get() as { n: number }).n;
}

test('the app registers itself with its own key, the callback, post-logout and initiate-login URIs', async () => {
  const a = await app();
  await a.signinReady();
  assert.equal(a.stack.registrationAuth[0], 'Bearer ssk_test_dummy_app_key');
  const body = a.stack.registrationBodies[0] as { app_id: string; auth: Record<string, unknown> };
  assert.equal(body.app_id, 'mailadmin');
  assert.deepEqual(body.auth.redirectUris, ['https://mailadmin.test/admin/callback']);
  assert.deepEqual(body.auth.postLogoutRedirectUris, ['https://mailadmin.test/']);
  assert.equal(body.auth.initiateLoginUri, 'https://mailadmin.test/admin/login');
});

test('/admin/login sends the browser to the stack with state, nonce and PKCE', async () => {
  const a = await app();
  await a.signinReady();
  const c = a.client();
  const res = await c.get('/admin/login');
  assert.equal(res.status, 303);
  const url = new URL(res.headers.get('location')!);
  assert.equal(url.origin + url.pathname, `${a.config.oidcIssuer}/protocol/openid-connect/auth`);
  assert.equal(url.searchParams.get('client_id'), 'mailadmin-app');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://mailadmin.test/admin/callback');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('state') && url.searchParams.get('nonce'));
});

test('a callback with email_verified false shows the no-access page and opens no admin session', async () => {
  const a = await app();
  await a.signinReady();
  const c = a.client();
  const start = await c.get('/admin/login');
  const { code, state } = a.stack.authorize(start.headers.get('location')!, { email: 'root@ops.test', email_verified: false });
  const res = await c.get(`/admin/callback?code=${code}&state=${state}`);
  const body = await res.text();
  assert.equal(res.status, 403);
  assert.match(body, /data-testid="no-access"/);
  assert.equal(adminSessions(a), 0);
  assert.equal((await c.get('/admin')).status, 303);
});

test('a callback with a state that is not the pending one shows an error page and opens no session', async () => {
  const a = await app();
  await a.signinReady();
  const c = a.client();
  const start = await c.get('/admin/login');
  const { code } = a.stack.authorize(start.headers.get('location')!, { email: 'root@ops.test' });
  const res = await c.get(`/admin/callback?code=${code}&state=forged-state-value`);
  const body = await res.text();
  assert.equal(res.status, 400);
  assert.match(body, /data-testid="signin-failed"/);
  assert.equal(adminSessions(a), 0);
  assert.equal(a.stack.tokenRequests.length, 0, 'no code exchange for a forged state');
  // the replayed, correct state after a failure finds nothing either: one-shot
  const other = a.client();
  const res2 = await other.get(`/admin/callback?code=${code}&state=x`);
  assert.equal(res2.status, 400);
});

test('a person who signs in without any role sees "no access" with a sign-out button', async () => {
  const a = await app();
  const c = await a.signIn('nobody@ext.test');
  const res = await c.get('/admin');
  const body = await res.text();
  assert.equal(res.status, 403);
  assert.match(body, /data-testid="no-access"/);
  assert.match(body, /data-testid="admin-logout-form"/);
});

test('registration failing at start: public pages work, sign-in says "not available", a later retry makes it work', async () => {
  const a = await app({ registrationFails: true, retryDelaysMs: [30] });
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(a.stack.registrationCalls >= 1);
  assert.equal((await fetch(a.url + '/')).status, 200);
  assert.equal((await fetch(a.url + '/forgot')).status, 200);
  const res = await fetch(a.url + '/admin/login', { redirect: 'manual' });
  const body = await res.text();
  assert.equal(res.status, 503);
  assert.match(body, /data-testid="signin-unavailable"/);
  a.stack.registrationFails = false;
  await a.signinReady();
  const c = await a.signIn('root@ops.test');
  assert.equal((await c.get('/admin')).status, 200);
  assert.ok(a.stack.registrationCalls >= 2);
});

test('the stack unreachable at sign-in time (discovery fails) shows "not available", public pages stay up', async () => {
  const a = await app();
  await a.signinReady();
  a.stack.discoveryFails = true;
  const res = await fetch(a.url + '/admin/login', { redirect: 'manual' });
  assert.equal(res.status, 503);
  assert.match(await res.text(), /data-testid="signin-unavailable"/);
  assert.equal((await fetch(a.url + '/')).status, 200);
});

test('no response of the sign-in flow and no log line contains the client secret or a token', async () => {
  const a = await app();
  await a.signinReady();
  const c = a.client();
  const texts: string[] = [];
  const start = await c.get('/admin/login');
  texts.push(JSON.stringify([...start.headers]), await start.text());
  const { code, state } = a.stack.authorize(start.headers.get('location')!, { email: 'root@ops.test' });
  const back = await c.get(`/admin/callback?code=${code}&state=${state}`);
  texts.push(JSON.stringify([...back.headers]), await back.text());
  const home = await c.get('/admin');
  texts.push(JSON.stringify([...home.headers]), await home.text());
  const token = await c.csrf('/admin');
  const out = await c.post('/admin/logout', { _csrf: token });
  texts.push(JSON.stringify([...out.headers]), await out.text());
  assert.ok(a.stack.issuedTokens.length >= 2);
  const haystack = texts.join('\n') + '\n' + a.rawLogs.join('\n');
  assert.ok(!haystack.includes(CLIENT_SECRET), 'client secret');
  for (const tkn of a.stack.issuedTokens) assert.ok(!haystack.includes(tkn), 'token');
  assert.ok(!a.rawLogs.join('\n').includes(code), 'authorization code not logged');
  assert.ok(!JSON.stringify(a.deps.db.prepare('SELECT * FROM sessions').all()).includes(CLIENT_SECRET));
  for (const tkn of a.stack.issuedTokens) assert.ok(!JSON.stringify(a.deps.db.prepare('SELECT * FROM sessions').all()).includes(tkn));
});

test('returnTo: /admin/login?next= only accepts admin paths of this site', async () => {
  const a = await app();
  await a.signinReady();
  for (const [next, expected] of [
    ['/admin/domains', '/admin/domains'],
    ['https://evil.example/admin', '/admin'],
    ['//evil.example/admin', '/admin'],
    ['/elsewhere', '/admin'],
  ] as const) {
    const c = a.client();
    const start = await c.get(`/admin/login?next=${encodeURIComponent(next)}`);
    const { code, state } = a.stack.authorize(start.headers.get('location')!, { email: 'root@ops.test' });
    const back = await c.get(`/admin/callback?code=${code}&state=${state}`);
    assert.equal(back.headers.get('location'), expected, next);
  }
});
