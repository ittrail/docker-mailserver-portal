/**
 * The three modes of ADMIN_SIGNIN (stack, oidc, off) and what /admin/login shows
 * with ADMIN_MAILBOX_SIGNIN.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, testidsOf, TEST_ENV, type StartOptions, type TestApp } from '../helpers.js';
import { CLIENT_SECRET } from '../fake-signin.js';
import * as admins from '../../src/db/admins.js';
import { SessionStore, SESSION_COOKIE } from '../../src/http/session.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(opts: StartOptions = {}): Promise<TestApp> {
  const a = await startApp(opts);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', new Date());
  apps.push(a);
  return a;
}

const OIDC_SECRET = 'dummy-provider-secret-5b0c2e17d9';
const OIDC_ENV: Record<string, string> = {
  ADMIN_SIGNIN: 'oidc',
  OIDC_ISSUER: 'https://idp.signin.test/realms/acme',
  OIDC_CLIENT_ID: 'mailadmin-portal',
  OIDC_CLIENT_SECRET: OIDC_SECRET,
  OIDC_SCOPES: 'openid email profile groups',
};
const OFF: Record<string, string> = { ADMIN_SIGNIN: 'off' };
const MAILBOX_ONLY: Record<string, string> = { ADMIN_SIGNIN: 'off', ADMIN_MAILBOX_SIGNIN: 'on', BOOTSTRAP_SERVER_ADMINS: 'root@ops.test' };

function adminSessions(a: TestApp): Array<{ admin_email: string; data: string }> {
  return a.deps.db.prepare("SELECT admin_email, data FROM sessions WHERE kind = 'admin'").all() as Array<{ admin_email: string; data: string }>;
}

/* ------------------------------------------------------------------ stack */

test('v0.3 stack: GET /admin/login redirects exactly as 0.2.0 did: the stack\'s authorization endpoint with the same parameters and scope', async () => {
  const a = await app();
  await a.signinReady();
  assert.equal(a.stack.registrationCalls, 1, 'the registration runs as before');
  const res = await a.client().get('/admin/login');
  assert.equal(res.status, 303);
  const url = new URL(res.headers.get('location')!);
  assert.equal(url.origin + url.pathname, `${TEST_ENV.OIDC_ISSUER}/protocol/openid-connect/auth`);
  assert.deepEqual([...url.searchParams.keys()].sort(), ['client_id', 'code_challenge', 'code_challenge_method', 'nonce', 'redirect_uri', 'response_type', 'scope', 'state']);
  assert.equal(url.searchParams.get('client_id'), 'mailadmin-app');
  assert.equal(url.searchParams.get('scope'), 'openid profile email', 'the client\'s own scopes, not OIDC_SCOPES');
  assert.equal(url.searchParams.get('response_type'), 'code');
});

test('v0.3 stack and nothing else: the start page and its admin way read as in 0.2.0, no form on /admin/login', async () => {
  const a = await app();
  const start = await (await a.client().get('/')).text();
  assert.ok(testidsOf(start).includes('start-admin-login'));
  assert.match(start, /Für Domain- und Server-Admins, mit Anmeldung beim Anmeldedienst\./);
  await a.signinReady();
  const login = await a.client().get('/admin/login');
  assert.equal(login.status, 303);
  assert.ok(!testidsOf(await login.text()).includes('admin-login-form'), 'a redirect, no form');
});

test('v0.3 a session written by 0.2.0 (no way in its data) counts as begun by the service: sign-out goes to the stack', async () => {
  const a = await app();
  await a.signinReady();
  const store = new SessionStore(a.deps.db, a.config);
  const { id } = store.create('admin', a.clock.now(), { adminEmail: 'root@ops.test', adminSub: 'sub-root' });
  const c = a.client();
  c.cookies.set(SESSION_COOKIE, id);
  assert.equal((await c.get('/admin')).status, 200);
  const token = await c.csrf('/admin');
  const out = await c.post('/admin/logout', { _csrf: token });
  assert.equal(out.status, 303);
  assert.match(out.headers.get('location')!, /^https:\/\/signin\.test\/realms\/saas-stack\/protocol\/openid-connect\/logout\?/);
});

test('v0.3 a sign-in through the service records the way in its session and in the audit entry', async () => {
  const a = await app();
  await a.signIn('root@ops.test');
  const rows = adminSessions(a);
  assert.equal(rows.length, 1);
  assert.equal((JSON.parse(rows[0]!.data) as { via?: string }).via, 'service');
  const entry = a.deps.db.prepare("SELECT outcome, detail FROM audit WHERE action = 'admin.signin'").get() as { outcome: string; detail: string };
  assert.deepEqual({ ...entry }, { outcome: 'ok', detail: 'service' });
});

/* ------------------------------------------------------------------ oidc */

test('v0.3 oidc: no request to a platform URL, sign-in offered at once; the authorization carries OIDC_CLIENT_ID and OIDC_SCOPES', async () => {
  const a = await app({ env: OIDC_ENV });
  assert.equal(a.deps.signin.available(), true, 'no registration to wait for');
  const res = await a.client().get('/admin/login');
  assert.equal(res.status, 303);
  const url = new URL(res.headers.get('location')!);
  assert.equal(url.origin + url.pathname, 'https://idp.signin.test/realms/acme/protocol/openid-connect/auth');
  assert.equal(url.searchParams.get('client_id'), 'mailadmin-portal');
  assert.equal(url.searchParams.get('scope'), 'openid email profile groups');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://mailadmin.test/admin/callback');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  // and through a whole sign-in
  const c = await a.signIn('root@ops.test');
  assert.equal((await c.get('/admin')).status, 200);
  assert.equal(a.stack.registrationCalls, 0);
  assert.deepEqual(a.stack.requests.filter((u) => u.startsWith(TEST_ENV.PLATFORM_URL!)), [], 'nothing went to a platform');
});

test('v0.3 oidc: the code exchange sends OIDC_CLIENT_SECRET, which reaches no log line, page or session row', async () => {
  const a = await app({ env: OIDC_ENV });
  const c = a.client();
  const texts: string[] = [];
  const start = await c.get('/admin/login');
  const { code, state } = a.stack.authorize(start.headers.get('location')!, { email: 'root@ops.test' });
  const back = await c.get(`/admin/callback?code=${code}&state=${state}`);
  texts.push(JSON.stringify([...back.headers]), await back.text());
  assert.equal(back.status, 303);
  assert.equal(a.stack.tokenRequests.length, 1);
  assert.equal(a.stack.tokenRequests[0]!.get('client_secret'), OIDC_SECRET);
  assert.equal(a.stack.tokenRequests[0]!.get('client_id'), 'mailadmin-portal');
  const home = await c.get('/admin');
  texts.push(await home.text());
  const haystack = texts.join('\n') + a.rawLogs.join('\n') + JSON.stringify(a.deps.db.prepare('SELECT * FROM sessions').all()) + JSON.stringify(a.deps.db.prepare('SELECT * FROM audit').all());
  assert.ok(!haystack.includes(OIDC_SECRET));
  assert.ok(!haystack.includes(CLIENT_SECRET));
});

test('v0.3 oidc with OIDC_EMAIL_VERIFIED=required (default): a token without email_verified gets the no-access page and no session', async () => {
  const a = await app({ env: OIDC_ENV });
  const c = a.client();
  const start = await c.get('/admin/login');
  const { code, state } = a.stack.authorize(start.headers.get('location')!, { email: 'root@ops.test', email_verified: null });
  const res = await c.get(`/admin/callback?code=${code}&state=${state}`);
  assert.equal(res.status, 403);
  assert.ok(testidsOf(await res.text()).includes('no-access'));
  assert.equal(adminSessions(a).length, 0);
});

test('v0.3 oidc with OIDC_EMAIL_VERIFIED=ignore: a token without email_verified signs in with its email claim', async () => {
  const a = await app({ env: { ...OIDC_ENV, OIDC_EMAIL_VERIFIED: 'ignore' } });
  const c = a.client();
  const start = await c.get('/admin/login');
  const { code, state } = a.stack.authorize(start.headers.get('location')!, { email: 'Root@Ops.Test', email_verified: null });
  const res = await c.get(`/admin/callback?code=${code}&state=${state}`);
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/admin');
  assert.equal((await c.get('/admin')).status, 200);
  assert.deepEqual(adminSessions(a).map((r) => r.admin_email), ['root@ops.test']);
});

test('v0.3 oidc sign-out: to the provider\'s end_session_endpoint when its discovery names one', async () => {
  const a = await app({ env: OIDC_ENV });
  const c = await a.signIn('root@ops.test');
  const out = await c.post('/admin/logout', { _csrf: await c.csrf('/admin') });
  assert.equal(out.status, 303);
  const url = new URL(out.headers.get('location')!);
  assert.equal(url.origin + url.pathname, 'https://idp.signin.test/realms/acme/protocol/openid-connect/logout');
  assert.equal(url.searchParams.get('post_logout_redirect_uri'), 'https://mailadmin.test/');
  assert.equal(url.searchParams.get('client_id'), 'mailadmin-portal');
  assert.equal(adminSessions(a).length, 0);
});

test('v0.3 oidc sign-out without an end_session_endpoint: the portal session ends and the browser goes to /, no guessed provider path', async () => {
  const a = await app({ env: OIDC_ENV, endSession: false });
  const c = await a.signIn('root@ops.test');
  const out = await c.post('/admin/logout', { _csrf: await c.csrf('/admin') });
  assert.equal(out.status, 303);
  assert.equal(out.headers.get('location'), '/');
  assert.equal(adminSessions(a).length, 0);
  assert.equal((await c.get('/admin')).status, 303, 'signed out');
});

test('v0.3 oidc: the CSP lets the sign-out form end at the provider', async () => {
  const a = await app({ env: OIDC_ENV });
  const res = await a.client().get('/');
  assert.match(res.headers.get('content-security-policy')!, /form-action 'self' https:\/\/idp\.signin\.test(;|$)/);
});

/* ------------------------------------------------------------------ off */

test('v0.3 off and mailbox sign-in off: no admin link on the start page; /admin and /admin/login answer 404 "not set up here"', async () => {
  const a = await app({ env: OFF });
  const start = await (await a.client().get('/')).text();
  assert.ok(!testidsOf(start).includes('start-admin-login'));
  assert.doesNotMatch(start, /href="\/admin/);
  for (const path of ['/admin', '/admin/login', '/admin/login/service', '/admin/domains', '/admin/callback?code=x&state=y']) {
    const res = await a.client().get(path);
    assert.equal(res.status, 404, path);
    const body = await res.text();
    assert.ok(testidsOf(body).includes('admin-not-set-up'), path);
    assert.match(body, /Die Verwaltung ist hier nicht eingerichtet/);
  }
  assert.equal(a.stack.requests.length, 0, 'no sign-in service is contacted');
  const res = await a.client().get('/');
  assert.match(res.headers.get('content-security-policy')!, /form-action 'self'(;|$)/);
});

/* ------------------------------------------------------------------ /admin/login with the mailbox switch */

test('v0.3 mailbox password only: /admin/login is the form, without a service button', async () => {
  const a = await app({ env: MAILBOX_ONLY });
  const res = await a.client().get('/admin/login');
  assert.equal(res.status, 200);
  const ids = testidsOf(await res.text());
  for (const id of ['admin-login-form', 'admin-login-address', 'admin-login-password', 'admin-login-submit']) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes('admin-login-service'));
  assert.equal((await a.client().get('/admin/login/service')).status, 404);
  const start = await (await a.client().get('/')).text();
  assert.ok(testidsOf(start).includes('start-admin-login'));
  assert.match(start, /mit dem Postfach-Passwort/);
});

test('v0.3 both ways: one page with the service\'s button named by SIGNIN_NAME, then "oder mit dem Postfach-Passwort" and the form', async () => {
  const a = await app({ env: { ADMIN_MAILBOX_SIGNIN: 'on', SIGNIN_NAME: 'Example Login' } });
  await a.signinReady();
  const res = await a.client().get('/admin/login?next=%2Fadmin%2Fdomains');
  assert.equal(res.status, 200);
  const body = await res.text();
  const ids = testidsOf(body);
  assert.ok(ids.includes('admin-login-service') && ids.includes('admin-login-form'));
  assert.ok(ids.indexOf('admin-login-service') < ids.indexOf('admin-login-form'), 'the button first');
  assert.match(body, /Mit Example Login anmelden/);
  assert.match(body, /oder mit dem Postfach-Passwort/);
  assert.match(body, /href="\/admin\/login\/service\?next=%2Fadmin%2Fdomains"/);
  // the button starts the service's sign-in, with the place to go after it
  const go = await a.client().get('/admin/login/service?next=%2Fadmin%2Fdomains');
  assert.equal(go.status, 303);
  assert.match(go.headers.get('location')!, /^https:\/\/signin\.test\/realms\/saas-stack\/protocol\/openid-connect\/auth\?/);
  const en = await (await a.client({ cookie: 'lang=en' }).get('/admin/login')).text();
  assert.match(en, /Sign in with Example Login/);
  assert.match(en, /or with the mailbox password/);
});

test('v0.3 both ways, service not reachable yet: the page still offers the form and says the service is not available', async () => {
  const a = await app({ env: { ADMIN_MAILBOX_SIGNIN: 'on' }, registrationFails: true, retryDelaysMs: [60_000] });
  const res = await a.client().get('/admin/login');
  assert.equal(res.status, 200);
  const ids = testidsOf(await res.text());
  assert.ok(ids.includes('admin-login-form'));
  assert.ok(ids.includes('admin-login-service-unavailable'));
  assert.ok(!ids.includes('admin-login-service'));
});

/* ------------------------------------------------------------------ status panel */

test('v0.3 the status panel names the admin sign-in ways that are switched on', async () => {
  const both = await app({ env: { ADMIN_MAILBOX_SIGNIN: 'on', SIGNIN_NAME: 'Example Login' } });
  const c = await both.signIn('root@ops.test');
  const body = await (await c.get('/admin')).text();
  const ids = testidsOf(body);
  assert.ok(ids.includes('status-signin-ways'));
  assert.ok(ids.includes('status-way-service') && ids.includes('status-way-mailbox'));
  assert.match(body, /Example Login/);
  const only = await app();
  const c2 = await only.signIn('root@ops.test');
  const ids2 = testidsOf(await (await c2.get('/admin')).text());
  assert.ok(ids2.includes('status-way-service') && !ids2.includes('status-way-mailbox'));
});

/* ------------------------------------------------------------------ the issuer as written, email_verified, the issuer of a session */

const SLASH_ISSUER = 'https://idp.signin.test/application/o/mailadmin/';

test('mode oidc with an issuer that ends in "/" (Authentik, Auth0) signs in; discovery at <issuer>.well-known/openid-configuration; an iss without the slash is refused', async () => {
  const a = await app({ env: { ...OIDC_ENV, OIDC_ISSUER: `  ${SLASH_ISSUER} ` } });
  assert.equal(a.config.oidcIssuer, SLASH_ISSUER, 'kept as written, only trimmed');
  const c = await a.signIn('root@ops.test');
  assert.equal((await c.get('/admin')).status, 200);
  assert.ok(a.stack.requests.includes(`${SLASH_ISSUER}.well-known/openid-configuration`), a.stack.requests.join(' '));
  // a token whose iss lacks the slash is not this provider's
  a.stack.issOverride = SLASH_ISSUER.replace(/\/$/, '');
  const other = a.client();
  const start = await other.get('/admin/login');
  const { code, state } = a.stack.authorize(start.headers.get('location')!, { email: 'root@ops.test' });
  const res = await other.get(`/admin/callback?code=${code}&state=${state}`);
  assert.equal(res.status, 400);
  assert.ok(testidsOf(await res.text()).includes('signin-failed'));
  assert.equal(adminSessions(a).length, 1, 'only the first sign-in');
});

test('mode stack with a trailing slash in OIDC_ISSUER behaves as in 0.2.0 (one slash cut off)', async () => {
  const a = await app({ env: { OIDC_ISSUER: `${TEST_ENV.OIDC_ISSUER}/` } });
  assert.equal(a.config.oidcIssuer, TEST_ENV.OIDC_ISSUER);
  await a.signinReady();
  const res = await a.client().get('/admin/login');
  const url = new URL(res.headers.get('location')!);
  assert.equal(url.origin + url.pathname, `${TEST_ENV.OIDC_ISSUER}/protocol/openid-connect/auth`);
  const c = await a.signIn('root@ops.test');
  assert.equal((await c.get('/admin')).status, 200);
});

for (const setting of ['required', 'ignore']) {
  test(`OIDC_EMAIL_VERIFIED=${setting}: a present email_verified that is not true is refused`, async () => {
    const a = await app({ env: { ...OIDC_ENV, OIDC_EMAIL_VERIFIED: setting } });
    const c = a.client();
    const start = await c.get('/admin/login');
    const { code, state } = a.stack.authorize(start.headers.get('location')!, { email: 'root@ops.test', email_verified: false });
    const res = await c.get(`/admin/callback?code=${code}&state=${state}`);
    assert.equal(res.status, 403);
    assert.ok(testidsOf(await res.text()).includes('no-access'));
    assert.equal(adminSessions(a).length, 0);
    const entry = a.deps.db.prepare("SELECT outcome, detail FROM audit WHERE action = 'admin.signin'").get() as { outcome: string; detail: string };
    assert.deepEqual({ ...entry }, { outcome: 'refused', detail: 'email_not_verified' });
  });
}

/** A session begun through a sign-in service, as the callback writes it (for a restart with other settings). */
function plantedServiceSession(a: TestApp, data: Record<string, unknown>): ReturnType<TestApp['client']> {
  const store = new SessionStore(a.deps.db, a.config);
  const { id } = store.create('admin', a.clock.now(), { adminEmail: 'root@ops.test', adminSub: 'sub-root', data });
  const c = a.client();
  c.cookies.set(SESSION_COOKIE, id);
  return c;
}

test('a sign-in through the service records the issuer in its session', async () => {
  const a = await app({ env: OIDC_ENV });
  await a.signIn('root@ops.test');
  const data = JSON.parse(adminSessions(a)[0]!.data) as { via?: string; issuer?: string };
  assert.deepEqual(data, { via: 'service', issuer: 'https://idp.signin.test/realms/acme' });
});

test('a session begun through the service ends when ADMIN_SIGNIN is off', async () => {
  const a = await app({ env: MAILBOX_ONLY });
  const c = plantedServiceSession(a, { via: 'service', issuer: TEST_ENV.OIDC_ISSUER });
  const res = await c.get('/admin');
  assert.notEqual(res.status, 200);
  assert.equal(adminSessions(a).length, 0);
  assert.ok(a.logs.some((l) => l.msg === 'admin session begun through the sign-in service ended: that service is no longer the one switched on'));
});

test('a session whose recorded issuer is not the configured one ends; the same issuer, or none (0.2.0), stays', async () => {
  const a = await app({ env: OIDC_ENV });
  const stale = plantedServiceSession(a, { via: 'service', issuer: TEST_ENV.OIDC_ISSUER });
  assert.notEqual((await stale.get('/admin')).status, 200, 'the stack\'s issuer, now mode oidc at another');
  const same = plantedServiceSession(a, { via: 'service', issuer: 'https://idp.signin.test/realms/acme' });
  assert.equal((await same.get('/admin')).status, 200);
  const old = plantedServiceSession(a, {});
  assert.equal((await old.get('/admin')).status, 200, 'written by 0.2.0: counts as the current issuer');
  assert.equal(adminSessions(a).length, 2);
});

test('the update to 0.3.0 with stack signs nobody out: a 0.2.0 session without way and issuer stays', async () => {
  const a = await app();
  const c = plantedServiceSession(a, {});
  assert.equal((await c.get('/admin')).status, 200);
  assert.equal((await c.get('/admin/domains')).status, 200);
  assert.equal(adminSessions(a).length, 1);
});

test('oidc sign-out when the end_session_endpoint is on another origin than the issuer: the portal session ends, the browser goes to /, one info line', async () => {
  const a = await app({ env: OIDC_ENV, endSessionEndpoint: 'https://logout.elsewhere.test/oidc/end' });
  const c = await a.signIn('root@ops.test');
  const out = await c.post('/admin/logout', { _csrf: await c.csrf('/admin') });
  assert.equal(out.status, 303);
  assert.equal(out.headers.get('location'), '/');
  assert.equal(adminSessions(a).length, 0);
  assert.equal(a.logs.filter((l) => l.msg === 'sign-out: the provider\'s end_session_endpoint is on another origin than the issuer; signed out of the portal only').length, 1);
  assert.equal(a.logs.filter((l) => l.msg.startsWith('sign-out:') && l.level === 'info').length, 1);
});
