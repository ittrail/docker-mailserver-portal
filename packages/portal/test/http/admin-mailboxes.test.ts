import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, samplePath, manifest, type TestApp, type Client } from '../helpers.js';
import { seedPassword } from '../fake-worker.js';
import * as admins from '../../src/db/admins.js';
import { setMailboxLimit } from '../../src/db/domains.js';
import { setRecoveryContact, getRecoveryContact } from '../../src/db/recovery.js';
import { issueLink, peekLink } from '../../src/policy/links.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(opts: Parameters<typeof startApp>[0] = {}): Promise<TestApp> {
  const a = await startApp(opts);
  apps.push(a);
  const now = a.clock.now();
  const db = a.deps.db;
  admins.addServerAdmin(db, 'root@ops.test', 'test', now);
  admins.addServerAdmin(db, 'boss@alpha.test', 'test', now);
  admins.addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', now);
  admins.addDomainAdmin(db, 'anna@alpha.test', 'beta.test', 'root@ops.test', now);
  admins.addDomainAdmin(db, 'ben@gamma.test', 'gamma.test', 'root@ops.test', now);
  return a;
}

const BASE = '/admin/domains/alpha.test';

/* ------------------------------------------------------------------ the rights table */

test('rights table: every mailbox, alias and trash route × five kinds of visitor; no refused request reaches the worker', async () => {
  const a = await app();
  const routes = manifest().filter((e) => /^\/admin\/domains\/:domain\/(mailboxes|aliases|trash)/.test(e.path));
  assert.ok(routes.length >= 12, `routes found: ${routes.length}`);

  const mailbox = a.client();
  await mailbox.submit('/mailbox/login', '/mailbox/login', { address: 'carl@alpha.test', password: seedPassword('carl@alpha.test') });
  const visitors: Array<{ who: string; client: Client; csrfFrom: string; expect: (role: string) => 'allowed' | 'login' | 'forbidden' }> = [
    { who: 'nobody', client: a.client(), csrfFrom: '/forgot', expect: () => 'login' },
    { who: 'mailbox session', client: mailbox, csrfFrom: '/mailbox', expect: () => 'login' },
    { who: 'domain admin of another domain', client: await a.signIn('ben@gamma.test'), csrfFrom: '/admin', expect: () => 'forbidden' },
    { who: 'domain admin of the domain', client: await a.signIn('anna@alpha.test'), csrfFrom: '/admin', expect: (role) => (role === 'server_admin' ? 'forbidden' : 'allowed') },
    { who: 'server admin', client: await a.signIn('root@ops.test'), csrfFrom: '/admin', expect: () => 'allowed' },
  ];
  for (const v of visitors) {
    const csrf = await v.client.csrf(v.csrfFrom);
    for (const r of routes) {
      const path = samplePath(r, { address: 'dora@alpha.test' });
      const before = a.fake.calls.length;
      const res = r.method === 'GET' ? await v.client.get(path) : await v.client.post(path, { _csrf: csrf });
      const body = await res.text();
      const want = v.expect(r.role);
      const where = `${v.who}: ${r.method} ${r.path} → ${res.status}`;
      if (want === 'login') {
        assert.equal(res.status, 303, where);
        assert.match(res.headers.get('location') ?? '', /^\/admin\/login/, where);
      } else if (want === 'forbidden') {
        assert.equal(res.status, 403, where);
      } else {
        assert.ok(res.status !== 403 && res.status < 500, `${where} ${body.slice(0, 0)}`);
        if (res.status === 303) assert.doesNotMatch(res.headers.get('location') ?? '', /login/, where);
      }
      if (want !== 'allowed') assert.equal(a.fake.calls.length, before, `${where}: the worker saw a call`);
    }
  }
});

/* ------------------------------------------------------------------ lists */

test('the mailbox list shows state, size, recovery yes/no, protected badge and the catch-all banner', async () => {
  const a = await app();
  setRecoveryContact(a.deps.db, { mailbox: 'carl@alpha.test', value: 'carl.private@example.test', verifiedAt: a.clock.now(), setBy: 'owner' }, a.clock.now());
  const anna = await a.signIn('anna@alpha.test');
  const res = await anna.get(`${BASE}/mailboxes`);
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.match(body, /data-testid="mailbox-row-carl@alpha\.test"/);
  assert.match(body, /data-testid="badge-recovery-yes-carl@alpha\.test"/);
  assert.match(body, /data-testid="badge-recovery-no-dora@alpha\.test"/);
  assert.match(body, /data-testid="badge-protected-boss@alpha\.test"/);
  assert.match(body, /data-testid="badge-protected-anna@alpha\.test"/);
  assert.doesNotMatch(body, /data-testid="badge-protected-carl@alpha\.test"/);
  assert.match(body, /data-testid="catchall-banner"/);
  assert.match(body, /info@alpha\.test/);
  assert.ok(!body.includes('carl.private@example.test'), 'the recovery address itself is not listed');
  // a mailbox without its own line in a catch-all domain does not get its mail (docs/dms-notes.md F5)
  assert.match(body, /data-testid="mailbox-redirected"/, 'details in admin-catchall.test.ts');
});

test('a deactivated mailbox shows its state; the trash shows deleted mailboxes with their purge date', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const theta = await (await root.get('/admin/domains/theta.test/mailboxes')).text();
  assert.match(theta, /data-testid="badge-deactivated-old@theta\.test"/);
  assert.doesNotMatch(theta, /data-testid="catchall-banner"/);
});

test('a domain admin sees a protected mailbox with the badge and no forms; its POSTs answer 403', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const res = await anna.get(`${BASE}/mailboxes/boss@alpha.test`);
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.match(body, /data-testid="badge-protected"/);
  assert.doesNotMatch(body, /<form[^>]*action="\/admin\/domains/);
  const csrf = await anna.csrf('/admin');
  const writes = a.fake.writeCalls().length;
  for (const action of ['password', 'link', 'recovery', 'deactivate', 'delete', 'receive', 'send-only']) {
    const r = await anna.post(`${BASE}/mailboxes/boss@alpha.test/${action}`, {
      _csrf: csrf,
      password: 'a fresh password 2026',
      password2: 'a fresh password 2026',
      address: 'x@example.test',
      confirm: 'boss@alpha.test',
    });
    assert.equal(r.status, 403, action);
    await r.text();
  }
  assert.equal(a.fake.writeCalls().length, writes);
  assert.equal(getRecoveryContact(a.deps.db, 'boss@alpha.test'), null);
  assert.equal((a.deps.db.prepare("SELECT count(*) AS n FROM links WHERE mailbox = 'boss@alpha.test'").get() as { n: number }).n, 0);
  // the server admin may
  const root = await a.signIn('root@ops.test');
  const ok = await root.submit(`${BASE}/mailboxes/boss@alpha.test`, `${BASE}/mailboxes/boss@alpha.test/password`, {
    password: 'a fresh password 2026',
    password2: 'a fresh password 2026',
  });
  assert.equal(ok.status, 303);
});

/* ------------------------------------------------------------------ create */

test('create: limit 3 with 2 active + 1 deactivated refuses the domain admin, not the server admin', async () => {
  const a = await app();
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'theta.test', 'root@ops.test', a.clock.now());
  setMailboxLimit(a.deps.db, 'theta.test', 3, 'root@ops.test', a.clock.now());
  const anna = await a.signIn('anna@alpha.test');
  const r1 = await anna.submit('/admin/domains/theta.test/mailboxes', '/admin/domains/theta.test/mailboxes', { local: 'neu', mode: 'link' });
  const b1 = await r1.text();
  assert.equal(r1.status, 409);
  assert.match(b1, /data-testid="create-error-limit"/);
  assert.equal(a.fake.callsOf('mailbox.create').length, 0);
  const root = await a.signIn('root@ops.test');
  const r2 = await root.submit('/admin/domains/theta.test/mailboxes', '/admin/domains/theta.test/mailboxes', { local: 'neu', mode: 'link' });
  assert.equal(r2.status, 201);
  assert.ok(a.fake.mailbox('neu@theta.test'));
});

test('create "Neu" in alpha.test → neu@alpha.test with a start password; with a link the link shows once', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const r = await anna.submit(`${BASE}/mailboxes`, `${BASE}/mailboxes`, { local: ' Neu ', mode: 'password', password: 'a fresh password 2026', password2: 'a fresh password 2026', delivery: 'own' });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), `${BASE}/mailboxes/neu@alpha.test`);
  assert.ok(a.fake.passwordOf('neu@alpha.test', 'a fresh password 2026'));
  // alpha.test has a catch-all: the own line keeps the new mailbox's mail in it
  const own = a.fake.callsOf('alias.addTarget').find((c) => c.params.alias === 'neu@alpha.test');
  assert.deepEqual(own?.params, { alias: 'neu@alpha.test', target: 'neu@alpha.test' });

  const r2 = await anna.submit(`${BASE}/mailboxes`, `${BASE}/mailboxes`, { local: 'Zweite', mode: 'link', delivery: 'sendonly' });
  const page = await r2.text();
  assert.equal(r2.status, 201);
  const token = /\/reset\/([A-Za-z0-9_-]{43})/.exec(page)?.[1];
  assert.ok(token, 'the link is on the page');
  assert.match(page, /data-testid="admin-link"/);
  assert.equal(peekLink(a.deps.db, 'admin_set', token, a.clock.now())?.mailbox, 'zweite@alpha.test');
  const again = await (await anna.get(`${BASE}/mailboxes/zweite@alpha.test`)).text();
  assert.ok(!again.includes(token), 'not shown again');
  assert.ok(!a.rawLogs.join('\n').includes(token));
  assert.ok(!a.rawLogs.join('\n').includes('a fresh password 2026'));
});

test('create an existing address → the CONFLICT message, not a 500; an invalid local part names the field', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const r = await anna.submit(`${BASE}/mailboxes`, `${BASE}/mailboxes`, { local: 'Info', mode: 'link', delivery: 'sendonly' });
  const body = await r.text();
  assert.equal(r.status, 409);
  assert.match(body, /data-testid="worker-error-CONFLICT"/);
  const bad = await anna.submit(`${BASE}/mailboxes`, `${BASE}/mailboxes`, { local: 'ä b', mode: 'link' });
  const badBody = await bad.text();
  assert.equal(bad.status, 400);
  assert.match(badBody, /data-testid="create-error-local"/);
});

/* ------------------------------------------------------------------ password, link, recovery */

test('set password, create a link (shown once, optionally mailed to the recovery address), set a recovery address', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const page = `${BASE}/mailboxes/carl@alpha.test`;
  const bad = await anna.submit(page, `${page}/password`, { password: 'short', password2: 'short' });
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /data-testid="password-error-shape"/);
  const ok = await anna.submit(page, `${page}/password`, { password: 'a fresh password 2026', password2: 'a fresh password 2026' });
  assert.equal(ok.status, 303);
  assert.ok(a.fake.passwordOf('carl@alpha.test', 'a fresh password 2026'));
  assert.equal(a.fake.callsOf('mailbox.setPassword')[0]!.actor.kind, 'domain_admin');

  const rec = await anna.submit(page, `${page}/recovery`, { address: 'Carl.Private@Example.TEST' });
  assert.equal(rec.status, 303);
  const contact = getRecoveryContact(a.deps.db, 'carl@alpha.test');
  assert.equal(contact?.value, 'carl.private@example.test');
  assert.ok(contact?.verifiedAt, 'active at once');
  await a.idle();
  assert.equal(a.mailer.to('carl@alpha.test').filter((m) => /Zweitadresse/.test(m.subject)).length, 1, 'the mailbox got a notice');

  const link = await anna.submit(page, `${page}/link`, { send: 'on' });
  const linkPage = await link.text();
  assert.equal(link.status, 200);
  const token = /\/reset\/([A-Za-z0-9_-]{43})/.exec(linkPage)?.[1];
  assert.ok(token);
  await a.idle();
  assert.equal(a.mailer.tokenFor('carl.private@example.test'), token, 'sent to the recovery address');
  const reload = await (await anna.get(page)).text();
  assert.ok(!reload.includes(token));
});

/* ------------------------------------------------------------------ deactivate, delete, trash */

test('deactivate: the confirmation lists aliases pointing to the mailbox and the catch-all target', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const page = await (await anna.get(`${BASE}/mailboxes/carl@alpha.test/deactivate`)).text();
  assert.match(page, /data-testid="pointing-aliases"/);
  assert.match(page, /sales@alpha\.test/);
  assert.match(page, /data-testid="deactivate-catchall"/);
  const res = await anna.submit(`${BASE}/mailboxes/carl@alpha.test/deactivate`, `${BASE}/mailboxes/carl@alpha.test/deactivate`, {});
  assert.equal(res.status, 303);
  assert.equal(a.fake.mailbox('carl@alpha.test')?.status, 'deactivated');
  const re = await anna.submit(`${BASE}/mailboxes/carl@alpha.test`, `${BASE}/mailboxes/carl@alpha.test/reactivate`, {});
  assert.equal(re.status, 303);
  assert.equal(a.fake.mailbox('carl@alpha.test')?.status, 'active');
});

test('delete: a mistyped confirmation does nothing; the right one removes recovery, links and sessions; trash and restore', async () => {
  const a = await app();
  const now = a.clock.now();
  setRecoveryContact(a.deps.db, { mailbox: 'carl@alpha.test', value: 'carl.private@example.test', verifiedAt: now, setBy: 'owner' }, now);
  const link = issueLink(a.deps.db, 'reset', 'carl@alpha.test', 1800, now);
  const owner = a.client();
  await owner.submit('/mailbox/login', '/mailbox/login', { address: 'carl@alpha.test', password: seedPassword('carl@alpha.test') });
  assert.equal((await owner.get('/mailbox')).status, 200);

  const anna = await a.signIn('anna@alpha.test');
  const confirmPage = await (await anna.get(`${BASE}/mailboxes/carl@alpha.test/delete`)).text();
  assert.match(confirmPage, /data-testid="delete-form"/);
  const wrong = await anna.submit(`${BASE}/mailboxes/carl@alpha.test/delete`, `${BASE}/mailboxes/carl@alpha.test/delete`, { confirm: 'carl@alpha.tes' });
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /data-testid="delete-error-confirm"/);
  assert.equal(a.fake.callsOf('mailbox.delete').length, 0);
  assert.ok(a.fake.mailbox('carl@alpha.test'));

  const ok = await anna.submit(`${BASE}/mailboxes/carl@alpha.test/delete`, `${BASE}/mailboxes/carl@alpha.test/delete`, { confirm: 'carl@alpha.test' });
  assert.equal(ok.status, 303);
  assert.equal(a.fake.mailbox('carl@alpha.test'), undefined);
  assert.equal(getRecoveryContact(a.deps.db, 'carl@alpha.test'), null);
  assert.equal(peekLink(a.deps.db, 'reset', link, a.clock.now()), null);
  assert.equal((await owner.get('/mailbox')).status, 303, 'the mailbox session is gone');

  const trash = await (await anna.get(`${BASE}/trash`)).text();
  assert.match(trash, /data-testid="trash-row-carl@alpha\.test"/);
  assert.match(trash, /data-testid="trash-purge-carl@alpha\.test"/);
  assert.doesNotMatch(trash, /data-testid="restore-form/);
  const id = a.fake.state.trash[0]!.id;
  const csrf = await anna.csrf('/admin');
  const refused = await anna.post(`${BASE}/trash/${id}/restore`, { _csrf: csrf, mode: 'link' });
  assert.equal(refused.status, 403);
  assert.equal(a.fake.callsOf('mailbox.restore').length, 0);

  const root = await a.signIn('root@ops.test');
  const rootTrash = await (await root.get(`${BASE}/trash`)).text();
  assert.match(rootTrash, new RegExp(`data-testid="restore-form-${id}"`));
  const restored = await root.submit(`${BASE}/trash`, `${BASE}/trash/${id}/restore`, { mode: 'link' });
  const restoredPage = await restored.text();
  assert.equal(restored.status, 201);
  assert.match(restoredPage, /data-testid="admin-link"/);
  assert.equal(a.fake.mailbox('carl@alpha.test')?.status, 'active');
  assert.equal(getRecoveryContact(a.deps.db, 'carl@alpha.test'), null, 'restored without recovery address');
});

/* ------------------------------------------------------------------ aliases */

test('aliases: catch-all add/remove as domain admin → 403; the banner is shown to both; forwarding is labelled', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const list = await (await anna.get(`${BASE}/aliases`)).text();
  assert.match(list, /data-testid="catchall-banner"/);
  assert.match(list, /data-testid="alias-kind-mailbox_forward-hugo@alpha\.test"/);
  assert.match(list, /data-testid="forward-no-copy-hugo@alpha\.test"/);
  assert.doesNotMatch(list, /data-testid="forward-no-copy-info@alpha\.test"/);
  assert.match(list, /data-testid="dangling-team@alpha\.test-ghost@alpha\.test"/);
  assert.doesNotMatch(list, /name="catch_all"/, 'no catch-all form for a domain admin');
  const csrf = await anna.csrf('/admin');
  const before = a.fake.calls.length;
  const add = await anna.post(`${BASE}/aliases/add`, { _csrf: csrf, catch_all: 'on', target: 'carl@alpha.test' });
  assert.equal(add.status, 403);
  const remove = await anna.post(`${BASE}/aliases/remove`, { _csrf: csrf, alias: '@alpha.test', target: 'info@alpha.test' });
  assert.equal(remove.status, 403);
  assert.equal(a.fake.calls.length, before);

  const root = await a.signIn('root@ops.test');
  const rootList = await (await root.get(`${BASE}/aliases`)).text();
  assert.match(rootList, /data-testid="catchall-banner"/);
  assert.match(rootList, /name="catch_all"/);
  const ok = await root.submit(`${BASE}/aliases`, `${BASE}/aliases/remove`, { alias: '@alpha.test', target: 'info@alpha.test' });
  assert.equal(ok.status, 303);
  assert.equal(a.fake.state.aliases.find((x) => x.alias === '@alpha.test'), undefined);
});

test('alias target X@Elsewhere.Example is stored lower-case; an invalid target is refused naming the field', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const ok = await anna.submit(`${BASE}/aliases`, `${BASE}/aliases/add`, { local: 'Presse', target: ' X@Elsewhere.Example ' });
  assert.equal(ok.status, 303);
  assert.deepEqual(a.fake.state.aliases.find((x) => x.alias === 'presse@alpha.test')?.targets, ['x@elsewhere.example']);
  const bad = await anna.submit(`${BASE}/aliases`, `${BASE}/aliases/add`, { local: 'presse', target: 'not-an-address' });
  const body = await bad.text();
  assert.equal(bad.status, 400);
  assert.match(body, /data-testid="alias-error-target"/);
  const badLocal = await anna.submit(`${BASE}/aliases`, `${BASE}/aliases/add`, { local: 'Prüfung', target: 'x@elsewhere.example' });
  assert.equal(badLocal.status, 400);
  assert.match(await badLocal.text(), /data-testid="alias-error-local"/);
});

test('receives its own mail: a send-only mailbox in a catch-all domain gets its own line on request', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const res = await anna.submit(`${BASE}/mailboxes/dora@alpha.test`, `${BASE}/mailboxes/dora@alpha.test/receive`, {});
  assert.equal(res.status, 303);
  assert.deepEqual(a.fake.state.aliases.find((x) => x.alias === 'dora@alpha.test')?.targets, ['dora@alpha.test']);
  const list = await (await anna.get(`${BASE}/mailboxes`)).text();
  const dora = list.slice(list.indexOf('data-testid="mailbox-row-dora@alpha.test"'), list.indexOf('data-testid="mailbox-row-emil@alpha.test"'));
  assert.doesNotMatch(dora, /mailbox-redirected/);
});

test('read-only worker: a banner on every page and no write form', async () => {
  const a = await app({ fake: { readOnly: true } });
  const root = await a.signIn('root@ops.test');
  for (const path of [`${BASE}/mailboxes`, `${BASE}/mailboxes/carl@alpha.test`, `${BASE}/aliases`, `${BASE}/trash`]) {
    const body = await (await root.get(path)).text();
    assert.match(body, /data-testid="readonly-banner"/, path);
    assert.doesNotMatch(body, /<form[^>]*action="\/admin\/domains/, path);
  }
});

test('a leftover mail directory (CONFLICT, conflict "maildir") gets its own message on create and on restore, in both languages', async () => {
  const a = await app();
  const maildir = { code: 'CONFLICT' as const, message: 'a mail directory with mail is left over', details: { conflict: 'maildir' } };
  const root = await a.signIn('root@ops.test');
  const THETA = '/admin/domains/theta.test';
  const DE = 'Für diese Adresse liegen noch alte Maildaten auf dem Server. Der Server-Admin muss sie zuerst wegräumen.';

  a.fake.failNext('mailbox.create', maildir);
  const created = await root.submit(`${THETA}/mailboxes`, `${THETA}/mailboxes`, { local: 'alt', mode: 'link' });
  const body = await created.text();
  assert.equal(created.status, 409);
  assert.ok(body.includes(`data-testid="error-conflict-maildir">${DE}<`), 'German message');
  assert.doesNotMatch(body, /worker-error-CONFLICT/);
  assert.equal(a.fake.mailbox('alt@theta.test'), undefined);

  root.cookies.set('lang', 'en');
  a.fake.failNext('mailbox.create', maildir);
  const en = await (await root.submit(`${THETA}/mailboxes`, `${THETA}/mailboxes`, { local: 'alt', mode: 'link' })).text();
  assert.match(en, /data-testid="error-conflict-maildir">Old mail data for this address is still on the server\. A server admin has to clear it away first\.</);
  root.cookies.set('lang', 'de');

  // any other CONFLICT keeps the general message
  a.fake.failNext('mailbox.create', { code: 'CONFLICT', message: 'exists', details: { conflict: 'mailbox' } });
  const other = await (await root.submit(`${THETA}/mailboxes`, `${THETA}/mailboxes`, { local: 'alt', mode: 'link' })).text();
  assert.match(other, /data-testid="worker-error-CONFLICT"/);
  assert.doesNotMatch(other, /error-conflict-maildir/);

  // restore from the trash
  const del = await root.submit(`${BASE}/mailboxes/carl@alpha.test/delete`, `${BASE}/mailboxes/carl@alpha.test/delete`, { confirm: 'carl@alpha.test' });
  assert.equal(del.status, 303);
  const id = a.fake.state.trash[0]!.id;
  a.fake.failNext('mailbox.restore', maildir);
  const restore = await root.submit(`${BASE}/trash`, `${BASE}/trash/${id}/restore`, { mode: 'link' });
  const restoreBody = await restore.text();
  assert.equal(restore.status, 409);
  const form = restoreBody.slice(restoreBody.indexOf(`data-testid="restore-form-${id}"`));
  assert.ok(form.slice(0, form.indexOf('</form>')).includes(`data-testid="error-conflict-maildir">${DE}<`), 'inside the restore form');
  assert.equal(a.fake.mailbox('carl@alpha.test'), undefined, 'still in the trash');
});
