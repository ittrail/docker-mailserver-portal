/**
 * `ADMIN_SIGNIN=oidc`, against the stand-in's fixed client
 * (portal-oidc, portal-oidc-ignore) and against Dex (portal-dex). Profile v03; needs the
 * 0.3.0 portal image.
 *
 * What each test pins:
 * - no registration: mode oidc never calls the stack's app API.
 *   portal-oidc carries a WORKING bait APP_KEY for app `mailadmin-oidc`, so a
 *   registration would succeed and be counted by the stand-in (per caller IP and per app);
 * - the token checks stay those of mode stack: an unconfirmed address is refused
 *   (OIDC_EMAIL_VERIFIED=required), and `ignore` lets in an address without the claim only on
 *   the portal set so; `email_verified: false` stays refused there too. Each
 *   address has a server-admin role first, so only that rule can keep it out;
 * - not here: an OIDC_ISSUER ending in `/`. It needs one more portal
 *   with its own issuer and a stand-in realm whose issuer ends in `/`; the portal's own tests
 *   cover it against their stub;
 * - sign-out goes to the provider only when discovery names an end-session endpoint (the
 *   stand-in does, Dex does not); otherwise to `/`, never to the vendored client's
 *   Keycloak guess;
 * - the client secret appears on no page.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../lib/env.js';
import { attemptSignIn, newSession, signInAs, signinControl, type Session } from '../lib/signin.js';
import { has } from '../lib/portal.js';
import { DEX_USERS, dexSignIn } from '../lib/dex.js';
import { isAdmin } from '../lib/v03.js';

const NOCLAIM = 'noclaim-v03@ext.test';
/** The stand-in sends `email_verified: false` for this one (an explicit claim, not a missing one). */
const UNVERIFIED = 'unverified-v03@ext.test';

function noRegistration(c: { byIp: Record<string, number>; byApp: Record<string, number> }, label: string): void {
  for (const ip of [ENV.portalOidcIp, ENV.portalOidcIgnoreIp, ENV.portalDexIp]) assert.equal(c.byIp[ip] ?? 0, 0, `${label}: a registration call from ${ip}`);
  assert.equal(c.byApp[ENV.oidcBaitAppId] ?? 0, 0, `${label}: a registration of the bait app ${ENV.oidcBaitAppId}`);
}

before(async () => {
  // the stand-in's record is cumulative since it started, so this covers every start of these
  // portals. No test registers the bait app (contract/02-mocks probes the counter with an app id
  // of its own), so any count for it is somebody else's call.
  noRegistration(await signinControl.registrationCount(), 'before the tests');
  await signinControl.addPerson({ email: NOCLAIM, emailVerified: null });
  await signinControl.addPerson({ email: UNVERIFIED, emailVerified: false });
});

after(async () => {
  noRegistration(await signinControl.registrationCount(), 'after the tests');
});

async function lastCode(): Promise<{ clientId?: string; scope?: string; email?: string } | undefined> {
  const st = await signinControl.state();
  const ev = ((st.events ?? []) as Array<{ kind: string; detail: Record<string, unknown> }>).filter((e) => e.kind === 'code_issued');
  return ev.at(-1)?.detail as { clientId?: string; scope?: string; email?: string } | undefined;
}

test('portal-oidc: the stand-in\'s fixed client signs root in (code issued to that client, scope openid email profile); no registration', async () => {
  const s = await signInAs('root@ops.test', newSession(ENV.portalOidcUrl));
  assert.ok(await isAdmin(s));
  assert.ok(has((await s.get('/admin')).body, 'signed-in-as'));
  const code = await lastCode();
  assert.equal(code?.clientId, ENV.oidcFixedClientId, 'the code went to another client');
  assert.equal(code?.scope, 'openid email profile');
  const st = await signinControl.state();
  const registered = ((st.registrations ?? []) as Array<{ appId?: string; ip?: string }>).filter((r) => r.appId === ENV.oidcBaitAppId || r.ip === ENV.portalOidcIp);
  assert.deepEqual(registered, [], 'portal-oidc called the app API');
});

/** A server admin on `base`, so that only the email_verified rule can keep the address out. */
async function giveRole(base: string, email: string): Promise<void> {
  const root = await signInAs('root@ops.test', newSession(base));
  const r = await root.post('/admin/admins/server', { email }, { csrfPage: '/admin/admins' });
  assert.ok(has(r.body, `server-admin-row-${email}`), `adding ${email} on ${base}: ${r.status}`);
}

/** The sign-in of `email` ends on the no-access page, with no admin session. */
async function refused(base: string, email: string, why: string): Promise<void> {
  const a = await attemptSignIn(email, newSession(base));
  assert.equal(await isAdmin(a.session), false, `${base}: ${why} was accepted`);
  assert.ok(has(a.end.body, 'no-access'), `${base}: ${why}: no no-access page (status ${a.end.status})`);
}

test('portal-oidc (OIDC_EMAIL_VERIFIED=required): with a role each, an address with email_verified false and one without the claim are refused', async () => {
  for (const email of [UNVERIFIED, NOCLAIM]) await giveRole(ENV.portalOidcUrl, email);
  await refused(ENV.portalOidcUrl, UNVERIFIED, 'an ID token with email_verified false');
  await refused(ENV.portalOidcUrl, NOCLAIM, 'an ID token without email_verified');
});

test('portal-oidc-ignore (OIDC_EMAIL_VERIFIED=ignore): with a role each, the address without the claim gets in; email_verified false is still refused (ignore tolerates a missing claim only)', async () => {
  for (const email of [UNVERIFIED, NOCLAIM]) await giveRole(ENV.portalOidcIgnoreUrl, email);
  await refused(ENV.portalOidcIgnoreUrl, UNVERIFIED, 'an ID token with email_verified false');
  const s = await signInAs(NOCLAIM, newSession(ENV.portalOidcIgnoreUrl));
  assert.ok(await isAdmin(s), 'ignore did not accept the address without email_verified');
  assert.equal((await lastCode())?.clientId, ENV.oidcFixedIgnoreClientId);
});

test('portal-oidc: sign-out goes to the stand-in\'s end-session endpoint with the post-logout address, and back to /; the session is gone', async () => {
  const s = await signInAs('root@ops.test', newSession(ENV.portalOidcUrl));
  const token = await s.csrf('/admin');
  const out = await s.client.postForm('/admin/logout', { _csrf: token }, { follow: false });
  assert.equal(out.status, 303);
  const location = new URL(out.headers.get('location') ?? '', ENV.portalOidcUrl);
  assert.equal(`${location.origin}${location.pathname}`, `${ENV.signinPublicUrl}/realms/saas-stack/protocol/openid-connect/logout`, 'not the end-session endpoint of discovery');
  assert.equal(location.searchParams.get('post_logout_redirect_uri'), `${ENV.portalOidcUrl}/`);
  const end = await s.client.get(location.toString());
  assert.equal(end.url, `${ENV.portalOidcUrl}/`, `sign-out ended at ${end.url}`);
  assert.equal(await isAdmin(s), false);
  const ev = ((await signinControl.state()).events as Array<{ kind: string; detail: Record<string, unknown> }>).filter((e) => e.kind === 'logout_refused');
  assert.deepEqual(ev.filter((e) => String(e.detail.target ?? '').startsWith(ENV.portalOidcUrl)), [], 'the stand-in refused the post-logout address');
});

test('portal-dex: root signs in through Dex (a real provider), anna without a role gets no access', async () => {
  const root = newSession(ENV.portalDexUrl);
  const end = await dexSignIn('root@ops.test', root);
  assert.ok(end.url.startsWith(ENV.portalDexUrl), `ended at ${end.url}`);
  assert.ok(await isAdmin(root), 'no admin session after Dex');
  const anna = newSession(ENV.portalDexUrl);
  const annaEnd = await dexSignIn(DEX_USERS.find((u) => u.email === 'anna@alpha.test')!.email, anna);
  assert.ok(has(annaEnd.body, 'no-access'), `anna: status ${annaEnd.status}`);
  assert.equal(await isAdmin(anna), false);
});

test('portal-dex: without an end-session endpoint, sign-out ends only the portal session and goes to / (no Keycloak guess)', async () => {
  const s = newSession(ENV.portalDexUrl);
  await dexSignIn('root@ops.test', s);
  const token = await s.csrf('/admin');
  const out = await s.client.postForm('/admin/logout', { _csrf: token }, { follow: false });
  assert.equal(out.status, 303);
  const location = out.headers.get('location') ?? '';
  assert.ok(location === '/' || location === `${ENV.portalDexUrl}/`, `sign-out went to ${location}`);
  assert.equal(location.includes('protocol/openid-connect'), false);
  assert.equal(await isAdmin(s), false);
});

test('the client secrets appear on no page of the oidc portals (overview, admins, audit) and the bait key is not used', async () => {
  const pages = ['/admin', '/admin/admins', '/admin/audit'];
  const found: string[] = [];
  const sessions: Array<[string, Session]> = [
    [ENV.portalOidcUrl, await signInAs('root@ops.test', newSession(ENV.portalOidcUrl))],
    [ENV.portalDexUrl, await (async () => { const s = newSession(ENV.portalDexUrl); await dexSignIn('root@ops.test', s); return s; })()],
  ];
  for (const [base, s] of sessions) {
    for (const p of pages) {
      const body = (await s.get(p)).body;
      for (const [secret, what] of [[ENV.oidcFixedClientSecret, 'the fixed client secret'], [ENV.dexClientSecret, 'the Dex client secret'], ['ssk_test_mailadmin_oidc_bait_app_key_00000', 'the bait app key']] as const) {
        if (secret.length >= 8 && body.includes(secret)) found.push(`${base}${p}: ${what}`);
      }
    }
  }
  assert.deepEqual(found, []);
});
