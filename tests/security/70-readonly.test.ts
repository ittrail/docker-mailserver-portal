/**
 * The read-only switch as the portal shows it: portal-ro sits
 * in front of the worker with WORKER_READ_ONLY=true. Everything can be looked at; every change
 * is refused with the READ_ONLY message; the mailserver's files stay as they were.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { passwordOf } from '../lib/fixtures.js';
import { imapLogin } from '../lib/probes.js';
import { type Session } from '../lib/signin.js';
import { has, mailboxSignIn, PORTAL_RO_URL, signInWhenReady, testids } from '../lib/portal.js';
import { mailserverState } from '../lib/routes.js';
import { recordSecret } from '../lib/secrets.js';

const RO = PORTAL_RO_URL;
let root: Session;

before(async () => {
  root = await signInWhenReady('root@ops.test', RO);
});

/**
 * The refusal: status 423 (the portal's status for the worker's READ_ONLY) with the read-only
 * message. In read-only mode the pages show no forms, so a POST from a page that is still open
 * answers with the page and its banner (`readonly-banner`, the READ_ONLY text) rather than a
 * field error; either shape counts.
 */
const readOnlyRefused = (status: number, html: string) =>
  status === 423 && [...testids(html)].some((t) => /(^|-)worker-error-READ_ONLY$/.test(t) || t === 'readonly-banner');

test('read-only: the overview and every domain page say so; lists and details are shown', async () => {
  const home = await root.get('/admin');
  assert.equal(home.status, 200);
  assert.match(home.body, /class="badge badge-yellow" data-testid="badge-readonly"/, 'the overview shows read-only as on');
  for (const p of ['/admin/domains/alpha.test', '/admin/domains/alpha.test/mailboxes', '/admin/domains/alpha.test/aliases', '/admin/domains/alpha.test/mailboxes/carl%40alpha.test']) {
    const r = await root.get(p);
    assert.equal(r.status, 200, p);
    assert.ok(has(r.body, 'readonly-banner'), `${p}: readonly-banner`);
  }
  assert.ok(has((await root.get('/admin/domains/alpha.test/mailboxes')).body, 'mailbox-row-carl@alpha.test'), 'the list is there');
});

test('read-only: create, set password, deactivate, delete, alias add and unban are refused with READ_ONLY; nothing on the mailserver changes', async () => {
  const before = await mailserverState();
  const pw = 'Readonly-refused-0001';
  recordSecret(pw);
  const d = '/admin/domains/alpha.test';
  const c = `${d}/mailboxes/carl%40alpha.test`;
  // the token is the session's; read-only pages show no forms, so it is taken from /forgot
  const tries: Array<[string, Record<string, string>, string]> = [
    [`${d}/mailboxes`, { local: 'readonlynew', mode: 'password', password: pw, password2: pw }, '/forgot'],
    [`${c}/password`, { password: pw, password2: pw }, '/forgot'],
    [`${c}/deactivate`, {}, '/forgot'],
    [`${c}/delete`, { confirm: 'carl@alpha.test' }, '/forgot'],
    [`${d}/aliases/add`, { local: 'readonlyal', target: 'carl@alpha.test' }, '/forgot'],
    ['/admin/fail2ban/unban', { ip: '203.0.113.220', mode: 'permanent', note: 'read-only test' }, '/forgot'],
  ];
  const wrong: string[] = [];
  for (const [path, form, page] of tries) {
    const r = await root.post(path, form, { csrfPage: page });
    if (!readOnlyRefused(r.status, r.body)) wrong.push(`${path}: status ${r.status}, ${has(r.body, 'readonly-banner') ? 'with' : 'no'} read-only banner`);
  }
  assert.deepEqual(wrong, []);
  assert.equal(await mailserverState(), before, 'a write went through in read-only mode');
  assert.equal(await imapLogin('carl@alpha.test', passwordOf('carl@alpha.test')), true);
});

test('read-only: a mailbox owner can sign in and look, but changing the password is refused; the reset page shows the notice and no form', async () => {
  const owner = await mailboxSignIn('dana@alpha.test', passwordOf('dana@alpha.test'), RO);
  const pw = 'Readonly-own-pass-0001';
  recordSecret(pw);
  const r = await owner.post('/mailbox/password', { password: pw, password2: pw }, { csrfPage: '/mailbox' });
  assert.ok(has(r.body, 'flash-password-failed') && r.body.includes('Nur-Lese-Modus'), `own password in read-only: status ${r.status}, no READ_ONLY message`);
  assert.equal(await imapLogin('dana@alpha.test', passwordOf('dana@alpha.test')), true);
  assert.equal(await imapLogin('dana@alpha.test', pw), false);
  // an admin link created on this instance opens a page with the notice instead of a form
  const page = '/admin/domains/alpha.test/mailboxes/dana%40alpha.test';
  const made = await root.post(`${page}/link`, {}, { csrfPage: '/forgot' });
  const link = /https:\/\/ro\.mailadmin\.test\/reset\/[A-Za-z0-9_-]+/.exec(made.body)?.[0];
  if (link) {
    recordSecret(link.split('/').pop()!);
    const open = await root.client.get(link);
    assert.ok(has(open.body, 'readonly-notice'), 'the reset page says read-only');
    assert.equal(has(open.body, 'reset-form'), false, 'and shows no form');
  } else {
    assert.ok(readOnlyRefused(made.status, made.body), `creating a link in read-only mode: neither a link nor a read-only message (status ${made.status})`);
  }
});
