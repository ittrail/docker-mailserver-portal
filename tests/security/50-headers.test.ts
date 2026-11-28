/**
 * Cookie attributes, response headers and no foreign sources,
 * on every GET page of the manifest, public and signed in.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { passwordOf } from '../lib/fixtures.js';
import { newSession, signInAs, type Session } from '../lib/signin.js';
import { ensureAdmins, routeManifest, type ManifestEntry } from '../lib/portal.js';
import { concrete, REAL } from '../lib/routes.js';
import { recordSecret } from '../lib/secrets.js';
import { ENV } from '../lib/env.js';

let gets: ManifestEntry[] = [];
let root: Session;
/** WEBMAIL_URL of the main portal (tests/stack/compose.yaml). */
const WEBMAIL_URL = 'https://webmail.mailadmin.test';

before(async () => {
  root = await ensureAdmins();
  // the sign-in routes last: /admin/callback without a code may end the admin session
  const last = (e: ManifestEntry) => (/^\/admin\/(login|callback)$/.test(e.path) ? 1 : 0);
  gets = (await routeManifest()).filter((e) => e.method === 'GET').sort((a, b) => last(a) - last(b));
});

function cookieAttrs(setCookie: string): { name: string; value: string; attrs: Map<string, string> } {
  const [pair = '', ...rest] = setCookie.split(';').map((s) => s.trim());
  const eq = pair.indexOf('=');
  return {
    name: pair.slice(0, eq),
    value: pair.slice(eq + 1),
    attrs: new Map(rest.map((a) => [a.split('=')[0]!.toLowerCase(), a.split('=').slice(1).join('=')])),
  };
}

function assertSessionCookie(setCookies: string[], where: string): void {
  const c = setCookies.map(cookieAttrs).find((x) => x.name === '__Host-mailadmin' && x.value !== '');
  assert.ok(c, `${where}: no __Host-mailadmin cookie set`);
  recordSecret(c.value);
  assert.ok(c.attrs.has('secure'), `${where}: Secure missing`);
  assert.ok(c.attrs.has('httponly'), `${where}: HttpOnly missing`);
  assert.equal(c.attrs.get('samesite')?.toLowerCase(), 'lax', `${where}: SameSite`);
  assert.equal(c.attrs.get('path'), '/', `${where}: Path`);
  assert.equal(c.attrs.has('domain'), false, `${where}: a __Host- cookie must not carry Domain`);
  assert.ok(c.value.length >= 32, `${where}: session id of ${c.value.length} characters`);
}

test('session cookie: __Host-mailadmin with Secure, HttpOnly, SameSite=Lax, Path=/, no Domain — anonymous, mailbox and admin sessions; a new id at sign-in', async () => {
  const anon = newSession();
  const page = await anon.client.raw('GET', '/forgot');
  assertSessionCookie(page.headers.getSetCookie(), 'anonymous (form page)');
  const anonId = anon.client.jar.get('mailadmin.test', '__Host-mailadmin');
  assert.ok(anonId, 'the anonymous session has an id');

  const token = await anon.csrf('/mailbox/login');
  const login = await anon.client.postForm('/mailbox/login', { address: 'dana@alpha.test', password: passwordOf('dana@alpha.test'), _csrf: token }, { follow: false });
  assert.equal(login.status, 303);
  assertSessionCookie(login.headers.getSetCookie(), 'mailbox sign-in');
  assert.notEqual(anon.client.jar.get('mailadmin.test', '__Host-mailadmin'), anonId, 'the session id changes at sign-in');

  const admin = await signInAs('root@ops.test');
  assert.ok(admin.client.jar.get('mailadmin.test', '__Host-mailadmin'));
  const lang = await newSession().client.raw('GET', '/?lang=en');
  const lc = lang.headers.getSetCookie().map(cookieAttrs).find((x) => x.name === 'lang');
  assert.ok(lc, 'the language switch sets a cookie');
  assert.ok(lc.attrs.has('secure') && lc.attrs.get('samesite')?.toLowerCase() === 'lax');
});

test('every GET page: strict CSP (own sources, nonce, frame-ancestors none), nosniff, no-referrer, HSTS, no-store; no foreign source in the HTML', async (t) => {
  const anon = newSession();
  const wrong: string[] = [];
  let n = 0;
  for (const e of gets) {
    const s = e.role === 'public' ? anon : root;
    const r = await s.client.raw('GET', concrete(e.path, REAL));
    n++;
    const where = `GET ${e.path} (${r.status})`;
    const h = r.headers;
    const csp = h.get('content-security-policy') ?? '';
    const type = h.get('content-type') ?? '';
    if (!/default-src 'self'/.test(csp)) wrong.push(`${where}: CSP default-src: ${csp || 'none'}`);
    if (!/frame-ancestors 'none'/.test(csp)) wrong.push(`${where}: CSP frame-ancestors`);
    if (/'unsafe-inline'|'unsafe-eval'|\*/.test(csp)) wrong.push(`${where}: CSP allows unsafe-inline/eval or *`);
    if (/https?:\/\//.test(csp.replace(/form-action[^;]*/, ''))) wrong.push(`${where}: a foreign origin in the CSP: ${csp}`);
    if (h.get('x-content-type-options') !== 'nosniff') wrong.push(`${where}: X-Content-Type-Options ${h.get('x-content-type-options')}`);
    if (h.get('referrer-policy') !== 'no-referrer') wrong.push(`${where}: Referrer-Policy ${h.get('referrer-policy')}`);
    if (!/max-age=\d{7,}/.test(h.get('strict-transport-security') ?? '')) wrong.push(`${where}: HSTS ${h.get('strict-transport-security')}`);
    if (type.startsWith('text/html')) {
      if (!/no-store/.test(h.get('cache-control') ?? '')) wrong.push(`${where}: Cache-Control ${h.get('cache-control')}`);
      for (const m of r.body.matchAll(/\b(src|href|action)="([^"]+)"/g)) {
        const url = m[2]!;
        // v0.2: a plain link to WEBMAIL_URL (start page, /setup) is navigation, not a source
        if (m[1] === 'href' && url === WEBMAIL_URL && /<a\b[^>]*$/.test(r.body.slice(0, m.index))) continue;
        if (/^(https?:)?\/\//.test(url) && !url.startsWith(ENV.portalUrl)) wrong.push(`${where}: foreign source ${url}`);
      }
      if (/<script(?![^>]*\bsrc=)[^>]*>[^<]+<\/script>/.test(r.body) && !/<script[^>]*nonce=/.test(r.body)) wrong.push(`${where}: inline script without nonce`);
      if (/\son[a-z]+="/.test(r.body)) wrong.push(`${where}: an inline event handler`);
    }
  }
  t.diagnostic(`${n} GET pages checked`);
  assert.deepEqual(wrong, []);
});
