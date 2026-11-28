/**
 * What the real mailserver image does that the pages must show (contract 1.1.0):
 * a catch-all swallows mailboxes without a line of their own (docs/dms-notes.md F5), and
 * alias addresses are login names, one of them possibly with another mailbox's
 * password (F11).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(): Promise<TestApp> {
  const a = await startApp();
  apps.push(a);
  const now = a.clock.now();
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', now);
  admins.addServerAdmin(a.deps.db, 'boss@alpha.test', 'test', now);
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', now);
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'iota.test', 'root@ops.test', now);
  return a;
}

const ALPHA = '/admin/domains/alpha.test';

/** One `<li class="row">` of a list, up to the next row or section. */
function row(body: string, testid: string): string {
  const start = body.indexOf(`data-testid="${testid}"`);
  assert.ok(start >= 0, `no ${testid}`);
  const ends = [body.indexOf('<li class="row"', start + 1), body.indexOf('<section', start + 1)].filter((i) => i > 0);
  return body.slice(start, ends.length ? Math.min(...ends) : undefined);
}

function auditOf(a: TestApp, target: string): Array<{ action: string; outcome: string }> {
  const rows = a.deps.db.prepare('SELECT action, outcome FROM audit WHERE target = ? ORDER BY id').all(target) as Array<{ action: string; outcome: string }>;
  return rows.map((r) => ({ action: r.action, outcome: r.outcome }));
}

/* ------------------------------------------------------------------ F5 */

const PW = 'a fresh password 2026';

test('send-only under a catch-all is a neutral badge in both languages, with the switch; a forward without copy is marked too', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const list = await (await anna.get(`${ALPHA}/mailboxes`)).text();

  const dora = row(list, 'mailbox-row-dora@alpha.test');
  assert.match(dora, /<span class="badge badge-info" data-testid="mailbox-redirected">Nur zum Senden – Eingang geht an info@alpha\.test<\/span>/);
  assert.doesNotMatch(dora, /field-error|banner-warn|badge-red|badge-yellow/, 'nothing alarming');
  assert.match(dora, /<form[^>]*action="\/admin\/domains\/alpha\.test\/mailboxes\/dora@alpha\.test\/receive"[^>]*data-testid="mailbox-make-receiving"/);
  assert.match(dora, /Auf „empfängt eigene Post“ umstellen/);
  const hugo = row(list, 'mailbox-row-hugo@alpha.test');
  assert.match(hugo, /data-testid="mailbox-forward-only"[^>]*>[^<]*emil@alpha\.test/);
  assert.doesNotMatch(hugo, /mailbox-redirected/);
  assert.doesNotMatch(row(list, 'mailbox-row-info@alpha.test'), /mailbox-redirected|mailbox-make-/, 'the catch-all target receives its mail');
  const boss = row(list, 'mailbox-row-boss@alpha.test');
  assert.match(boss, /data-testid="mailbox-redirected"/, 'shown, protected or not');
  assert.doesNotMatch(boss, /mailbox-make-receiving/, 'but no switch on a protected address');

  const banner = row(list, 'catchall-banner');
  assert.match(banner, /data-testid="catchall-sendonly-dora@alpha\.test"/);
  assert.doesNotMatch(banner, /catchall-sendonly-info@alpha\.test/);
  assert.doesNotMatch(banner, /catchall-sendonly-hugo@alpha\.test/, 'hugo has a line of his own');
  assert.doesNotMatch(banner, /nicht|kein Eingang/i, 'factual wording');

  const page = await (await anna.get(`${ALPHA}/mailboxes/dora@alpha.test`)).text();
  assert.match(page, /data-testid="mailbox-redirected">Nur zum Senden – Eingang geht an info@alpha\.test</);
  assert.match(page, /data-testid="mailbox-make-receiving"/);

  anna.cookies.set('lang', 'en');
  const en = await (await anna.get(`${ALPHA}/mailboxes/dora@alpha.test`)).text();
  assert.match(en, /data-testid="mailbox-redirected">Send-only – incoming mail goes to info@alpha\.test</);
  assert.match(en, /Switch to: receives its own mail/);
});

test('create in a catch-all domain: a required choice with nothing preselected; no choice → the form again, nothing created', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const list = await (await anna.get(`${ALPHA}/mailboxes`)).text();
  const own = /<input type="radio"[^>]*name="delivery"[^>]*data-testid="create-delivery-own">/.exec(list)?.[0];
  const send = /<input type="radio"[^>]*name="delivery"[^>]*data-testid="create-delivery-sendonly">/.exec(list)?.[0];
  assert.ok(own && send, 'both choices');
  for (const r of [own, send]) {
    assert.match(r, /required/);
    assert.doesNotMatch(r, /checked/);
  }
  assert.match(row(list, 'create-delivery-sendonly'), /Nur zum Senden – Eingang geht an info@alpha\.test/);
  const theta = await (await (await a.signIn('root@ops.test')).get('/admin/domains/theta.test/mailboxes')).text();
  assert.doesNotMatch(theta, /create-delivery/, 'no catch-all, no choice');

  const none = await anna.submit(`${ALPHA}/mailboxes`, `${ALPHA}/mailboxes`, { local: 'ohne', mode: 'link' });
  const body = await none.text();
  assert.equal(none.status, 400);
  assert.match(body, /data-testid="create-error-delivery"/);
  assert.match(body, /name="local"[^>]*value="ohne"/, 'the form keeps what was typed');
  assert.equal(a.fake.callsOf('mailbox.create').length, 0);
  assert.equal(a.fake.mailbox('ohne@alpha.test'), undefined);
});

test('create "receives its own mail" → create, then the identity line, both audited; "send-only" → no second call', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const r = await anna.submit(`${ALPHA}/mailboxes`, `${ALPHA}/mailboxes`, { local: 'neu', mode: 'password', password: PW, password2: PW, delivery: 'own' });
  assert.equal(r.status, 303);
  assert.deepEqual(
    a.fake.calls.filter((c) => c.task === 'mailbox.create' || c.task === 'alias.addTarget').map((c) => c.task),
    ['mailbox.create', 'alias.addTarget'],
  );
  assert.deepEqual(a.fake.callsOf('alias.addTarget')[0]!.params, { alias: 'neu@alpha.test', target: 'neu@alpha.test' });
  assert.deepEqual(auditOf(a, 'neu@alpha.test'), [
    { action: 'mailbox.create', outcome: 'ok' },
    { action: 'mailbox.make_receiving', outcome: 'ok' },
  ]);
  const page = await (await anna.get(r.headers.get('location')!)).text();
  assert.match(page, /data-testid="flash-created"/);
  assert.match(page, /data-testid="mailbox-receiving"/);
  assert.doesNotMatch(page, /mailbox-redirected/);

  const s = await anna.submit(`${ALPHA}/mailboxes`, `${ALPHA}/mailboxes`, { local: 'noreply', mode: 'password', password: PW, password2: PW, delivery: 'sendonly' });
  assert.equal(s.status, 303);
  assert.equal(a.fake.callsOf('alias.addTarget').length, 1, 'no second call');
  assert.deepEqual(auditOf(a, 'noreply@alpha.test'), [{ action: 'mailbox.create', outcome: 'ok' }]);
  const sendOnly = await (await anna.get(s.headers.get('location')!)).text();
  assert.match(sendOnly, /data-testid="flash-created"/);
  assert.match(sendOnly, /data-testid="mailbox-redirected"/);
});

test('create: the identity line fails → the mailbox exists as send-only for now; the page says so and offers the switch', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const failure = { code: 'COMMAND_FAILED' as const, message: 'postfix-virtual.cf not written', details: { applied: 'no' } };

  a.fake.failNext('alias.addTarget', failure);
  const r = await anna.submit(`${ALPHA}/mailboxes`, `${ALPHA}/mailboxes`, { local: 'pw', mode: 'password', password: PW, password2: PW, delivery: 'own' });
  assert.equal(r.status, 303);
  assert.ok(a.fake.mailbox('pw@alpha.test'), 'the mailbox exists');
  const page = await (await anna.get(r.headers.get('location')!)).text();
  assert.match(page, /data-testid="create-receiving-failed"[^>]*><p>[^<]*nur zum Senden[^<]*info@alpha\.test/);
  assert.match(page, /data-testid="mailbox-make-receiving"/);
  assert.deepEqual(auditOf(a, 'pw@alpha.test'), [
    { action: 'mailbox.create', outcome: 'ok' },
    { action: 'mailbox.make_receiving', outcome: 'failed' },
  ]);

  a.fake.failNext('alias.addTarget', failure);
  const link = await anna.submit(`${ALPHA}/mailboxes`, `${ALPHA}/mailboxes`, { local: 'ln', mode: 'link', delivery: 'own' });
  const body = await link.text();
  assert.equal(link.status, 201);
  assert.match(body, /data-testid="admin-link"/, 'the one-time link is still shown');
  assert.match(body, /data-testid="create-receiving-failed"[^>]*>[\s\S]*info@alpha\.test/);
  assert.match(body, /<form[^>]*action="\/admin\/domains\/alpha\.test\/mailboxes\/ln@alpha\.test\/receive"[^>]*data-testid="mailbox-make-receiving"/);
});

test('switch both ways as domain admin; the send-only confirmation names where mail goes; both audited', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const toReceiving = await anna.submit(`${ALPHA}/mailboxes`, `${ALPHA}/mailboxes/dora@alpha.test/receive`, { back: 'list' });
  assert.equal(toReceiving.status, 303);
  assert.equal(toReceiving.headers.get('location'), `${ALPHA}/mailboxes`);
  assert.deepEqual(a.fake.state.aliases.find((x) => x.alias === 'dora@alpha.test')?.targets, ['dora@alpha.test']);

  const page = await (await anna.get(`${ALPHA}/mailboxes/dora@alpha.test`)).text();
  assert.match(page, /data-testid="mailbox-receiving"/);
  assert.match(page, /href="\/admin\/domains\/alpha\.test\/mailboxes\/dora@alpha\.test\/send-only" data-testid="mailbox-make-sendonly"/);
  const confirm = await (await anna.get(`${ALPHA}/mailboxes/dora@alpha.test/send-only`)).text();
  assert.match(confirm, /data-testid="sendonly-target"[^>]*>[^<]*info@alpha\.test/);
  assert.equal(a.fake.callsOf('alias.removeTarget').length, 0, 'the GET changes nothing');
  const toSendOnly = await anna.submit(`${ALPHA}/mailboxes/dora@alpha.test/send-only`, `${ALPHA}/mailboxes/dora@alpha.test/send-only`, {});
  assert.equal(toSendOnly.status, 303);
  assert.equal(a.fake.state.aliases.find((x) => x.alias === 'dora@alpha.test'), undefined);
  assert.match(await (await anna.get(`${ALPHA}/mailboxes/dora@alpha.test`)).text(), /data-testid="flash-made-sendonly"[^>]*>[\s\S]*info@alpha\.test/);
  assert.deepEqual(auditOf(a, 'dora@alpha.test'), [
    { action: 'mailbox.make_receiving', outcome: 'ok' },
    { action: 'mailbox.make_sendonly', outcome: 'ok' },
  ]);
  // nothing to switch back on a mailbox that is not receiving through its identity line
  assert.equal((await anna.get(`${ALPHA}/mailboxes/carl@alpha.test/send-only`)).status, 409);
  assert.equal((await anna.get(`${ALPHA}/mailboxes/info@alpha.test/send-only`)).status, 409, 'the catch-all target itself');
});

test('switch on a protected address: a domain admin gets 403 both ways and the worker sees nothing; the server admin may', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const csrf = await anna.csrf('/admin');
  const before = a.fake.calls.length;
  for (const [method, path] of [
    ['POST', `${ALPHA}/mailboxes/boss@alpha.test/receive`],
    ['GET', `${ALPHA}/mailboxes/boss@alpha.test/send-only`],
    ['POST', `${ALPHA}/mailboxes/boss@alpha.test/send-only`],
  ] as const) {
    const res = method === 'GET' ? await anna.get(path) : await anna.post(path, { _csrf: csrf });
    assert.equal(res.status, 403, `${method} ${path}`);
    await res.text();
  }
  assert.equal(a.fake.calls.length, before, 'no worker call at all');

  const root = await a.signIn('root@ops.test');
  const on = await root.submit(`${ALPHA}/mailboxes/boss@alpha.test`, `${ALPHA}/mailboxes/boss@alpha.test/receive`, {});
  assert.equal(on.status, 303);
  assert.equal(on.headers.get('location'), `${ALPHA}/mailboxes/boss@alpha.test`);
  assert.deepEqual(a.fake.state.aliases.find((x) => x.alias === 'boss@alpha.test')?.targets, ['boss@alpha.test']);
  const off = await root.submit(`${ALPHA}/mailboxes/boss@alpha.test/send-only`, `${ALPHA}/mailboxes/boss@alpha.test/send-only`, {});
  assert.equal(off.status, 303);
  assert.equal(a.fake.state.aliases.find((x) => x.alias === 'boss@alpha.test'), undefined);
});

test('deactivate and delete dialogs list the identity line among the pointing aliases and remove nothing by themselves', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get(`${ALPHA}/mailboxes/info@alpha.test/deactivate`)).text();
  assert.match(page, /data-testid="pointing-info@alpha\.test"/);
  const r = await root.submit(`${ALPHA}/mailboxes/info@alpha.test/deactivate`, `${ALPHA}/mailboxes/info@alpha.test/deactivate`, {});
  assert.equal(r.status, 303);
  assert.ok(a.fake.state.aliases.some((x) => x.alias === 'info@alpha.test'));
  assert.equal(a.fake.callsOf('alias.removeTarget').length, 0);
});

test('aliases page: a target whose mail goes on is marked; adding a catch-all names the mailboxes that would become send-only', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const body = await (await anna.get(`${ALPHA}/aliases`)).text();
  const sales = row(body, 'alias-row-sales@alpha.test');
  assert.match(sales, /data-testid="target-redirected-sales@alpha\.test-carl@alpha\.test"[^>]*>[^<]*info@alpha\.test/);
  assert.match(sales, /data-testid="target-redirected-sales@alpha\.test-dora@alpha\.test"/);
  assert.doesNotMatch(row(body, 'alias-row-@alpha.test'), /target-redirected/, 'info keeps its mail');
  assert.match(row(body, 'catchall-banner'), /data-testid="catchall-sendonly-carl@alpha\.test"/);

  const root = await a.signIn('root@ops.test');
  const theta = await (await root.get('/admin/domains/theta.test/aliases')).text();
  const panel = theta.slice(theta.indexOf('data-testid="catchall-panel"'));
  for (const m of ['paul', 'rita', 'old']) assert.match(panel, new RegExp(`data-testid="catchall-add-sendonly-${m}@theta\\.test"`), m);
  assert.doesNotMatch(panel, /catchall-add-existing/);
});

test('aliases page, catch-all card: with a catch-all already there, one sentence points to the list above instead of repeating it; both languages', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const card = (body: string) => body.slice(body.indexOf('data-testid="catchall-panel"'));

  const alpha = await (await root.get(`${ALPHA}/aliases`)).text();
  assert.match(row(alpha, 'catchall-banner'), /data-testid="catchall-sendonly-dora@alpha\.test"/, 'the list stays in the box above');
  assert.match(card(alpha), /<p data-testid="catchall-add-existing">Ein weiteres Ziel bekommt auch die Mail der Postfächer, die oben unter „Nur zum Senden“ stehen\.<\/p>/);
  assert.doesNotMatch(card(alpha), /catchall-add-sendonly/, 'no second list in the card');
  assert.match(card(alpha), /data-testid="catchall-form"/, 'the form stays');

  // a catch-all that leaves nobody send-only: the card says that nothing changes
  const epsilon = await (await root.get('/admin/domains/epsilon.test/aliases')).text();
  assert.match(card(epsilon), /data-testid="catchall-add-sendonly-none"/);
  assert.doesNotMatch(card(epsilon), /catchall-add-existing/);

  root.cookies.set('lang', 'en');
  const en = await (await root.get(`${ALPHA}/aliases`)).text();
  assert.match(card(en), /<p data-testid="catchall-add-existing">A further target also receives the mail of the send-only mailboxes listed above\.<\/p>/);
  assert.doesNotMatch(card(en), /catchall-add-sendonly/);
});

test('a forward without a copy is a chosen setup: a neutral note on the aliases page, in the mailbox list and on the mailbox; only the login with another mailbox\'s password is red', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const alarming = /field-error|role="alert"|badge-red|badge-yellow|banner-warn|banner-danger/;

  const aliases = await (await anna.get(`${ALPHA}/aliases`)).text();
  const hugo = row(aliases, 'alias-row-hugo@alpha.test');
  assert.match(hugo, /<p class="hint" data-testid="forward-no-copy-hugo@alpha\.test">Weiterleitung ohne Kopie: /);
  assert.doesNotMatch(hugo, alarming);

  const list = await (await anna.get(`${ALPHA}/mailboxes`)).text();
  const box = row(list, 'mailbox-row-hugo@alpha.test');
  assert.match(box, /<p class="hint" data-testid="mailbox-forward-only">Leitet weiter an emil@alpha\.test\./);
  assert.doesNotMatch(box, alarming);
  const page = await (await anna.get(`${ALPHA}/mailboxes/hugo@alpha.test`)).text();
  assert.match(page, /<p class="hint" data-testid="mailbox-forward-only">Leitet weiter an emil@alpha\.test\./);

  const iota = await (await anna.get('/admin/domains/iota.test/aliases')).text();
  assert.match(row(iota, 'alias-row-info@iota.test'), /<p class="small field-error" role="alert" data-testid="alias-login-foreign-password">/, 'the real danger stays red');

  anna.cookies.set('lang', 'en');
  const en = await (await anna.get(`${ALPHA}/aliases`)).text();
  assert.match(row(en, 'alias-row-hugo@alpha.test'), /<p class="hint" data-testid="forward-no-copy-hugo@alpha\.test">Forwarding without a copy: /);
});

/* ------------------------------------------------------------------ F11 */

test('aliases are login names: one calm note; a login with another mailbox\'s password is a red warning, also when deactivating the target', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const alpha = await (await anna.get(`${ALPHA}/aliases`)).text();
  assert.match(alpha, /data-testid="aliases-login-note"/);
  assert.doesNotMatch(alpha, /alias-login-foreign-password/);

  const iota = await (await anna.get('/admin/domains/iota.test/aliases')).text();
  const info = row(iota, 'alias-row-info@iota.test');
  assert.match(info, /data-testid="alias-login-foreign-password"[^>]*>[\s\S]*frida@iota\.test[\s\S]*ida@iota\.test/);

  const dialog = await (await anna.get('/admin/domains/iota.test/mailboxes/ida@iota.test/deactivate')).text();
  assert.match(dialog, /data-testid="alias-login-foreign-password"[^>]*>[\s\S]*info@iota\.test[\s\S]*frida@iota\.test/);
  const other = await (await anna.get('/admin/domains/iota.test/mailboxes/frida@iota.test/deactivate')).text();
  assert.doesNotMatch(other, /alias-login-foreign-password/);
});
