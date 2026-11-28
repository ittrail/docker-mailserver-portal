/**
 * The stand-ins behave like the real things the portal talks to:
 * the vendored OIDC client signs in against `signin`, `/api/v1/apps` checks the key and the
 * redirect URI, `dns` serves what tests set (multi-string TXT, NXDOMAIN, outage), the
 * mailserver resolves through it, and `edge` terminates TLS like Nginx Proxy Manager.
 */
import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import tls from 'node:tls';
import fs from 'node:fs';
import { MemoryTransactionStore, OidcClient, OidcError, Registrar } from '@saas-stack/oidc';
import { ENV } from '../lib/env.js';
import { HttpClient, unescapeHtml } from '../lib/http.js';
import { dnsDown, dnsQueries, healthyZone, deleteZone, setZone } from '../lib/dns.js';
import { signinControl } from '../lib/signin.js';
import { must } from '../lib/mailserver.js';

const ISSUER = `${ENV.signinPublicUrl}/realms/saas-stack`;
const DISCOVERY = `${ENV.signinControlUrl}/realms/saas-stack`;
const APP_KEY = process.env.SIGNIN_APP_KEY ?? 'ssk_test_mailadmin_dummy_app_key_0000000000';
const REDIRECT = `${ENV.portalUrl}/admin/callback`;

function resolver(timeoutMs = 2000): Resolver {
  const r = new Resolver({ timeout: timeoutMs, tries: 1 });
  r.setServers([ENV.dnsServer]);
  return r;
}

/** The client the stand-in has, registering one only if none exists (the portal may own it). */
async function ensureClient(): Promise<{ clientId: string; secret: string }> {
  const state = await signinControl.state();
  if (state.client) return { clientId: state.client.clientId, secret: state.client.secret };
  const reg = await new Registrar({ platformUrl: ENV.signinControlUrl, appKey: APP_KEY }).register({
    appId: 'mailadmin',
    displayName: 'Mail-Verwaltung (test)',
    auth: { redirectUris: [REDIRECT], postLogoutRedirectUris: [`${ENV.portalUrl}/`], webOrigins: [ENV.portalUrl] },
  });
  return { clientId: reg.clientId ?? '', secret: reg.clientSecret ?? '' };
}

describe('signin stand-in', () => {
  after(async () => {
    await signinControl.mode('up');
  });

  test('POST /api/v1/apps with the app key returns clientId and secret; the declared redirect URI is kept', async () => {
    const state = await signinControl.state();
    const declared = state.client
      ? { redirectUris: state.client.redirectUris, postLogoutRedirectUris: state.client.postLogoutRedirectUris, webOrigins: state.client.webOrigins }
      : { redirectUris: [REDIRECT], postLogoutRedirectUris: [`${ENV.portalUrl}/`], webOrigins: [ENV.portalUrl] };
    const reg = await new Registrar({ platformUrl: ENV.signinControlUrl, appKey: APP_KEY }).register({
      appId: 'mailadmin',
      displayName: 'Mail-Verwaltung (test)',
      auth: declared,
    });
    assert.equal(reg.clientId, 'mailadmin-app');
    assert.ok((reg.clientSecret ?? '').length >= 32);
    assert.ok(((await signinControl.state()).client.redirectUris as string[]).includes(REDIRECT));
  });

  test('a wrong app key is refused (401); a key of another app is refused (403 APP_KEY_MISMATCH)', async () => {
    const wrong = new Registrar({ platformUrl: ENV.signinControlUrl, appKey: 'ssk_test_wrong_key_000000000000000000000' });
    await assert.rejects(
      wrong.register({ appId: 'mailadmin', displayName: 'x', auth: { redirectUris: [REDIRECT] } }),
      (e: unknown) => e instanceof OidcError && e.code === 'registration_failed' && (e as OidcError & { status?: number }).status === 401,
    );
    const other = new Registrar({ platformUrl: ENV.signinControlUrl, appKey: APP_KEY });
    await assert.rejects(
      other.register({ appId: 'someother', displayName: 'x', auth: { redirectUris: ['https://other.test/cb'] } }),
      (e: unknown) => e instanceof OidcError && /403/.test(e.message),
    );
  });

  test('a registration without the expected redirect URI is refused (400)', async () => {
    const res = await fetch(`${ENV.signinControlUrl}/api/v1/apps`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${APP_KEY}` },
      body: JSON.stringify({ app_id: 'mailadmin', display_name: 'x', auth: { redirectUris: ['https://wrong.test/cb'] } }),
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /redirect URI https:\/\/mailadmin\.test\/admin\/callback is not declared/);
  });

  test('the vendored OidcClient completes a sign-in (PKCE, state, nonce, RS256) and returns the chosen e-mail', async () => {
    const { clientId, secret } = await ensureClient();
    const client = new OidcClient({ issuer: ISSUER, discoveryUrl: DISCOVERY, clientId, clientSecret: secret, redirectUri: REDIRECT });
    const store = new MemoryTransactionStore();
    const req = await client.createAuthorizationRequest(store);
    assert.ok(req.url.startsWith(`${ISSUER}/protocol/openid-connect/auth?`), req.url);
    const browser = new HttpClient(ENV.signinPublicUrl);
    const page = await browser.get(req.url);
    assert.equal(page.status, 200);
    const pick = /data-email="anna@alpha\.test"\s+href="([^"]+)"/.exec(page.body)?.[1];
    assert.ok(pick, 'anna not on the login page');
    const back = await browser.raw('GET', new URL(unescapeHtml(pick), page.url).toString());
    assert.equal(back.status, 302);
    const location = new URL(back.headers.get('location') ?? '');
    assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
    const result = await client.handleCallback(store, location.searchParams);
    assert.equal(result.claims.email, 'anna@alpha.test');
    assert.equal(result.claims.email_verified, true);
    assert.equal(result.claims.iss, ISSUER);
    // The same code cannot be redeemed twice.
    await assert.rejects(client.handleCallback(store, location.searchParams));
    // Logout URL carries id_token_hint, client_id, post_logout_redirect_uri; the stand-in honours a registered target.
    const target = ((await signinControl.state()).client.postLogoutRedirectUris as string[])[0] ?? REDIRECT;
    const out = await client.logoutUrl({ idTokenHint: result.tokens.id_token, postLogoutRedirectUri: target, state: 'st' });
    const lo = await browser.raw('GET', out);
    assert.equal(lo.status, 302);
    assert.equal(lo.headers.get('location'), `${target}${target.includes('?') ? '&' : '?'}state=st`);
  });

  test('an unverified e-mail arrives as email_verified=false', async () => {
    const { clientId, secret } = await ensureClient();
    const client = new OidcClient({ issuer: ISSUER, discoveryUrl: DISCOVERY, clientId, clientSecret: secret, redirectUri: REDIRECT });
    const store = new MemoryTransactionStore();
    const req = await client.createAuthorizationRequest(store, { prompt: 'login' });
    const browser = new HttpClient(ENV.signinPublicUrl);
    const page = await browser.get(req.url);
    const pick = /data-email="unverified@ext\.test"\s+href="([^"]+)"/.exec(page.body)?.[1];
    assert.ok(pick);
    const back = await browser.raw('GET', new URL(unescapeHtml(pick), page.url).toString());
    const result = await client.handleCallback(store, new URL(back.headers.get('location') ?? '').searchParams);
    assert.equal(result.claims.email_verified, false);
  });

  test('the control switch makes the stack unavailable: discovery fails, then recovers', async () => {
    const { clientId, secret } = await ensureClient();
    await signinControl.mode('down');
    const down = new OidcClient({ issuer: ISSUER, discoveryUrl: DISCOVERY, clientId, clientSecret: secret, redirectUri: REDIRECT, timeoutMs: 3000 });
    await assert.rejects(down.metadata(), (e: unknown) => e instanceof OidcError && e.code === 'discovery_failed');
    await signinControl.mode('error');
    await assert.rejects(down.metadata(), (e: unknown) => e instanceof OidcError && e.code === 'discovery_failed');
    await signinControl.mode('up');
    const meta = await new OidcClient({ issuer: ISSUER, discoveryUrl: DISCOVERY, clientId, redirectUri: REDIRECT }).metadata();
    assert.equal(meta.issuer, ISSUER);
    assert.ok(meta.token_endpoint.startsWith(ENV.signinControlUrl), 'back-channel URL not on the asked origin');
    assert.ok(meta.authorization_endpoint.startsWith(ENV.signinPublicUrl), 'front-channel URL not on the public origin');
  });

  /* What mode `oidc` (portal-oidc) needs of the stand-in. */

  test('v0.3: the second fixed client (portal-oidc-ignore) exists from the start with its own redirect, was never registered, and signs in', async () => {
    const state = await signinControl.state();
    const fixed = (state.clients as Array<{ clientId: string; secret: string; fixed?: boolean; redirectUris: string[]; postLogoutRedirectUris: string[] }>).find(
      (c) => c.clientId === ENV.oidcFixedIgnoreClientId,
    );
    assert.ok(fixed, `no fixed client ${ENV.oidcFixedIgnoreClientId} in the stand-in`);
    assert.equal(fixed.fixed, true);
    assert.equal(fixed.secret, ENV.oidcFixedClientSecret, 'compose gives both fixed clients the same test secret');
    assert.deepEqual(fixed.redirectUris, [`${ENV.portalOidcIgnoreUrl}/admin/callback`]);
    assert.deepEqual(fixed.postLogoutRedirectUris, [`${ENV.portalOidcIgnoreUrl}/`]);
    assert.ok(!(state.registrations as Array<{ appId: unknown }>).some((r) => r.appId === ENV.oidcFixedIgnoreClientId));

    const oidc = new OidcClient({ issuer: ISSUER, discoveryUrl: DISCOVERY, clientId: ENV.oidcFixedIgnoreClientId, clientSecret: ENV.oidcFixedClientSecret, redirectUri: `${ENV.portalOidcIgnoreUrl}/admin/callback` });
    const store = new MemoryTransactionStore();
    const req = await oidc.createAuthorizationRequest(store, { prompt: 'login' });
    const browser = new HttpClient(ENV.signinPublicUrl);
    const page = await browser.get(req.url);
    assert.equal(page.status, 200, 'the stand-in refused the second fixed client');
    const pick = /data-email="anna@alpha\.test"\s+href="([^"]+)"/.exec(page.body)?.[1];
    assert.ok(pick);
    const back = await browser.raw('GET', new URL(unescapeHtml(pick), page.url).toString());
    const result = await oidc.handleCallback(store, new URL(back.headers.get('location') ?? '').searchParams);
    assert.equal(result.claims.aud, ENV.oidcFixedIgnoreClientId);
  });

  test('v0.3: the fixed client exists from the start, was never registered, signs in, and survives a reset', async () => {
    const before = await signinControl.state();
    const fixed = (before.clients as Array<{ clientId: string; secret: string; fixed?: boolean; redirectUris: string[]; postLogoutRedirectUris: string[] }>).find(
      (c) => c.clientId === ENV.oidcFixedClientId,
    );
    assert.ok(fixed, `no fixed client ${ENV.oidcFixedClientId} in the stand-in`);
    assert.equal(fixed.fixed, true);
    assert.equal(fixed.secret, ENV.oidcFixedClientSecret, 'the runner and the stand-in disagree on the fixed secret');
    assert.deepEqual(fixed.redirectUris, [`${ENV.portalOidcUrl}/admin/callback`]);
    assert.deepEqual(fixed.postLogoutRedirectUris, [`${ENV.portalOidcUrl}/`]);
    assert.ok(
      !(before.registrations as Array<{ appId: unknown }>).some((r) => r.appId === ENV.oidcFixedClientId),
      'a registration names the fixed client',
    );

    const redirect = `${ENV.portalOidcUrl}/admin/callback`;
    const oidc = new OidcClient({ issuer: ISSUER, discoveryUrl: DISCOVERY, clientId: ENV.oidcFixedClientId, clientSecret: ENV.oidcFixedClientSecret, redirectUri: redirect });
    const store = new MemoryTransactionStore();
    const req = await oidc.createAuthorizationRequest(store, { prompt: 'login' });
    const browser = new HttpClient(ENV.signinPublicUrl);
    const page = await browser.get(req.url);
    assert.equal(page.status, 200, 'the stand-in refused the fixed client');
    const pick = /data-email="anna@alpha\.test"\s+href="([^"]+)"/.exec(page.body)?.[1];
    assert.ok(pick);
    const back = await browser.raw('GET', new URL(unescapeHtml(pick), page.url).toString());
    const result = await oidc.handleCallback(store, new URL(back.headers.get('location') ?? '').searchParams);
    assert.equal(result.claims.email, 'anna@alpha.test');
    assert.equal(result.claims.aud, ENV.oidcFixedClientId);
    // Its post-logout target is honoured (the provider-side half of sign-out in mode oidc).
    const out = await oidc.logoutUrl({ idTokenHint: result.tokens.id_token, postLogoutRedirectUri: `${ENV.portalOidcUrl}/` });
    const lo = await browser.raw('GET', out);
    assert.equal(lo.status, 302);
    assert.equal(lo.headers.get('location'), `${ENV.portalOidcUrl}/`);

    // A reset keeps it (it is configuration, not a registration); the registered clients stay too.
    await signinControl.reset();
    const after = await signinControl.state();
    assert.ok((after.clients as Array<{ clientId: string }>).some((c) => c.clientId === ENV.oidcFixedClientId));
    assert.deepEqual(
      (after.clients as Array<{ clientId: string }>).map((c) => c.clientId).sort(),
      (before.clients as Array<{ clientId: string }>).map((c) => c.clientId).sort(),
    );
    // The code flow used no registration (the runner made none; others may be retrying).
    assert.equal(after.registrationCount.byIp[ENV.runnerIp] ?? 0, before.registrationCount.byIp[ENV.runnerIp] ?? 0);
  });

  test('v0.3: every registration call is counted by app and by caller IP, and a reset does not clear the count', async () => {
    // An app id of this test's own, configured nowhere. Not the bait app (ENV.oidcBaitAppId):
    // the count never resets, and security/86 fails on any registration of the bait app at all
    // (the complete run of 2026-11-28 failed there on this probe's one call).
    const probeApp = 'counter-probe-02-mocks';
    const before = (await signinControl.state()).registrationCount as { total: number; byApp: Record<string, number>; byIp: Record<string, number> };
    // A refused one counts as well: the question is whether a portal called, not whether it got in.
    const r = await fetch(`${ENV.signinControlUrl}/api/v1/apps`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ssk_test_wrong_key_000000000000000000000' },
      body: JSON.stringify({ app_id: probeApp, display_name: 'x', auth: { redirectUris: [`${ENV.portalOidcUrl}/admin/callback`] } }),
    });
    assert.equal(r.status, 401);
    const mid = (await signinControl.state()).registrationCount as typeof before;
    // `total` only grows by at least one: a portal that is still retrying (portal-min's key is
    // unknown on purpose) may call at the same time; the runner's own count is exact.
    assert.ok(mid.total >= before.total + 1);
    assert.equal(mid.byApp[probeApp] ?? 0, (before.byApp[probeApp] ?? 0) + 1);
    assert.equal(mid.byIp[ENV.runnerIp] ?? 0, (before.byIp[ENV.runnerIp] ?? 0) + 1);
    const last = (await signinControl.state()).registrations.at(-1) as { ip: string; appId: unknown; status: number };
    assert.deepEqual({ ip: last.ip, appId: last.appId, status: last.status }, { ip: ENV.runnerIp, appId: probeApp, status: 401 });
    await signinControl.reset();
    const after = (await signinControl.state()).registrationCount as typeof before;
    assert.ok(after.total >= mid.total);
    assert.equal(after.byIp[ENV.runnerIp], mid.byIp[ENV.runnerIp]);
    assert.equal(after.byApp[probeApp], mid.byApp[probeApp]);
  });

  test('v0.3: a person added with emailVerified null gets an ID token without the email_verified claim', async () => {
    const email = `noclaim-${Date.now().toString(36)}@ext.test`;
    await signinControl.addPerson({ email, emailVerified: null });
    const redirect = `${ENV.portalOidcUrl}/admin/callback`;
    const oidc = new OidcClient({ issuer: ISSUER, discoveryUrl: DISCOVERY, clientId: ENV.oidcFixedClientId, clientSecret: ENV.oidcFixedClientSecret, redirectUri: redirect });
    const store = new MemoryTransactionStore();
    const req = await oidc.createAuthorizationRequest(store, { prompt: 'login' });
    const browser = new HttpClient(ENV.signinPublicUrl);
    const page = await browser.get(req.url);
    const pick = new RegExp(`data-email="${email.replace(/[.]/g, '\\.')}"\\s+href="([^"]+)"`).exec(page.body)?.[1];
    assert.ok(pick, 'the new person is not offered');
    const back = await browser.raw('GET', new URL(unescapeHtml(pick), page.url).toString());
    const result = await oidc.handleCallback(store, new URL(back.headers.get('location') ?? '').searchParams);
    assert.equal(result.claims.email, email);
    assert.equal('email_verified' in result.claims, false);
    // The scope the client asked for is recorded with the code (mode oidc sends OIDC_SCOPES).
    const issued = ((await signinControl.state()).events as Array<{ kind: string; detail: { email?: string; scope?: string; clientId?: string } }>)
      .filter((e) => e.kind === 'code_issued' && e.detail.email === email)
      .at(-1);
    assert.deepEqual({ clientId: issued?.detail.clientId, scope: issued?.detail.scope }, { clientId: ENV.oidcFixedClientId, scope: 'openid profile email' });
  });
});

describe('dns stand-in', () => {
  const ZONE = 'mocktest.test';
  after(async () => {
    await dnsDown(false);
    await deleteZone(ZONE);
  });

  test('a 2048-bit DKIM record comes back as several strings; MX, A, AAAA, CNAME, NS as set', async () => {
    const der = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'der' });
    const value = `v=DKIM1; h=sha256; k=rsa; p=${der.toString('base64')}`;
    assert.ok(value.length > 255);
    const zone = healthyZone(ZONE, { selector: 'mail', value });
    zone.www = { CNAME: `host.${ZONE}` };
    zone.host = { A: ['192.0.2.33'], AAAA: ['2001:db8::33'] };
    zone['@']!.NS = [`ns1.${ZONE}`];
    await setZone(ZONE, zone);
    const r = resolver();
    const txt = await r.resolveTxt(`mail._domainkey.${ZONE}`);
    assert.equal(txt.length, 1);
    assert.ok((txt[0]?.length ?? 0) >= 2, 'expected several character-strings');
    assert.equal(txt[0]?.join(''), value);
    // Node 24 adds `type: 'MX'` to each record; compare the two fields that matter
    assert.deepEqual((await r.resolveMx(ZONE)).map(({ exchange, priority }) => ({ exchange, priority })), [{ exchange: 'mx1.example.test', priority: 10 }]);
    assert.deepEqual(await r.resolve4(`www.${ZONE}`), ['192.0.2.33']);
    assert.deepEqual(await r.resolve6(`host.${ZONE}`), ['2001:db8::33']);
    assert.deepEqual(await r.resolveCname(`www.${ZONE}`), [`host.${ZONE}`]);
    assert.deepEqual(await r.resolveNs(ZONE), [`ns1.${ZONE}`]);
    assert.deepEqual((await r.resolveTxt(`_dmarc.${ZONE}`)).map((x) => x.join('')), [`v=DMARC1; p=none; pct=100; rua=mailto:postmaster@${ZONE}; adkim=s; aspf=r`]);
  });

  test('a change is answered at once; unknown names are NXDOMAIN; the base zones resolve the SPF includes', async () => {
    await setZone(ZONE, { '@': { TXT: ['first'] } });
    assert.deepEqual(await resolver().resolveTxt(ZONE), [['first']]);
    await setZone(ZONE, { '@': { TXT: ['second'] } });
    assert.deepEqual(await resolver().resolveTxt(ZONE), [['second']]);
    await assert.rejects(resolver().resolveTxt(`nothing-here.${ZONE}`), { code: 'ENOTFOUND' });
    await assert.rejects(resolver().resolve4('unknown-zone.invalid'), { code: 'ENOTFOUND' });
    assert.deepEqual(await resolver().resolveTxt('mx1.example.test'), [['v=spf1 ip4:203.0.113.24 -all']]);
    assert.deepEqual(await resolver().resolve4('mx1.example.test'), ['203.0.113.24']);
    assert.equal((await resolver().resolveTxt('mail.newsletter.test'))[0]?.join('').startsWith('v=spf1 '), true);
  });

  test('the outage switch drops queries (timeout), and lifting it answers again', async () => {
    await setZone(ZONE, { '@': { TXT: ['up'] } });
    await dnsDown(true);
    await assert.rejects(resolver(1500).resolveTxt(ZONE), (e: NodeJS.ErrnoException) => ['ETIMEOUT', 'ECONNREFUSED', 'ESERVFAIL'].includes(e.code ?? ''));
    await dnsDown(false);
    assert.deepEqual(await resolver().resolveTxt(ZONE), [['up']]);
  });

  test('the mailserver resolves through the stand-in (Docker DNS forwards to it)', async () => {
    const out = await must(['python3', '-c', 'import socket,sys; print(sorted({a[4][0] for a in socket.getaddrinfo(sys.argv[1], 25, socket.AF_INET)}))', 'mx.outside.test']);
    assert.equal(out.trim(), "['192.0.2.10']");
    const q = await dnsQueries();
    assert.ok(q.some((x) => x.name === 'mx.outside.test'), 'query not seen by the stand-in');
  });
});

describe('edge (Nginx Proxy Manager stand-in)', () => {
  test('presents the test CA certificate for the portal name and forwards X-Forwarded-For/Proto/Real-IP', async () => {
    const ca = fs.readFileSync(ENV.caFile);
    const cert = await new Promise<tls.PeerCertificate>((resolve, reject) => {
      const s = tls.connect({ host: ENV.echoHost, port: 443, servername: new URL(ENV.portalUrl).hostname, ca }, () => {
        const c = s.getPeerCertificate();
        s.end();
        resolve(c);
      });
      s.on('error', reject);
    });
    assert.match(String(cert.subjectaltname), /DNS:mailadmin\.test/);
    assert.match(String(cert.issuer.CN), /mailadmin-test CA/i);
    const res = await fetch(`https://${ENV.echoHost}/some/path?x=1`, { headers: { 'x-forwarded-for': '198.51.100.7' } });
    assert.equal(res.status, 200);
    const seen = (await res.json()) as { url: string; headers: Record<string, string> };
    assert.equal(seen.url, '/some/path?x=1');
    assert.equal(seen.headers['x-forwarded-proto'], 'https');
    assert.equal(seen.headers['x-real-ip'], ENV.runnerIp);
    // NPM appends the connecting address to whatever the client sent.
    assert.equal(seen.headers['x-forwarded-for'], `198.51.100.7, ${ENV.runnerIp}`);
    assert.equal(seen.headers.host, ENV.echoHost);
  });

  test('v0.2 names: the certificate is valid for the minimal portal and a domain\'s autoconfig host, and both resolve to the edge', async () => {
    const ca = fs.readFileSync(ENV.caFile);
    for (const host of [new URL(ENV.portalMinUrl).hostname, ENV.autoconfigHost]) {
      const remote = await new Promise<string | undefined>((resolve, reject) => {
        // Hostname verification is on (the default), so a missing SAN fails the handshake.
        const s = tls.connect({ host, port: 443, servername: host, ca }, () => {
          const addr = s.remoteAddress;
          s.end();
          resolve(addr);
        });
        s.on('error', reject);
      });
      assert.equal(remote, ENV.edgeIp, host);
    }
  });

  test('v0.3 names: the certificate is valid for the five portals of profile v03, and each name resolves to the edge (the portals need not run)', async () => {
    const ca = fs.readFileSync(ENV.caFile);
    const hosts = [ENV.portalOidcUrl, ENV.portalOidcIgnoreUrl, ENV.portalDexUrl, ENV.portalPwUrl, ENV.portalBothUrl].map((u) => new URL(u).hostname);
    for (const host of hosts) {
      const remote = await new Promise<string | undefined>((resolve, reject) => {
        const s = tls.connect({ host, port: 443, servername: host, ca }, () => {
          const addr = s.remoteAddress;
          s.end();
          resolve(addr);
        });
        s.on('error', reject);
      });
      assert.equal(remote, ENV.edgeIp, host);
    }
  });

  test('plain HTTP on port 80 redirects to https (Force SSL)', async () => {
    const res = await fetch(`http://${ENV.echoHost}/a?b=c`, { redirect: 'manual' });
    assert.equal(res.status, 301);
    assert.equal(res.headers.get('location'), `https://${ENV.echoHost}/a?b=c`);
  });
});
