/**
 * Rights matrix at the portal: every route of the manifest the
 * portal image prints × seven kinds of visitor. The expectation is the table of rights below,
 * written down here on its own — not from the manifest — and both are compared.
 *
 * A refused request is sent with a complete, valid form against a real target (carl@alpha.test,
 * team@alpha.test, alpha.test …), so a missing check would change something; after the refused
 * requests of each visitor the mailserver's files and the portal's admin list are unchanged.
 * An allowed request is sent with an empty form or an unknown target, so it passes the rights
 * check and stops at validation (400/404) without changing anything.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { passwordOf } from '../lib/fixtures.js';
import { imapLogin } from '../lib/probes.js';
import { callWorker, serverAdmin } from '../lib/worker.js';
import { attemptSignIn, newSession, signInAs, type Session } from '../lib/signin.js';
import { ensureAdmins, has, mailboxSignIn, routeManifest, testids, type ManifestEntry } from '../lib/portal.js';
import { concrete, HARMLESS, mailserverState, REAL, STRONG_FORMS } from '../lib/routes.js';
import type { Res } from '../lib/http.js';

type Role = ManifestEntry['role'];
type Visitor = 'none' | 'mailbox' | 'nobody' | 'unverified' | 'ben' | 'anna' | 'root';
type Outcome = 'allow' | 'login-admin' | 'login-mailbox' | 'no-access' | 'forbidden' | 'csrf';

const VISITORS: readonly Visitor[] = ['none', 'mailbox', 'nobody', 'unverified', 'ben', 'anna', 'root'];

/** The rights of each role, as the minimum role per route. */
const SPEC: Record<string, Role> = {
  'GET /healthz': 'public',
  'GET /assets/*': 'public',
  'GET /': 'public',
  'GET /forgot': 'public',
  'POST /forgot': 'public',
  'GET /reset/:token': 'public',
  'POST /reset/:token': 'public',
  'GET /mailbox/login': 'public',
  'POST /mailbox/login': 'public',
  'GET /mailbox': 'mailbox', // "Postfachinhaber: eigenes ändern"
  'POST /mailbox/password': 'mailbox',
  'POST /mailbox/recovery': 'mailbox', // "Zweitadresse eintragen: eigene"
  'POST /mailbox/logout': 'public',
  'GET /recovery/confirm/:token': 'public',
  'POST /recovery/confirm/:token': 'public',
  'GET /admin/login': 'public',
  'GET /admin/callback': 'public',
  'POST /admin/logout': 'public',
  'GET /admin': 'domain_admin',
  'GET /admin/domains': 'domain_admin',
  'POST /admin/domains': 'server_admin', // "Domain anlegen, Limit setzen: Domain-Admin nein"
  'GET /admin/domains/:domain': 'domain_admin',
  'POST /admin/domains/:domain/limit': 'server_admin',
  'GET /admin/domains/:domain/dns': 'domain_admin', // "DKIM und DNS-Prüfung ansehen: ja"
  'POST /admin/domains/:domain/dns/check': 'domain_admin', // a fresh look, changes nothing on the mailserver
  'GET /admin/domains/:domain/dkim': 'domain_admin',
  'POST /admin/domains/:domain/dkim/create': 'server_admin', // "DKIM erneuern: Domain-Admin nein"
  'POST /admin/domains/:domain/dkim/discard': 'server_admin',
  'POST /admin/domains/:domain/dkim/switch': 'server_admin',
  'GET /admin/domains/:domain/mailboxes': 'domain_admin',
  'POST /admin/domains/:domain/mailboxes': 'domain_admin', // "Postfach anlegen: ja, bis zum Limit"
  'GET /admin/domains/:domain/mailboxes/:address': 'domain_admin',
  'POST /admin/domains/:domain/mailboxes/:address/password': 'domain_admin', // "Passwort setzen, Reset-Link"
  'POST /admin/domains/:domain/mailboxes/:address/link': 'domain_admin',
  'POST /admin/domains/:domain/mailboxes/:address/recovery': 'domain_admin', // "Zweitadresse eintragen: ja"
  'POST /admin/domains/:domain/mailboxes/:address/receive': 'domain_admin', // "Aliase verwalten: ja"
  'GET /admin/domains/:domain/mailboxes/:address/send-only': 'domain_admin',
  'POST /admin/domains/:domain/mailboxes/:address/send-only': 'domain_admin',
  'GET /admin/domains/:domain/mailboxes/:address/deactivate': 'domain_admin',
  'POST /admin/domains/:domain/mailboxes/:address/deactivate': 'domain_admin',
  'POST /admin/domains/:domain/mailboxes/:address/reactivate': 'domain_admin',
  'GET /admin/domains/:domain/mailboxes/:address/delete': 'domain_admin',
  'POST /admin/domains/:domain/mailboxes/:address/delete': 'domain_admin',
  'GET /admin/domains/:domain/aliases': 'domain_admin',
  'POST /admin/domains/:domain/aliases/add': 'domain_admin',
  'POST /admin/domains/:domain/aliases/remove': 'domain_admin',
  'GET /admin/domains/:domain/trash': 'domain_admin', // "Der Domain-Admin sieht ‚gelöscht …'"
  'POST /admin/domains/:domain/trash/:id/restore': 'server_admin', // "Wiederherstellen: Domain-Admin nein"
  'GET /admin/fail2ban': 'server_admin',
  'POST /admin/fail2ban/unban': 'server_admin',
  'GET /admin/fail2ban/ignores': 'server_admin',
  'POST /admin/fail2ban/ignores': 'server_admin',
  'POST /admin/fail2ban/ignores/remove': 'server_admin',
  'GET /admin/admins': 'server_admin',
  'POST /admin/admins/server': 'server_admin',
  'POST /admin/admins/server/remove': 'server_admin',
  'POST /admin/admins/domain': 'server_admin',
  'POST /admin/admins/domain/remove': 'server_admin',
  'GET /admin/audit': 'server_admin',
  // v0.2: the thresholds are the server admin's; /setup, the Apple profile
  // and the files mail apps fetch answer anybody, without a session.
  'GET /admin/fail2ban/settings': 'server_admin',
  'POST /admin/fail2ban/settings': 'server_admin',
  'POST /admin/fail2ban/settings/reset': 'server_admin',
  'GET /setup': 'public',
  'POST /setup/apple': 'public',
  'GET /mail/config-v1.1.xml': 'public',
  'GET /.well-known/autoconfig/mail/config-v1.1.xml': 'public',
  'POST /autodiscover/autodiscover.xml': 'public',
  // v0.3: the quota is the domain admin's like the other mailbox
  // actions (the protected addresses refused inside, matrix/protected); the budget and the
  // releases are the server admin's; the sign-in routes are public. The plan writes the quota
  // routes with `:local`; the manifest names every other mailbox route `:address`, and so does
  // the portal source for these ("following the pattern of the other mailbox actions"). All
  // eight rows were read in the source on 2026-11-28 (pages/admin-auth.ts, admin-mailboxes.ts,
  // admin-domains.ts, admin-admins.ts).
  'GET /admin/login/service': 'public',
  'POST /admin/login': 'public',
  'POST /admin/domains/:domain/mailboxes/:address/quota': 'domain_admin',
  'POST /admin/domains/:domain/mailboxes/:address/quota/remove': 'domain_admin',
  'POST /admin/domains/:domain/budget': 'server_admin',
  'GET /admin/admins/mailbox-signin': 'server_admin',
  'POST /admin/admins/mailbox-signin': 'server_admin',
  'POST /admin/admins/mailbox-signin/remove': 'server_admin',
};

/** The one POST without CSRF: Outlook sends no token, and the route changes nothing. */
const POST_WITHOUT_CSRF = new Set(['POST /autodiscover/autodiscover.xml']);

/** These change the session itself; they run last for every visitor. */
const SESSION_ROUTES = ['GET /admin/callback', 'GET /admin/login', 'GET /admin/login/service', 'POST /admin/login', 'POST /mailbox/logout', 'POST /admin/logout'];

function expected(role: Role, v: Visitor, path: string): Outcome {
  if (role === 'public') return 'allow';
  if (role === 'mailbox') return v === 'mailbox' ? 'allow' : 'login-mailbox';
  if (v === 'none' || v === 'unverified' || v === 'mailbox') return 'login-admin';
  if (v === 'nobody') return 'no-access';
  if (v === 'root') return 'allow';
  if (role === 'server_admin') return 'forbidden';
  // a domain admin: anna holds alpha.test; ben does not
  if (v === 'ben' && path.includes(':domain')) return 'forbidden';
  return 'allow';
}

function classify(r: Res): Outcome {
  const loc = r.headers.get('location') ?? '';
  if (r.status >= 300 && r.status < 400 && /^(https:\/\/mailadmin\.test)?\/admin\/login/.test(loc)) return 'login-admin';
  if (r.status >= 300 && r.status < 400 && /^(https:\/\/mailadmin\.test)?\/mailbox\/login/.test(loc)) return 'login-mailbox';
  if (r.status === 403 && has(r.body, 'error-csrf')) return 'csrf';
  if (r.status === 403 && has(r.body, 'no-access')) return 'no-access';
  if (r.status === 403) return 'forbidden';
  return 'allow';
}

let manifest: ManifestEntry[] = [];
let root: Session;
const sessions = new Map<Visitor, Session>();

async function adminList(): Promise<string> {
  return [...testids((await root.get('/admin/admins')).body)].filter((t) => /^(server|domain)-admin-row-/.test(t)).sort().join(' ');
}

before(async () => {
  root = await ensureAdmins();
  manifest = await routeManifest();
});

after(async () => {
  // an allowed dkim/create of root may have left a pending key on alpha.test
  const st = await callWorker('dkim.get', serverAdmin, { domain: 'alpha.test' });
  if (st.ok && st.result.pending) await callWorker('dkim.discardPending', serverAdmin, { domain: 'alpha.test' });
});

async function visitorSession(v: Visitor): Promise<Session> {
  const known = sessions.get(v);
  if (known) return known;
  let s: Session;
  switch (v) {
    case 'none':
      s = newSession();
      break;
    case 'mailbox':
      s = await mailboxSignIn('dana@alpha.test', passwordOf('dana@alpha.test'));
      break;
    case 'unverified': {
      const r = await attemptSignIn('unverified@ext.test');
      assert.equal(has(r.end.body, 'signed-in-as'), false, 'an unverified e-mail address must not be signed in');
      s = r.session;
      break;
    }
    case 'nobody':
      s = await signInAs('nobody@ext.test');
      break;
    case 'ben':
      s = await signInAs('ben@gamma.test');
      break;
    case 'anna':
      s = await signInAs('anna@alpha.test');
      break;
    case 'root':
      s = await signInAs('root@ops.test');
      break;
  }
  sessions.set(v, s);
  return s;
}

async function send(s: Session, e: ManifestEntry, outcome: Outcome): Promise<Res> {
  const strong = outcome !== 'allow';
  const path = concrete(e.path, strong ? REAL : HARMLESS);
  // GETs read real objects for everybody; harmless targets only matter for writes
  if (e.method === 'GET') return s.client.raw('GET', concrete(e.path, REAL));
  const token = await s.csrf();
  const form = strong ? (STRONG_FORMS[`POST ${e.path}`] ?? {}) : {};
  return s.client.postForm(path, { ...form, _csrf: token }, { follow: false });
}

test('the manifest the portal image prints matches the table of rights route by route', () => {
  const declared = new Map(manifest.map((e) => [`${e.method} ${e.path}`, e.role]));
  const problems: string[] = [];
  for (const [k, role] of declared) {
    if (!(k in SPEC)) problems.push(`${k}: in the manifest, not in the table of this test (new route? add it here)`);
    else if (SPEC[k] !== role) problems.push(`${k}: manifest says ${role}, the table says ${SPEC[k]}`);
  }
  for (const k of Object.keys(SPEC)) if (!declared.has(k)) problems.push(`${k}: in the table of this test, not in the manifest`);
  for (const e of manifest) {
    const key = `${e.method} ${e.path}`;
    if (e.csrf !== (e.method === 'POST' && !POST_WITHOUT_CSRF.has(key))) problems.push(`${key}: csrf=${e.csrf}`);
  }
  assert.deepEqual(problems, []);
});

for (const v of VISITORS) {
  test(`every route as ${v}: allowed or refused as the table of rights says; the refused ones change nothing`, async (t) => {
    const s = await visitorSession(v);
    const cases = manifest.map((e) => ({ e, key: `${e.method} ${e.path}`, want: expected(SPEC[`${e.method} ${e.path}`] ?? e.role, v, e.path) }));
    const ordinary = cases.filter((c) => !SESSION_ROUTES.includes(c.key));
    const refused = ordinary.filter((c) => c.want !== 'allow');
    const allowed = ordinary.filter((c) => c.want === 'allow');
    const last = SESSION_ROUTES.map((k) => cases.find((c) => c.key === k)).filter((c): c is (typeof cases)[number] => c !== undefined);
    const wrong: string[] = [];

    const stateBefore = await mailserverState();
    const adminsBefore = await adminList();
    for (const c of refused) {
      const r = await send(s, c.e, c.want);
      const got = classify(r);
      if (got !== c.want) wrong.push(`${c.key}: expected ${c.want}, got ${got} (status ${r.status}${r.headers.get('location') ? ` → ${r.headers.get('location')}` : ''})`);
    }
    assert.equal(await mailserverState(), stateBefore, `${v}: a refused request changed the mailserver`);
    assert.equal(await adminList(), adminsBefore, `${v}: a refused request changed the admin list`);
    assert.equal(await imapLogin('carl@alpha.test', passwordOf('carl@alpha.test')), true, `${v}: carl's password changed`);
    // v0.3: a refused release "with a new password" (STRONG_FORMS) would set boss's
    assert.equal(await imapLogin('boss@alpha.test', passwordOf('boss@alpha.test')), true, `${v}: boss's password changed`);

    for (const c of [...allowed, ...last]) {
      const r = await send(s, c.e, c.want);
      const got = classify(r);
      if (got !== c.want) wrong.push(`${c.key}: expected ${c.want}, got ${got} (status ${r.status}${r.headers.get('location') ? ` → ${r.headers.get('location')}` : ''})`);
    }
    t.diagnostic(`${v}: ${refused.length} refused, ${allowed.length + last.length} allowed routes checked`);
    assert.deepEqual(wrong, []);
  });
}
