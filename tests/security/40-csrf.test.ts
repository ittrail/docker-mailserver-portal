/**
 * CSRF on every POST of the manifest, also on the ones that sign in.
 * Each POST is sent by the person who may use it (root for
 * the admin routes, a mailbox session for /mailbox/*, an anonymous one for the public forms)
 * with a complete form against a real target, but with: no token, a wrong token, the token of
 * another session, a foreign Origin, and `Sec-Fetch-Site: cross-site` without Origin. Every
 * one must be refused with the CSRF page, and the mailserver and the admin list stay as they were.
 *
 * Then the Origin rule, line by line, on three
 * routes (a public form, the mailbox sign-in, an admin form). `Referrer-Policy: no-referrer`
 * makes browsers send `Origin: null` on every POST, so:
 *   Origin = the public origin -> allowed; Origin = any other value (not `null`) -> refused;
 *   Origin: null + Sec-Fetch-Site same-origin -> allowed; null + no Sec-Fetch-Site -> the token
 *   decides; null + cross-site / same-site / none -> refused even with a valid token;
 *   no Origin at all -> unchanged (absent / same-origin / none allowed), the token decides.
 * Rows marked (P1) are the ones the rule for `Origin: null` opened; they failed before it.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { passwordOf } from '../lib/fixtures.js';
import { imapLogin } from '../lib/probes.js';
import { newSession, type Session } from '../lib/signin.js';
import { ensureAdmins, has, mailboxSignIn, routeManifest, testids, type ManifestEntry } from '../lib/portal.js';
import { concrete, mailserverState, REAL, STRONG_FORMS } from '../lib/routes.js';

let root: Session;
let posts: ManifestEntry[] = [];

/** The one POST without CSRF: Outlook's autodiscover sends no token and changes nothing. */
const WITHOUT_CSRF = ['POST /autodiscover/autodiscover.xml'];

before(async () => {
  root = await ensureAdmins();
  const all = (await routeManifest()).filter((e) => e.method === 'POST');
  assert.deepEqual(all.filter((e) => !e.csrf).map((e) => `${e.method} ${e.path}`), WITHOUT_CSRF, 'POST routes the manifest lists without CSRF');
  posts = all.filter((e) => e.csrf);
});

async function sessionFor(e: ManifestEntry): Promise<Session> {
  if (e.role === 'domain_admin' || e.role === 'server_admin') return root;
  if (e.role === 'mailbox') return mailboxSignIn('dana@alpha.test', passwordOf('dana@alpha.test'));
  return newSession();
}

test('every POST of the manifest without a valid token, with a foreign token or from a foreign origin → 403 CSRF page; nothing changes', async (t) => {
  assert.ok(posts.length > 30, `POST routes in the manifest: ${posts.length}`);
  const other = newSession();
  const foreignToken = await other.csrf();
  const stateBefore = await mailserverState();
  const adminsBefore = [...testids((await root.get('/admin/admins')).body)].filter((x) => x.includes('admin-row-')).sort();
  const wrong: string[] = [];
  let n = 0;
  for (const e of posts) {
    const s = await sessionFor(e);
    const path = concrete(e.path, REAL);
    const form = STRONG_FORMS[`POST ${e.path}`] ?? {};
    const token = await s.csrf(e.role === 'mailbox' ? '/mailbox' : '/forgot');
    const attempts: Array<[string, Record<string, string>, Record<string, string>]> = [
      ['no token', { ...form }, {}],
      ['wrong token', { ...form, _csrf: 'A'.repeat(token.length) }, {}],
      ['token of another session', { ...form, _csrf: foreignToken }, {}],
      ['foreign Origin', { ...form, _csrf: token }, { origin: 'https://evil.test' }],
      ['cross-site fetch without Origin', { ...form, _csrf: token }, { origin: '', 'sec-fetch-site': 'cross-site' }],
      ['Origin null from another site', { ...form, _csrf: token }, { origin: 'null', 'sec-fetch-site': 'cross-site' }],
      ['Origin null from a sibling host (same-site, e.g. Roundcube)', { ...form, _csrf: token }, { origin: 'null', 'sec-fetch-site': 'same-site' }],
    ];
    for (const [label, body, headers] of attempts) {
      n++;
      const h = { ...headers };
      // an empty origin means: send none (the client adds the portal's own by default)
      const r = await s.client.raw('POST', path, {
        body: new URLSearchParams(body).toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded', ...(h.origin === '' ? {} : { origin: h.origin ?? new URL(s.client.base).origin }), ...(h['sec-fetch-site'] ? { 'sec-fetch-site': h['sec-fetch-site'] } : {}) },
      });
      if (r.status !== 403 || !has(r.body, 'error-csrf')) wrong.push(`POST ${e.path} (${label}): status ${r.status}${has(r.body, 'error-csrf') ? '' : ', no CSRF page'}`);
    }
  }
  t.diagnostic(`${n} forged POSTs over ${posts.length} routes`);
  assert.deepEqual(wrong, []);
  assert.equal(await mailserverState(), stateBefore, 'a forged POST changed the mailserver');
  const adminsAfter = [...testids((await root.get('/admin/admins')).body)].filter((x) => x.includes('admin-row-')).sort();
  assert.deepEqual(adminsAfter, adminsBefore, 'a forged POST changed the admin list');
  assert.equal(await imapLogin('carl@alpha.test', passwordOf('carl@alpha.test')), true);
  assert.equal(await imapLogin('dana@alpha.test', passwordOf('dana@alpha.test')), true);
});

test('the sign-in forms need the token too: mailbox login with the right password but no token → 403, no session', async () => {
  const s = newSession();
  await s.get('/mailbox/login');
  const r = await s.client.raw('POST', '/mailbox/login', {
    body: new URLSearchParams({ address: 'dana@alpha.test', password: passwordOf('dana@alpha.test') }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(s.client.base).origin },
  });
  assert.equal(r.status, 403);
  assert.ok(has(r.body, 'error-csrf'));
  const home = await s.client.raw('GET', '/mailbox');
  assert.equal(home.status, 303, 'no mailbox session was opened');
});


/* ------------------------------------------------------------------ the Origin rule */

type Token = 'valid' | 'wrong' | 'missing';
interface Row {
  origin: string | null; // null: no Origin header
  site: string | null; // null: no Sec-Fetch-Site header
  token: Token;
  allowed: boolean;
  p1?: boolean;
}

const OWN = 'https://mailadmin.test';
const ROWS: Row[] = [
  { origin: OWN, site: null, token: 'valid', allowed: true },
  { origin: OWN, site: 'same-origin', token: 'valid', allowed: true },
  { origin: OWN, site: 'same-origin', token: 'wrong', allowed: false },
  { origin: OWN, site: 'same-origin', token: 'missing', allowed: false },
  { origin: 'https://evil.test', site: 'cross-site', token: 'valid', allowed: false },
  { origin: 'https://evil.test', site: null, token: 'valid', allowed: false },
  { origin: 'https://webmail.mailadmin.test', site: 'same-site', token: 'valid', allowed: false },
  { origin: 'http://mailadmin.test', site: 'same-origin', token: 'valid', allowed: false },
  { origin: 'https://mailadmin.test:8443', site: 'same-origin', token: 'valid', allowed: false },
  { origin: 'null', site: 'same-origin', token: 'valid', allowed: true, p1: true },
  { origin: 'null', site: 'same-origin', token: 'wrong', allowed: false },
  { origin: 'null', site: 'same-origin', token: 'missing', allowed: false },
  { origin: 'null', site: null, token: 'valid', allowed: true, p1: true },
  { origin: 'null', site: null, token: 'wrong', allowed: false },
  { origin: 'null', site: null, token: 'missing', allowed: false },
  { origin: 'null', site: 'cross-site', token: 'valid', allowed: false },
  { origin: 'null', site: 'same-site', token: 'valid', allowed: false },
  { origin: 'null', site: 'none', token: 'valid', allowed: false },
  { origin: null, site: null, token: 'valid', allowed: true },
  { origin: null, site: 'same-origin', token: 'valid', allowed: true },
  { origin: null, site: 'none', token: 'valid', allowed: true },
  { origin: null, site: 'same-site', token: 'valid', allowed: false },
  { origin: null, site: 'cross-site', token: 'valid', allowed: false },
  { origin: null, site: null, token: 'wrong', allowed: false },
  { origin: null, site: null, token: 'missing', allowed: false },
];

interface Target {
  name: string;
  session: () => Promise<Session>;
  path: string;
  form: Record<string, string>;
  /** The answer when the POST got past the CSRF check and did its work. */
  done: (status: number, location: string, body: string) => boolean;
}

const TARGETS: Target[] = [
  {
    name: 'POST /forgot',
    session: async () => newSession(),
    path: '/forgot',
    form: { address: 'matrix-nobody@alpha.test' },
    done: (status, _l, body) => status === 200 && has(body, 'forgot-sent'),
  },
  {
    name: 'POST /mailbox/login',
    session: async () => newSession(),
    path: '/mailbox/login',
    form: { address: 'dana@alpha.test', password: passwordOf('dana@alpha.test') },
    done: (status, location) => status === 303 && /\/mailbox$/.test(location),
  },
  {
    name: 'POST /admin/domains/alpha.test/dns/check',
    session: async () => root,
    path: '/admin/domains/alpha.test/dns/check',
    form: {},
    done: (status, location) => status === 303 && /\/admin\/domains\/alpha\.test\/dns$/.test(location),
  },
];

function rowName(r: Row): string {
  const o = r.origin === null ? 'no Origin' : `Origin ${r.origin}`;
  const f = r.site === null ? 'no Sec-Fetch-Site' : `Sec-Fetch-Site ${r.site}`;
  return `${o} + ${f} + ${r.token} token → ${r.allowed ? 'allowed' : 'refused'}${r.p1 ? ' (P1)' : ''}`;
}

for (const row of ROWS) {
  test(`Origin rule: ${rowName(row)}`, async () => {
    const wrong: string[] = [];
    for (const t of TARGETS) {
      const s = await t.session();
      const token = await s.csrf(t.path === '/mailbox/login' ? '/mailbox/login' : '/forgot');
      const form = { ...t.form, ...(row.token === 'valid' ? { _csrf: token } : row.token === 'wrong' ? { _csrf: 'A'.repeat(token.length) } : {}) };
      const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
      if (row.origin !== null) headers.origin = row.origin;
      if (row.site !== null) Object.assign(headers, { 'sec-fetch-site': row.site, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
      const r = await s.client.raw('POST', t.path, { body: new URLSearchParams(form).toString(), headers });
      const location = r.headers.get('location') ?? '';
      const csrfPage = r.status === 403 && has(r.body, 'error-csrf');
      if (row.allowed && !t.done(r.status, location, r.body)) wrong.push(`${t.name}: expected to go through, got ${r.status}${csrfPage ? ' (CSRF page)' : ''}`);
      if (!row.allowed && !csrfPage) wrong.push(`${t.name}: expected the CSRF page, got ${r.status} ${location.split('?')[0]}`);
    }
    assert.deepEqual(wrong, []);
  });
}
