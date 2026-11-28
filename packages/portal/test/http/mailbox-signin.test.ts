/**
 * The admin sign-in with the mailbox password. Each protection rule
 * is written as an attack:
 * releasing, signing in, the counters shared with /mailbox/login, the end of such
 * sessions, recovery while released, bootstrap addresses, the invitation mail.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, testidsOf, type Client, type StartOptions, type TestApp } from '../helpers.js';
import { hashPassword, seedPassword } from '../fake-worker.js';
import * as admins from '../../src/db/admins.js';
import { getGrant, putGrant, removeGrant } from '../../src/db/grants.js';
import { migrate } from '../../src/db/db.js';
import { stepBackToV2 } from '../../src/db/step-back.js';
import { getRecoveryContact, setRecoveryContact } from '../../src/db/recovery.js';
import { issueLink } from '../../src/policy/links.js';
import { SessionStore, SESSION_COOKIE } from '../../src/http/session.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

/** Mode stack and the switch on. */
const SWITCH: Record<string, string> = { ADMIN_MAILBOX_SIGNIN: 'on' };
/** No sign-in service, only the mailbox password. */
const MAILBOX_ONLY: Record<string, string> = { ADMIN_SIGNIN: 'off', ADMIN_MAILBOX_SIGNIN: 'on', BOOTSTRAP_SERVER_ADMINS: 'root@ops.test' };
const NEW_PW = 'a fresh admin password 2026';

async function app(env: Record<string, string> = SWITCH, opts: StartOptions = {}): Promise<TestApp> {
  const a = await startApp({ ...opts, env });
  apps.push(a);
  const db = a.deps.db;
  const now = a.clock.now();
  admins.addServerAdmin(db, 'root@ops.test', 'test', now);
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', now);
  admins.addDomainAdmin(db, 'mia@beta.test', 'beta.test', 'root@ops.test', now);
  a.clock.advance(1);
  return a;
}

/** A release as the dialog stores it, a second after the roles. */
function grant(a: TestApp, email: string): void {
  putGrant(a.deps.db, email, 'root@ops.test', a.clock.now());
  a.clock.advance(1);
}

async function adminLogin(a: TestApp, address: string, password: string, client: Client = a.client(), extra: Record<string, string> = {}): Promise<{ res: Response; body: string; client: Client }> {
  const res = await client.submit('/admin/login', '/admin/login', { address, password, ...extra });
  return { res, body: await res.text(), client };
}

/** Signed in as admin with the mailbox password (the address must be released). */
async function mailboxAdmin(a: TestApp, address: string, password = seedPassword(address)): Promise<Client> {
  const r = await adminLogin(a, address, password);
  assert.equal(r.res.status, 303, `${address}: ${r.body.slice(0, 200)}`);
  return r.client;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function stateOf(page: string, email: string): string | null {
  return new RegExp(`data-state="([a-z_]+)" data-testid="mailbox-signin-state-${esc(email)}"`).exec(page)?.[1] ?? null;
}

function auditOf(a: TestApp, action: string): Array<{ actor: string; role: string; target: string; outcome: string; detail: string | null }> {
  return a.deps.db.prepare('SELECT actor, role, target, outcome, detail FROM audit WHERE action = ? ORDER BY id').all(action) as never;
}

function count(a: TestApp, sql: string, ...args: string[]): number {
  return (a.deps.db.prepare(sql).get(...args) as { n: number }).n;
}

function adminSessions(a: TestApp, email: string): Array<{ kind: string; admin_email: string; mailbox: string | null; data: string }> {
  return a.deps.db.prepare("SELECT kind, admin_email, mailbox, data FROM sessions WHERE kind = 'admin' AND admin_email = ?").all(email) as never;
}

/** A session begun with the mailbox password, written as the sign-in writes it (for a restart with other settings). */
function plantedMailboxSession(a: TestApp, email: string): Client {
  const store = new SessionStore(a.deps.db, a.config);
  const { id } = store.create('admin', a.clock.now(), { adminEmail: email, mailbox: email, data: { via: 'mailbox' } });
  const c = a.client();
  c.cookies.set(SESSION_COOKIE, id);
  return c;
}

/* ------------------------------------------------------------------ releasing */

test('v0.3 releasing: /admin/admins shows each admin address with its state; the dialog says what a release means and offers a new password (default) or keeping it', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin/admins')).text();
  assert.ok(testidsOf(page).includes('mailbox-signin'));
  for (const e of ['root@ops.test', 'anna@alpha.test', 'mia@beta.test']) {
    assert.ok(testidsOf(page).includes(`mailbox-signin-row-${e}`), e);
    assert.equal(stateOf(page, e), 'not_released', e);
  }
  assert.match(page, /href="\/admin\/admins\/mailbox-signin\?email=anna%40alpha\.test" data-testid="mailbox-signin-grant-anna@alpha\.test"/);
  const res = await root.get('/admin/admins/mailbox-signin?email=anna%40alpha.test');
  assert.equal(res.status, 200);
  const dialog = await res.text();
  for (const id of ['mailbox-signin-dialog', 'mailbox-signin-form', 'mailbox-signin-mode-new', 'mailbox-signin-mode-keep', 'password-new', 'password-again', 'mailbox-signin-submit', 'mailbox-signin-cancel']) {
    assert.ok(testidsOf(dialog).includes(id), id);
  }
  assert.match(dialog, /value="new" checked data-testid="mailbox-signin-mode-new"/);
  assert.doesNotMatch(dialog, /value="keep" checked/);
  assert.match(dialog, /anna@alpha\.test/);
  // what it means
  assert.match(dialog, /keinen zweiten Faktor/);
  assert.match(dialog, /„Passwort vergessen“/);
  assert.match(dialog, /Zweitadresse/);
  assert.match(dialog, /neue Rolle/);
  // an address without a role has no dialog
  assert.equal((await root.get('/admin/admins/mailbox-signin?email=carl%40alpha.test')).status, 404);
});

test('v0.3 releasing exists only while the switch is on: without it and without a stored release no section; the dialog and the release answer 404 without a worker call; taking back nothing answers 404', async () => {
  const a = await app({});
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin/admins')).text();
  assert.ok(!testidsOf(page).includes('mailbox-signin'));
  assert.ok(!testidsOf(page).includes('mailbox-signin-off'));
  assert.equal((await root.get('/admin/admins/mailbox-signin?email=anna%40alpha.test')).status, 404);
  const csrf = await root.csrf('/admin/admins');
  const before = a.fake.calls.length;
  assert.equal((await root.post('/admin/admins/mailbox-signin', { _csrf: csrf, email: 'anna@alpha.test', mode: 'keep' })).status, 404);
  assert.equal(a.fake.calls.length, before);
  // the route to take a release back works with the switch off; here there is none
  const res = await root.post('/admin/admins/mailbox-signin/remove', { _csrf: csrf, email: 'anna@alpha.test' });
  assert.equal(res.status, 404);
  assert.ok(testidsOf(await res.text()).includes('admins-error-not_found'));
  assert.equal(getGrant(a.deps.db, 'anna@alpha.test'), null);
});

test('with the switch off a stored release is still listed, also one whose address has no role any more; it can only be taken back, and the page says why it still counts', async () => {
  const a = await app({});
  grant(a, 'anna@alpha.test');
  grant(a, 'mia@beta.test');
  admins.addServerAdmin(a.deps.db, 'mia@beta.test', 'root@ops.test', a.clock.now()); // her release no longer counts
  a.clock.advance(1);
  putGrant(a.deps.db, 'gone@alpha.test', 'root@ops.test', a.clock.now()); // a release without a role
  a.clock.advance(1);
  const root = await a.signIn('root@ops.test');
  const listed = a.fake.callsOf('mailboxes.list').length;
  let page = await (await root.get('/admin/admins')).text();
  const ids = testidsOf(page);
  assert.ok(ids.includes('mailbox-signin'));
  assert.ok(ids.includes('mailbox-signin-off'));
  assert.match(page, /Die Anmeldung mit dem Postfach-Passwort ist ausgeschaltet\. Eine gespeicherte Freigabe sperrt trotzdem „Passwort vergessen“ und die Zweitadresse des Postfachs, bis sie zurückgenommen ist\./);
  // only the stored releases, never a release link
  assert.deepEqual(ids.filter((id) => /^mailbox-signin-row-/.test(id)), ['mailbox-signin-row-anna@alpha.test', 'mailbox-signin-row-gone@alpha.test', 'mailbox-signin-row-mia@beta.test']);
  assert.equal(stateOf(page, 'anna@alpha.test'), 'released');
  assert.equal(stateOf(page, 'mia@beta.test'), 'stale');
  assert.equal(stateOf(page, 'gone@alpha.test'), 'no_role');
  assert.match(page, /keine Admin-Rolle mehr/);
  assert.ok(!ids.some((id) => id.startsWith('mailbox-signin-grant-')));
  for (const e of ['anna@alpha.test', 'mia@beta.test', 'gone@alpha.test']) assert.ok(ids.includes(`mailbox-signin-remove-${e}`), e);
  assert.equal(a.fake.callsOf('mailboxes.list').length, listed, 'with the switch off the list needs no mailbox list');
  // the release routes stay closed
  assert.equal((await root.get('/admin/admins/mailbox-signin?email=mia%40beta.test')).status, 404);
  // taking back works
  for (const e of ['anna@alpha.test', 'gone@alpha.test', 'mia@beta.test']) {
    const res = await root.submit('/admin/admins', '/admin/admins/mailbox-signin/remove', { email: e });
    assert.equal(res.status, 303, e);
    assert.equal(getGrant(a.deps.db, e), null, e);
  }
  assert.deepEqual(
    auditOf(a, 'admin.mailbox_signin_revoke').map((r) => [r.target, r.outcome, r.detail]),
    [['anna@alpha.test', 'ok', 'manual'], ['gone@alpha.test', 'ok', 'manual'], ['mia@beta.test', 'ok', 'manual']],
  );
  page = await (await root.get('/admin/admins')).text();
  assert.ok(testidsOf(page).includes('flash-mailbox-signin-revoked'));
  assert.ok(!testidsOf(page).includes('mailbox-signin'), 'no release left: no section');
});

test('with the switch on the list also shows a stored release whose address has no role any more, to be taken back', async () => {
  const a = await app();
  putGrant(a.deps.db, 'gone@alpha.test', 'root@ops.test', a.clock.now());
  a.clock.advance(1);
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin/admins')).text();
  const ids = testidsOf(page);
  assert.ok(!ids.includes('mailbox-signin-off'));
  assert.ok(ids.includes('mailbox-signin-row-gone@alpha.test'));
  assert.equal(stateOf(page, 'gone@alpha.test'), 'no_role');
  assert.ok(ids.includes('mailbox-signin-remove-gone@alpha.test'));
  assert.ok(!ids.includes('mailbox-signin-grant-gone@alpha.test'));
  assert.equal(stateOf(page, 'anna@alpha.test'), 'not_released');
  assert.ok(ids.includes('mailbox-signin-grant-anna@alpha.test'));
  assert.equal((await root.submit('/admin/admins', '/admin/admins/mailbox-signin/remove', { email: 'gone@alpha.test' })).status, 303);
  assert.equal(getGrant(a.deps.db, 'gone@alpha.test'), null);
});

test('v0.3 releasing with a new password: the policy first, then the password; links, mailbox sessions and the recovery address go; the release is stored last and audited with the mode', async () => {
  const a = await app();
  const db = a.deps.db;
  setRecoveryContact(db, { mailbox: 'anna@alpha.test', value: 'anna.private@example.test', verifiedAt: a.clock.now(), setBy: 'owner' }, a.clock.now());
  issueLink(db, 'reset', 'anna@alpha.test', 3600, a.clock.now());
  const owner = a.client();
  assert.equal((await owner.submit('/mailbox/login', '/mailbox/login', { address: 'anna@alpha.test', password: seedPassword('anna@alpha.test') })).status, 303);
  const root = await a.signIn('root@ops.test');
  const dialog = '/admin/admins/mailbox-signin?email=anna%40alpha.test';

  const weak = await root.submit(dialog, '/admin/admins/mailbox-signin', { email: 'anna@alpha.test', mode: 'new', password: 'short', password2: 'short' });
  assert.equal(weak.status, 400);
  assert.ok(testidsOf(await weak.text()).includes('password-error-shape'));
  assert.equal(a.fake.calls.filter((c) => c.task === 'mailbox.setPassword').length, 0);
  assert.equal(getGrant(db, 'anna@alpha.test'), null);
  assert.notEqual(getRecoveryContact(db, 'anna@alpha.test'), null);

  const before = a.fake.calls.length;
  const ok = await root.submit(dialog, '/admin/admins/mailbox-signin', { email: 'anna@alpha.test', mode: 'new', password: NEW_PW, password2: NEW_PW });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/admin/admins');
  assert.deepEqual(
    a.fake.calls.slice(before).map((c) => c.task),
    ['mailbox.get', 'mailbox.setPassword'],
  );
  assert.ok(a.fake.passwordOf('anna@alpha.test', NEW_PW));
  assert.notEqual(getGrant(db, 'anna@alpha.test'), null);
  assert.equal(getRecoveryContact(db, 'anna@alpha.test'), null);
  assert.equal(count(a, 'SELECT count(*) AS n FROM links WHERE mailbox = ?', 'anna@alpha.test'), 0);
  assert.equal((await owner.get('/mailbox')).status, 303, 'her mailbox session ended');
  const list = await (await root.get('/admin/admins')).text();
  assert.ok(testidsOf(list).includes('flash-mailbox-signin-granted'));
  assert.equal(stateOf(list, 'anna@alpha.test'), 'released');
  assert.deepEqual(
    auditOf(a, 'admin.mailbox_signin_grant').map((r) => [r.actor, r.target, r.outcome, r.detail]),
    [
      ['root@ops.test', 'anna@alpha.test', 'refused', 'shape'],
      ['root@ops.test', 'anna@alpha.test', 'ok', 'new_password'],
    ],
  );
  // the new password signs her in as admin; it reaches no log line and no audit entry
  await mailboxAdmin(a, 'anna@alpha.test', NEW_PW);
  assert.ok(!a.rawLogs.some((l) => l.includes(NEW_PW)));
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM audit').all()).includes(NEW_PW));
});

test('v0.3 releasing keeps the password when asked; a failure at any step leaves no release', async () => {
  const a = await app();
  const db = a.deps.db;
  admins.addDomainAdmin(db, 'eva@example.test', 'alpha.test', 'root@ops.test', a.clock.now());
  admins.addDomainAdmin(db, 'old@theta.test', 'theta.test', 'root@ops.test', a.clock.now());
  a.clock.advance(1);
  const root = await a.signIn('root@ops.test');
  const post = (email: string, form: Record<string, string> = { mode: 'keep' }) =>
    root.submit(`/admin/admins/mailbox-signin?email=${encodeURIComponent(email)}`, '/admin/admins/mailbox-signin', { email, ...form });

  // keep: no new password, but the rest as always
  setRecoveryContact(db, { mailbox: 'mia@beta.test', value: 'mia.private@example.test', verifiedAt: a.clock.now(), setBy: 'owner' }, a.clock.now());
  const kept = await post('mia@beta.test');
  assert.equal(kept.status, 303);
  assert.equal(a.fake.calls.filter((c) => c.task === 'mailbox.setPassword').length, 0);
  assert.notEqual(getGrant(db, 'mia@beta.test'), null);
  assert.equal(getRecoveryContact(db, 'mia@beta.test'), null);
  assert.equal(auditOf(a, 'admin.mailbox_signin_grant').at(-1)!.detail, 'keep_password');

  // no role: refused before the worker is asked; the dialog has nothing to show (404)
  const csrf = await root.csrf('/admin/admins');
  let before = a.fake.calls.length;
  const noRole = await root.post('/admin/admins/mailbox-signin', { _csrf: csrf, email: 'carl@alpha.test', mode: 'keep' });
  assert.equal(noRole.status, 409);
  assert.ok(testidsOf(await noRole.text()).includes('mailbox-signin-error-no_role'));
  assert.equal(a.fake.calls.length, before);
  // no mailbox on this server, a deactivated one
  for (const [email, code] of [['eva@example.test', 'no_mailbox'], ['old@theta.test', 'deactivated']] as const) {
    const r = await post(email);
    assert.equal(r.status, 409, email);
    assert.ok(testidsOf(await r.text()).includes(`mailbox-signin-error-${code}`), email);
    assert.equal(getGrant(db, email), null, email);
  }
  // the worker fails while setting the password: no release, the recovery address stays
  setRecoveryContact(db, { mailbox: 'anna@alpha.test', value: 'anna.private@example.test', verifiedAt: a.clock.now(), setBy: 'owner' }, a.clock.now());
  a.fake.failNext('mailbox.setPassword', 'unreachable');
  before = a.fake.calls.length;
  const failed = await post('anna@alpha.test', { mode: 'new', password: NEW_PW, password2: NEW_PW });
  assert.equal(failed.status, 503);
  assert.ok(testidsOf(await failed.text()).includes('worker-error-WORKER_UNREACHABLE'));
  assert.equal(getGrant(db, 'anna@alpha.test'), null);
  assert.notEqual(getRecoveryContact(db, 'anna@alpha.test'), null);
  // an unknown mode is no choice
  const odd = await post('anna@alpha.test', { mode: 'whatever' });
  assert.equal(odd.status, 400);
  assert.ok(testidsOf(await odd.text()).includes('mailbox-signin-error-mode'));
  assert.equal(getGrant(db, 'anna@alpha.test'), null);
});

test('v0.3 only a server admin releases: a domain admin cannot release herself or others; nothing reaches the worker', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  assert.equal((await anna.get('/admin/admins/mailbox-signin?email=anna%40alpha.test')).status, 403);
  const csrf = await anna.csrf('/admin');
  const before = a.fake.calls.length;
  for (const email of ['anna@alpha.test', 'mia@beta.test']) {
    assert.equal((await anna.post('/admin/admins/mailbox-signin', { _csrf: csrf, email, mode: 'keep' })).status, 403);
  }
  grant(a, 'mia@beta.test');
  assert.equal((await anna.post('/admin/admins/mailbox-signin/remove', { _csrf: csrf, email: 'mia@beta.test' })).status, 403);
  assert.equal(a.fake.calls.length, before);
  assert.equal(getGrant(a.deps.db, 'anna@alpha.test'), null);
  assert.notEqual(getGrant(a.deps.db, 'mia@beta.test'), null);
});

test('v0.3 the list names each state: released, not released, released but no longer valid, released as bootstrap address, no mailbox on this server', async () => {
  const a = await app();
  const db = a.deps.db;
  admins.addDomainAdmin(db, 'eva@example.test', 'alpha.test', 'root@ops.test', a.clock.now());
  a.clock.advance(1);
  grant(a, 'anna@alpha.test');
  grant(a, 'mia@beta.test');
  // a role newer than mia's release, written without the portal's flow (as after a detour over 0.2.0)
  admins.addDomainAdmin(db, 'mia@beta.test', 'gamma.test', 'root@ops.test', a.clock.now());
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin/admins')).text();
  assert.equal(stateOf(page, 'anna@alpha.test'), 'released');
  assert.equal(stateOf(page, 'mia@beta.test'), 'stale');
  assert.equal(stateOf(page, 'root@ops.test'), 'not_released');
  assert.equal(stateOf(page, 'eva@example.test'), 'no_mailbox');
  assert.ok(testidsOf(page).includes('mailbox-signin-remove-anna@alpha.test'));
  assert.ok(testidsOf(page).includes('mailbox-signin-grant-mia@beta.test'), 'released anew');
  assert.ok(testidsOf(page).includes('mailbox-signin-remove-mia@beta.test'));
  assert.ok(!testidsOf(page).includes('mailbox-signin-grant-eva@example.test'));

  const b = await app(MAILBOX_ONLY);
  grant(b, 'anna@alpha.test');
  const rootB = await mailboxAdmin(b, 'root@ops.test');
  const pageB = await (await rootB.get('/admin/admins')).text();
  assert.equal(stateOf(pageB, 'root@ops.test'), 'bootstrap');
  assert.ok(!testidsOf(pageB).includes('mailbox-signin-grant-root@ops.test'));
  assert.ok(!testidsOf(pageB).includes('mailbox-signin-remove-root@ops.test'));
  assert.equal(stateOf(pageB, 'anna@alpha.test'), 'released');
});

test('v0.3 a new role deletes the release and says so; removing the last role deletes it too, removing another one does not', async () => {
  const a = await app();
  grant(a, 'anna@alpha.test');
  grant(a, 'mia@beta.test');
  const root = await a.signIn('root@ops.test');
  const added = await root.submit('/admin/admins', '/admin/admins/domain', { email: 'anna@alpha.test', domain: 'beta.test' });
  assert.equal(added.status, 303);
  assert.equal(getGrant(a.deps.db, 'anna@alpha.test'), null);
  const page = await (await root.get('/admin/admins')).text();
  assert.match(page, /data-testid="flash-admin-added"><p>anna@alpha\.test ist jetzt Domain-Admin beta\.test\. Ihre Freigabe der Anmeldung mit dem Postfach-Passwort ist damit entfallen/);
  assert.deepEqual(auditOf(a, 'admin.mailbox_signin_revoke').map((r) => [r.actor, r.target, r.detail]), [['root@ops.test', 'anna@alpha.test', 'role_added']]);

  // anna again, with two roles now: removing one keeps the release
  grant(a, 'anna@alpha.test');
  assert.equal((await root.submit('/admin/admins', '/admin/admins/domain/remove', { email: 'anna@alpha.test', domain: 'beta.test' })).status, 303);
  assert.notEqual(getGrant(a.deps.db, 'anna@alpha.test'), null);
  // mia's last role
  assert.equal((await root.submit('/admin/admins', '/admin/admins/domain/remove', { email: 'mia@beta.test', domain: 'beta.test' })).status, 303);
  assert.equal(getGrant(a.deps.db, 'mia@beta.test'), null);
  assert.deepEqual({ ...auditOf(a, 'admin.mailbox_signin_revoke').at(-1) }, { actor: 'root@ops.test', role: 'server_admin', target: 'mia@beta.test', outcome: 'ok', detail: 'role_removed' });
});

test('v0.3 taking a release back ends the sessions begun with the mailbox password, and is audited', async () => {
  const a = await app();
  grant(a, 'anna@alpha.test');
  const anna = await mailboxAdmin(a, 'anna@alpha.test');
  assert.equal((await anna.get('/admin')).status, 200);
  const root = await a.signIn('root@ops.test');
  const r = await root.submit('/admin/admins', '/admin/admins/mailbox-signin/remove', { email: 'anna@alpha.test' });
  assert.equal(r.status, 303);
  assert.ok(testidsOf(await (await root.get('/admin/admins')).text()).includes('flash-mailbox-signin-revoked'));
  assert.equal(getGrant(a.deps.db, 'anna@alpha.test'), null);
  assert.equal(adminSessions(a, 'anna@alpha.test').length, 0);
  const next = await anna.get('/admin');
  assert.equal(next.status, 303);
  assert.match(next.headers.get('location') ?? '', /^\/admin\/login/);
  assert.deepEqual(auditOf(a, 'admin.mailbox_signin_revoke').map((x) => [x.target, x.outcome, x.detail]), [['anna@alpha.test', 'ok', 'manual']]);
  // nothing to take back
  const again = await root.submit('/admin/admins', '/admin/admins/mailbox-signin/remove', { email: 'anna@alpha.test' });
  assert.equal(again.status, 404);
});

/* ------------------------------------------------------------------ signing in */

test('v0.3 signing in: a released address gets an admin session begun by mailbox, with its address in the mailbox column; it goes to next; sign-out ends it in the portal and goes to /', async () => {
  const a = await app();
  grant(a, 'anna@alpha.test');
  const r = await adminLogin(a, 'Anna@Alpha.Test', seedPassword('anna@alpha.test'), a.client(), { next: '/admin/domains' });
  assert.equal(r.res.status, 303);
  assert.equal(r.res.headers.get('location'), '/admin/domains');
  const rows = adminSessions(a, 'anna@alpha.test');
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.mailbox, 'anna@alpha.test');
  assert.equal(JSON.parse(rows[0]!.data).via, 'mailbox');
  assert.equal((await r.client.get('/admin/domains')).status, 200);
  const signin = auditOf(a, 'admin.signin').at(-1)!;
  assert.deepEqual([signin.actor, signin.role, signin.outcome, signin.detail], ['anna@alpha.test', 'domain_admin', 'ok', 'mailbox']);
  const csrf = await r.client.csrf('/admin');
  const before = a.stack.requests.length;
  const out = await r.client.post('/admin/logout', { _csrf: csrf });
  assert.equal(out.status, 303);
  assert.equal(out.headers.get('location'), '/');
  assert.equal(a.stack.requests.length, before, 'no request to the sign-in service');
  assert.equal(adminSessions(a, 'anna@alpha.test').length, 0);
});

test('v0.3 password right, but no role or not released: the no-access page and no session; the second says a server admin has to release this way', async () => {
  const a = await app();
  const noRole = await adminLogin(a, 'carl@alpha.test', seedPassword('carl@alpha.test'));
  assert.equal(noRole.res.status, 403);
  assert.ok(testidsOf(noRole.body).includes('no-access'));
  assert.ok(testidsOf(noRole.body).includes('no-access-no-role'));
  assert.match(noRole.body, /carl@alpha\.test/);
  const notReleased = await adminLogin(a, 'anna@alpha.test', seedPassword('anna@alpha.test'));
  assert.equal(notReleased.res.status, 403);
  assert.ok(testidsOf(notReleased.body).includes('no-access-not-released'));
  assert.match(notReleased.body, /Server-Admin/);
  assert.equal(count(a, "SELECT count(*) AS n FROM sessions WHERE kind = 'admin'"), 0);
  assert.equal((await notReleased.client.get('/admin')).status, 303);
  assert.deepEqual(
    auditOf(a, 'admin.signin').map((x) => [x.target, x.outcome, x.detail]),
    [
      ['carl@alpha.test', 'refused', 'mailbox:no_role'],
      ['anna@alpha.test', 'refused', 'mailbox:not_released'],
    ],
  );
});

test('one answer and one time for every failure: wrong password, unknown address, deactivated mailbox, over the limit', async () => {
  const a = await app(SWITCH, {});
  admins.addDomainAdmin(a.deps.db, 'old@theta.test', 'theta.test', 'root@ops.test', a.clock.now());
  a.clock.advance(1);
  for (const e of ['anna@alpha.test', 'mia@beta.test', 'old@theta.test']) grant(a, e);
  const min = a.config.loginMinResponseMs;
  const shape = (body: string) => body.replace(/name="_csrf" value="[^"]+"/g, '').replace(/nonce="[^"]+"/g, '').replace(/nonce-[A-Za-z0-9+/=_-]+/g, '');
  const attempt = async (address: string, password: string) => {
    const c = a.client();
    const token = await c.csrf('/admin/login');
    const started = Date.now();
    const res = await c.post('/admin/login', { _csrf: token, address, password });
    const ms = Date.now() - started;
    return { status: res.status, body: shape(await res.text()), ms };
  };
  for (let i = 0; i < 5; i++) await attempt('mia@beta.test', 'not her password at all');
  const cases = [
    await attempt('anna@alpha.test', 'not her password at all'),
    await attempt('nobody@alpha.test', 'any password at all 1'),
    await attempt('old@theta.test', seedPassword('old@theta.test')),
    await attempt('mia@beta.test', seedPassword('mia@beta.test')),
  ];
  for (const c of cases) {
    assert.equal(c.status, 401);
    assert.equal(c.body, cases[0]!.body);
    assert.ok(c.ms >= min - 2, `${c.ms} ms`);
  }
  assert.ok(testidsOf(cases[0]!.body).includes('admin-login-failed'));
  assert.ok(testidsOf(cases[0]!.body).includes('admin-login-form'), 'the form again');
  assert.equal(count(a, "SELECT count(*) AS n FROM sessions WHERE kind = 'admin'"), 0);
  const details = auditOf(a, 'admin.signin').map((x) => `${x.outcome} ${x.detail}`);
  assert.deepEqual(details.slice(-4), ['failed mailbox:password', 'failed mailbox:password', 'failed mailbox:password', 'refused mailbox:limit_address']);
});

test('v0.3 the counters are shared: five wrong passwords at /mailbox/login close /admin/login for the address, and the other way round', async () => {
  const a = await app();
  grant(a, 'anna@alpha.test');
  grant(a, 'mia@beta.test');
  for (let i = 0; i < 5; i++) {
    const r = await a.client().submit('/mailbox/login', '/mailbox/login', { address: 'anna@alpha.test', password: `wrong password number ${i}` });
    assert.equal(r.status, 401);
  }
  const closed = await adminLogin(a, 'anna@alpha.test', seedPassword('anna@alpha.test'));
  assert.equal(closed.res.status, 401);
  assert.ok(testidsOf(closed.body).includes('admin-login-failed'));
  a.clock.advance(a.config.rlPasswordWindowSeconds + 1);
  await mailboxAdmin(a, 'anna@alpha.test');

  for (let i = 0; i < 5; i++) assert.equal((await adminLogin(a, 'mia@beta.test', `wrong password number ${i}`)).res.status, 401);
  const r = await a.client().submit('/mailbox/login', '/mailbox/login', { address: 'mia@beta.test', password: seedPassword('mia@beta.test') });
  assert.equal(r.status, 401);
  assert.ok(testidsOf(await r.text()).includes('login-failed'));
});

test('v0.3 CSRF: a POST to /admin/login without the page\'s token is refused and reaches no worker', async () => {
  const a = await app();
  grant(a, 'anna@alpha.test');
  const c = a.client();
  await c.get('/admin/login');
  const before = a.fake.calls.length;
  const r = await c.post('/admin/login', { address: 'anna@alpha.test', password: seedPassword('anna@alpha.test') });
  assert.equal(r.status, 403);
  assert.ok(testidsOf(await r.text()).includes('error-csrf'));
  assert.equal(a.fake.calls.length, before);
  // a token of another session does not count either
  const other = a.client();
  const token = await other.csrf('/admin/login');
  const r2 = await c.post('/admin/login', { _csrf: token, address: 'anna@alpha.test', password: seedPassword('anna@alpha.test') });
  assert.equal(r2.status, 403);
  assert.equal(a.fake.calls.length, before);
});

/* ------------------------------------------------------------------ the attacks */

test('a domain admin sets a password, the address becomes server admin: without a release no rights', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const set = await anna.submit('/admin/domains/alpha.test/mailboxes/carl@alpha.test', '/admin/domains/alpha.test/mailboxes/carl@alpha.test/password', { password: NEW_PW, password2: NEW_PW });
  assert.equal(set.status, 303);
  const root = await a.signIn('root@ops.test');
  assert.equal((await root.submit('/admin/admins', '/admin/admins/server', { email: 'carl@alpha.test' })).status, 303);
  const r = await adminLogin(a, 'carl@alpha.test', NEW_PW);
  assert.equal(r.res.status, 403);
  assert.ok(testidsOf(r.body).includes('no-access-not-released'));
  assert.equal(adminSessions(a, 'carl@alpha.test').length, 0);
  assert.equal((await r.client.get('/admin/admins')).status, 303);
});

test('a released domain admin becomes server admin: the old release no longer counts, her session ends', async () => {
  const a = await app();
  grant(a, 'anna@alpha.test');
  const anna = await mailboxAdmin(a, 'anna@alpha.test');
  // the role written without the portal's flow, which would have deleted the release
  admins.addServerAdmin(a.deps.db, 'anna@alpha.test', 'root@ops.test', a.clock.now());
  assert.notEqual(getGrant(a.deps.db, 'anna@alpha.test'), null);
  const next = await anna.get('/admin/admins');
  assert.equal(next.status, 303);
  assert.match(next.headers.get('location') ?? '', /^\/admin\/login/);
  assert.equal(adminSessions(a, 'anna@alpha.test').length, 0);
  const again = await adminLogin(a, 'anna@alpha.test', seedPassword('anna@alpha.test'));
  assert.equal(again.res.status, 403);
  assert.ok(testidsOf(again.body).includes('no-access-not-released'));
  // through the portal's flow, the release is deleted outright
  const b = await app();
  grant(b, 'mia@beta.test');
  const root = await b.signIn('root@ops.test');
  assert.equal((await root.submit('/admin/admins', '/admin/admins/server', { email: 'mia@beta.test' })).status, 303);
  assert.equal(getGrant(b.deps.db, 'mia@beta.test'), null);
});

test('a released server admin\'s recovery address lies in a domain admin\'s domain: "forgot password" sends nothing, and no recovery address can be set again', async () => {
  const a = await app();
  const db = a.deps.db;
  setRecoveryContact(db, { mailbox: 'root@ops.test', value: 'dora@alpha.test', verifiedAt: a.clock.now(), setBy: 'owner' }, a.clock.now());
  const root = await a.signIn('root@ops.test');
  const r = await root.submit('/admin/admins/mailbox-signin?email=root%40ops.test', '/admin/admins/mailbox-signin', { email: 'root@ops.test', mode: 'keep' });
  assert.equal(r.status, 303);
  assert.equal(getRecoveryContact(db, 'root@ops.test'), null, 'gone since the release');
  // the address comes back by another way (say a detour over 0.2.0); the rule still holds
  setRecoveryContact(db, { mailbox: 'root@ops.test', value: 'dora@alpha.test', verifiedAt: a.clock.now(), setBy: 'owner' }, a.clock.now());
  const anna = await a.signIn('anna@alpha.test');
  assert.equal((await anna.submit('/admin/domains/alpha.test/mailboxes/dora@alpha.test', '/admin/domains/alpha.test/mailboxes/dora@alpha.test/password', { password: NEW_PW, password2: NEW_PW })).status, 303);
  a.mailer.clear();
  const forgot = await a.client().submit('/forgot', '/forgot', { address: 'root@ops.test' });
  assert.equal(forgot.status, 200);
  assert.ok(testidsOf(await forgot.text()).includes('forgot-sent'), 'the same public answer');
  await a.idle();
  assert.equal(a.mailer.to('dora@alpha.test').length, 0);
  assert.equal(count(a, "SELECT count(*) AS n FROM links WHERE mailbox = 'root@ops.test'"), 0);
  const req = auditOf(a, 'mailbox.reset_request').at(-1)!;
  assert.deepEqual([req.target, req.outcome, req.detail], ['root@ops.test', 'not_sent', 'blocked']);

  // the owner: no form for it, the POST refused; the password still changes
  db.prepare("DELETE FROM recovery_contacts WHERE mailbox = 'root@ops.test'").run();
  const owner = a.client();
  assert.equal((await owner.submit('/mailbox/login', '/mailbox/login', { address: 'root@ops.test', password: seedPassword('root@ops.test') })).status, 303);
  const page = await (await owner.get('/mailbox')).text();
  assert.ok(testidsOf(page).includes('recovery-blocked'));
  assert.ok(!testidsOf(page).includes('recovery-form'));
  assert.ok(testidsOf(page).includes('password-form') || /action="\/mailbox\/password"/.test(page));
  const csrf = await owner.csrf('/mailbox');
  const refused = await owner.post('/mailbox/recovery', { _csrf: csrf, address: 'dora@alpha.test' });
  assert.equal(refused.status, 409);
  assert.ok(testidsOf(await refused.text()).includes('recovery-error-blocked'));
  assert.equal(count(a, "SELECT count(*) AS n FROM links WHERE mailbox = 'root@ops.test'"), 0);
  const changed = await owner.post('/mailbox/password', { _csrf: csrf, current: seedPassword('root@ops.test'), password: NEW_PW, password2: NEW_PW });
  assert.ok(changed.status === 303 || changed.status === 200, `password change: ${changed.status}`);
  assert.ok(a.fake.passwordOf('root@ops.test', NEW_PW));

  // a server admin: no form on the mailbox page, the POST refused
  const detail = await (await root.get('/admin/domains/ops.test/mailboxes/root@ops.test')).text();
  assert.ok(testidsOf(detail).includes('admin-recovery-blocked'));
  assert.ok(!testidsOf(detail).includes('admin-recovery-form'));
  const set = await root.submit('/admin/domains/ops.test/mailboxes/root@ops.test', '/admin/domains/ops.test/mailboxes/root@ops.test/recovery', { address: 'dora@alpha.test' });
  assert.equal(set.status, 409);
  assert.ok(testidsOf(await set.text()).includes('recovery-error-blocked'));
  assert.equal(getRecoveryContact(db, 'root@ops.test'), null);

  // no link sets the password of a released mailbox, so none is offered or made;
  // a server admin sets the password directly
  setRecoveryContact(db, { mailbox: 'root@ops.test', value: 'dora@alpha.test', verifiedAt: a.clock.now(), setBy: 'owner' }, a.clock.now());
  const withContact = await (await root.get('/admin/domains/ops.test/mailboxes/root@ops.test')).text();
  assert.ok(!testidsOf(withContact).includes('link-send'));
  assert.ok(!testidsOf(withContact).includes('admin-link-form'));
  assert.ok(testidsOf(withContact).includes('admin-link-blocked'));
  assert.ok(testidsOf(withContact).includes('admin-password-form'), 'the direct way stays');
  a.mailer.clear();
  const link = await root.submit('/admin/domains/ops.test/mailboxes/root@ops.test', '/admin/domains/ops.test/mailboxes/root@ops.test/link', { send: 'on' });
  assert.equal(link.status, 409);
  const linkBody = await link.text();
  assert.ok(testidsOf(linkBody).includes('link-error-blocked'));
  assert.ok(!testidsOf(linkBody).includes('admin-link'));
  assert.equal(count(a, "SELECT count(*) AS n FROM links WHERE mailbox = 'root@ops.test'"), 0);
  await a.idle();
  assert.equal(a.mailer.to('dora@alpha.test').length, 0);
  const made = auditOf(a, 'mailbox.link_create').at(-1)!;
  assert.deepEqual([made.outcome, made.detail], ['refused', 'blocked']);
});

test('attack: a release does not survive the way back to 0.2.0; what 0.2.0 let happen meanwhile gives no admin session', async () => {
  const a = await app();
  const db = a.deps.db;
  grant(a, 'root@ops.test');
  const before = await mailboxAdmin(a, 'root@ops.test');
  assert.equal((await before.get('/admin')).status, 200);
  // the operator returns to 0.2.0: the command deletes the releases and those sessions
  const report = stepBackToV2(db);
  assert.deepEqual(report.removed, { mailbox_signin_grants: 1, mailbox_admin_sessions: 1 });
  assert.equal(getGrant(db, 'root@ops.test'), null);
  assert.equal(adminSessions(a, 'root@ops.test').filter((r) => r.mailbox !== null).length, 0);
  // under 0.2.0 (no block): the owner sets a recovery address in mia's domain; mia sets its
  // password, asks "forgot password" for root and sets root's password with the link
  setRecoveryContact(db, { mailbox: 'root@ops.test', value: 'rita@beta.test', verifiedAt: a.clock.now(), setBy: 'owner' }, a.clock.now());
  const known = 'chosen by the domain admin 2026';
  a.fake.mailbox('root@ops.test')!.passwordHash = hashPassword(known);
  a.clock.advance(1);
  // back on 0.3.0
  migrate(db);
  const r = await adminLogin(a, 'root@ops.test', known);
  assert.equal(r.res.status, 403);
  assert.ok(testidsOf(r.body).includes('no-access-not-released'));
  assert.equal(adminSessions(a, 'root@ops.test').filter((s) => s.mailbox !== null).length, 0, 'no session begun with the mailbox password');
  assert.equal((await before.get('/admin')).status === 200, false, 'the session from before the way back is gone');
  const page = await (await (await a.signIn('root@ops.test')).get('/admin/admins')).text();
  assert.equal(stateOf(page, 'root@ops.test'), 'not_released');
});

test('attack: a link to set the password, issued before the release was stored, sets no password after it', async () => {
  const a = await app();
  const db = a.deps.db;
  // in flight: issued while the release is being given (the dialog revokes the links it sees)
  const reset = issueLink(db, 'reset', 'anna@alpha.test', 3600, a.clock.now());
  const adminSet = issueLink(db, 'admin_set', 'anna@alpha.test', 3600, a.clock.now());
  grant(a, 'anna@alpha.test');
  for (const token of [reset, adminSet]) {
    const page = await a.client().get(`/reset/${token}`);
    assert.equal(page.status, 410, 'the page of a link that is no longer valid');
    assert.ok(testidsOf(await page.text()).includes('link-invalid'));
    // the form is not offered; a POST made anyway (with a token from another page) gets the same page
    const c = a.client();
    const csrf = await c.csrf('/forgot');
    const post = await c.post(`/reset/${token}`, { _csrf: csrf, password: NEW_PW, password2: NEW_PW });
    assert.equal(post.status, 410);
    assert.ok(testidsOf(await post.text()).includes('link-invalid'));
  }
  assert.ok(a.fake.passwordOf('anna@alpha.test', seedPassword('anna@alpha.test')), 'the password is unchanged');
  assert.equal(a.fake.callsOf('mailbox.setPassword').length, 0);
  const refused = auditOf(a, 'mailbox.password_reset');
  assert.deepEqual(refused.map((e) => [e.target, e.outcome, e.detail]), [
    ['anna@alpha.test', 'refused', 'blocked'],
    ['anna@alpha.test', 'refused', 'blocked'],
  ]);
  // the links are used up: taking the release back does not bring them back
  removeGrant(db, 'anna@alpha.test');
  const c = a.client();
  const csrf = await c.csrf('/forgot');
  assert.equal((await c.post(`/reset/${reset}`, { _csrf: csrf, password: NEW_PW, password2: NEW_PW })).status, 410);
  assert.ok(a.fake.passwordOf('anna@alpha.test', seedPassword('anna@alpha.test')));
});

for (const [mode, env] of [
  ['stack', { BOOTSTRAP_SERVER_ADMINS: 'root@ops.test,boss@alpha.test' }],
  ['stack with the switch', { ...SWITCH, BOOTSTRAP_SERVER_ADMINS: 'root@ops.test,boss@alpha.test' }],
  ['mailbox only', { ...MAILBOX_ONLY, BOOTSTRAP_SERVER_ADMINS: 'root@ops.test,boss@alpha.test' }],
] as Array<[string, Record<string, string>]>) {
  test(`${mode}: a bootstrap address removed from the server admins is still out of a domain admin's reach`, async () => {
    const a = await app(env);
    const db = a.deps.db;
    admins.addServerAdmin(db, 'boss@alpha.test', 'bootstrap', a.clock.now());
    admins.removeServerAdmin(db, 'boss@alpha.test');
    let anna: Client;
    if (env.ADMIN_SIGNIN === 'off') {
      grant(a, 'anna@alpha.test');
      anna = await mailboxAdmin(a, 'anna@alpha.test');
    } else {
      anna = await a.signIn('anna@alpha.test');
    }
    const list = await (await anna.get('/admin/domains/alpha.test/mailboxes')).text();
    assert.ok(testidsOf(list).includes('badge-protected-boss@alpha.test'));
    const csrf = await anna.csrf('/admin');
    const writes = a.fake.writeCalls().length;
    const base = '/admin/domains/alpha.test/mailboxes/boss@alpha.test';
    for (const action of ['password', 'link', 'recovery', 'quota', 'quota/remove', 'deactivate', 'delete', 'receive', 'send-only']) {
      const r = await anna.post(`${base}/${action}`, { _csrf: csrf, password: NEW_PW, password2: NEW_PW, address: 'x@example.test', confirm: 'boss@alpha.test', size: '1', unit: 'GB' });
      assert.equal(r.status, 403, action);
      await r.text();
    }
    const alias = await anna.post('/admin/domains/alpha.test/aliases/add', { _csrf: csrf, local: 'boss', target: 'x@example.test' });
    assert.equal(alias.status, 403, 'alias');
    assert.equal(a.fake.writeCalls().length, writes);
    assert.equal(getRecoveryContact(db, 'boss@alpha.test'), null);
    assert.equal(count(a, "SELECT count(*) AS n FROM links WHERE mailbox = 'boss@alpha.test'"), 0);
  });
}

test('an alias login name gets no rights, released or not', async () => {
  const a = await app();
  admins.addDomainAdmin(a.deps.db, 'info@iota.test', 'iota.test', 'root@ops.test', a.clock.now());
  a.clock.advance(1);
  const root = await a.signIn('root@ops.test');
  const r = await root.submit('/admin/admins/mailbox-signin?email=info%40iota.test', '/admin/admins/mailbox-signin', { email: 'info@iota.test', mode: 'keep' });
  assert.equal(r.status, 409);
  assert.ok(testidsOf(await r.text()).includes('mailbox-signin-error-no_mailbox'));
  assert.equal(getGrant(a.deps.db, 'info@iota.test'), null);
  // even with a release row written by hand: the worker checks against the mailbox line
  grant(a, 'info@iota.test');
  for (const pw of [seedPassword('ida@iota.test'), seedPassword('frida@iota.test')]) {
    const login = await adminLogin(a, 'info@iota.test', pw);
    assert.equal(login.res.status, 401);
    assert.ok(testidsOf(login.body).includes('admin-login-failed'));
  }
  assert.equal(adminSessions(a, 'info@iota.test').length, 0);
});

test('after a password change the admin session is gone; deactivating and deleting the mailbox end it too', async () => {
  const a = await app();
  grant(a, 'anna@alpha.test');
  const ended = async (c: Client, why: string) => {
    const r = await c.get('/admin');
    assert.equal(r.status, 303, why);
    assert.match(r.headers.get('location') ?? '', /^\/admin\/login/, why);
  };
  // her own change at /mailbox
  let admin = await mailboxAdmin(a, 'anna@alpha.test');
  const owner = a.client();
  assert.equal((await owner.submit('/mailbox/login', '/mailbox/login', { address: 'anna@alpha.test', password: seedPassword('anna@alpha.test') })).status, 303);
  const csrf = await owner.csrf('/mailbox');
  const changed = await owner.post('/mailbox/password', { _csrf: csrf, current: seedPassword('anna@alpha.test'), password: NEW_PW, password2: NEW_PW });
  assert.ok(changed.status < 400, `change: ${changed.status}`);
  await ended(admin, 'own change');
  // a server admin sets it
  admin = await mailboxAdmin(a, 'anna@alpha.test', NEW_PW);
  const root = await a.signIn('root@ops.test');
  const other = `${NEW_PW} again`;
  assert.equal((await root.submit('/admin/domains/alpha.test/mailboxes/anna@alpha.test', '/admin/domains/alpha.test/mailboxes/anna@alpha.test/password', { password: other, password2: other })).status, 303);
  await ended(admin, 'set by a server admin');
  // deactivated
  admin = await mailboxAdmin(a, 'anna@alpha.test', other);
  assert.equal((await root.submit('/admin/domains/alpha.test/mailboxes/anna@alpha.test/deactivate', '/admin/domains/alpha.test/mailboxes/anna@alpha.test/deactivate', {})).status, 303);
  await ended(admin, 'deactivated');
  assert.equal((await root.submit('/admin/domains/alpha.test/mailboxes/anna@alpha.test', '/admin/domains/alpha.test/mailboxes/anna@alpha.test/reactivate', {})).status, 303);
  // deleted: the session and the release go
  admin = await mailboxAdmin(a, 'anna@alpha.test', other);
  assert.equal((await root.submit('/admin/domains/alpha.test/mailboxes/anna@alpha.test/delete', '/admin/domains/alpha.test/mailboxes/anna@alpha.test/delete', { confirm: 'anna@alpha.test' })).status, 303);
  await ended(admin, 'deleted');
  assert.equal(getGrant(a.deps.db, 'anna@alpha.test'), null);
});

test('v0.3 a release with the switch off gives nothing: POST /admin/login answers 404, and a session begun by mailbox ends', async () => {
  const a = await app({});
  grant(a, 'anna@alpha.test');
  const c = a.client();
  const token = await c.csrf('/forgot');
  const before = a.fake.calls.length;
  const r = await c.post('/admin/login', { _csrf: token, address: 'anna@alpha.test', password: seedPassword('anna@alpha.test') });
  assert.equal(r.status, 404);
  assert.equal(a.fake.calls.length, before);
  const planted = plantedMailboxSession(a, 'anna@alpha.test');
  const next = await planted.get('/admin');
  assert.equal(next.status, 303);
  assert.match(next.headers.get('location') ?? '', /^\/admin\/login/);
  assert.equal(adminSessions(a, 'anna@alpha.test').length, 0);
});

test('v0.3 switching the sign-in service on ends the bootstrap release: no sign-in with the mailbox password, and a session begun so ends', async () => {
  const a = await app({ ...SWITCH, BOOTSTRAP_SERVER_ADMINS: 'root@ops.test' });
  const r = await adminLogin(a, 'root@ops.test', seedPassword('root@ops.test'));
  assert.equal(r.res.status, 403);
  assert.ok(testidsOf(r.body).includes('no-access-not-released'));
  const planted = plantedMailboxSession(a, 'root@ops.test');
  assert.equal((await planted.get('/admin')).status, 303);
  assert.equal(adminSessions(a, 'root@ops.test').length, 0);
});

test('v0.3 only the mailbox password (ADMIN_SIGNIN=off): the bootstrap address signs in; "forgot password" sends it nothing; its owner sees why there is no recovery address', async () => {
  const a = await app(MAILBOX_ONLY);
  setRecoveryContact(a.deps.db, { mailbox: 'root@ops.test', value: 'root.private@example.test', verifiedAt: a.clock.now(), setBy: 'owner' }, a.clock.now());
  const root = await mailboxAdmin(a, 'root@ops.test');
  assert.equal((await root.get('/admin/admins')).status, 200);
  assert.equal(auditOf(a, 'admin.signin').at(-1)!.detail, 'mailbox');
  await a.client().submit('/forgot', '/forgot', { address: 'root@ops.test' });
  await a.idle();
  assert.equal(a.mailer.to('root.private@example.test').length, 0);
  assert.equal(auditOf(a, 'mailbox.reset_request').at(-1)!.detail, 'blocked');
  const owner = a.client();
  assert.equal((await owner.submit('/mailbox/login', '/mailbox/login', { address: 'root@ops.test', password: seedPassword('root@ops.test') })).status, 303);
  assert.ok(testidsOf(await (await owner.get('/mailbox')).text()).includes('recovery-blocked'));
  // an admin address that is not in the list needs a release like anywhere else
  const anna = await adminLogin(a, 'anna@alpha.test', seedPassword('anna@alpha.test'));
  assert.equal(anna.res.status, 403);
  assert.ok(testidsOf(anna.body).includes('no-access-not-released'));
});

/* ------------------------------------------------------------------ the invitation */

test('v0.3 the invitation mail names the ways that work for the address', async () => {
  const text = async (a: TestApp, root: Client, email: string, domain = 'alpha.test') => {
    a.mailer.clear();
    assert.equal((await root.submit('/admin/admins', '/admin/admins/domain', { email, domain, invite: 'on' })).status, 303);
    await a.idle();
    const mail = a.mailer.to(email).at(-1);
    assert.ok(mail, `a mail to ${email}`);
    return mail.text;
  };
  // stack, nothing else: as in 0.2.0
  const stack = await app({});
  const t1 = await text(stack, await stack.signIn('root@ops.test'), 'eva@example.test');
  assert.match(t1, /Melde dich mit genau dieser Adresse \(eva@example\.test\) beim Anmeldedienst an\. Hast du dort noch kein Konto, legst du es bei der Anmeldung an\./);
  assert.doesNotMatch(t1, /Postfach-Passwort|Passwort deines Postfachs/);
  // with the switch: the service, and the mailbox way once released
  const sw = await app();
  const t2 = await text(sw, await sw.signIn('root@ops.test'), 'carl@alpha.test');
  assert.match(t2, /beim Anmeldedienst an/);
  assert.match(t2, /Mit dem Passwort deines Postfachs geht es, sobald ein Server-Admin das für deine Adresse freigibt\./);
  // mailbox only: a bootstrap address can sign in at once, any other one after its release
  const mo = await app({ ...MAILBOX_ONLY, BOOTSTRAP_SERVER_ADMINS: 'root@ops.test,boss@alpha.test' });
  const rootMo = await mailboxAdmin(mo, 'root@ops.test');
  const t3 = await text(mo, rootMo, 'carl@alpha.test');
  assert.doesNotMatch(t3, /Anmeldedienst/);
  assert.match(t3, /Anmelden kannst du dich mit der Adresse carl@alpha\.test und dem Passwort deines Postfachs, sobald ein Server-Admin das für deine Adresse freigibt\./);
  const t4 = await text(mo, rootMo, 'boss@alpha.test');
  assert.match(t4, /Melde dich mit der Adresse boss@alpha\.test und dem Passwort deines Postfachs an\./);
  assert.match(t4, /Sign in with the address boss@alpha\.test and the password of your mailbox\./);
});
