/**
 * Protected addresses and the catch-all, at the portal and
 * directly at the worker with the actor the portal would send for anna.
 *
 * boss@alpha.test is a server admin (lib/portal ensureAdmins) whose address lies in anna's
 * domain: she sees the mailbox, marked protected, and cannot touch it or an alias on it.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { passwordOf } from '../lib/fixtures.js';
import { imapLogin } from '../lib/probes.js';
import { annaAlphaBeta, assertOnlyChanged, callWorker, err, ok, serverAdmin, snapshot } from '../lib/worker.js';
import { signInAs, type Session } from '../lib/signin.js';
import { ensureAdmins, has, section } from '../lib/portal.js';
import { quotaFile } from '../lib/quota.js';
import { PH } from '../lib/v03.js';

const BOSS = 'boss@alpha.test';
const B = encodeURIComponent(BOSS);
const PW = 'Protected-Refused-0001';
let anna: Session;
let root: Session;

before(async () => {
  root = await ensureAdmins();
  anna = await signInAs('anna@alpha.test');
});

test('anna sees boss@alpha.test (a server admin) in her list, marked protected, without the change buttons', async () => {
  const list = await anna.get('/admin/domains/alpha.test/mailboxes');
  assert.equal(list.status, 200);
  assert.ok(has(list.body, `mailbox-row-${BOSS}`), 'the protected mailbox is listed');
  assert.ok(has(list.body, `badge-protected-${BOSS}`), 'and marked "geschützt"');
  const detail = await anna.get(`/admin/domains/alpha.test/mailboxes/${B}`);
  assert.equal(detail.status, 200, 'she may look at it');
  assert.ok(has(detail.body, 'protected-note'));
  for (const id of ['admin-password-form', 'admin-link-form', 'admin-recovery-form', 'deactivate-link', 'delete-link']) {
    assert.equal(has(detail.body, id), false, `${id} must not be offered on a protected mailbox`);
  }
  // the server admin gets them
  const asRoot = await root.get(`/admin/domains/alpha.test/mailboxes/${B}`);
  assert.ok(has(asRoot.body, 'admin-password-form') && has(asRoot.body, 'deactivate-link') && has(asRoot.body, 'delete-link'));
});

test('anna cannot set the password of, create a link for, set the recovery of, deactivate, delete or switch boss@alpha.test, nor put an alias on it — 403, nothing changed', async () => {
  const before = await snapshot();
  const base = `/admin/domains/alpha.test/mailboxes/${B}`;
  const tries: Array<[string, Record<string, string>]> = [
    [`${base}/password`, { password: PW, password2: PW }],
    [`${base}/link`, { send: 'on' }],
    [`${base}/recovery`, { address: 'recovery5@portal.test' }],
    [`${base}/deactivate`, {}],
    [`${base}/delete`, { confirm: BOSS }],
    [`${base}/receive`, { back: 'list' }],
    ['/admin/domains/alpha.test/aliases/add', { local: 'boss', target: 'carl@alpha.test' }],
  ];
  for (const [path, form] of tries) {
    const r = await anna.post(path, form, { csrfPage: '/forgot', follow: false });
    assert.equal(r.status, 403, `${path}: expected 403, got ${r.status}`);
    assert.ok(has(r.body, 'error-403'), `${path}: the 403 page`);
  }
  for (const path of [`${base}/deactivate`, `${base}/delete`, `${base}/send-only`]) {
    assert.equal((await anna.client.raw('GET', path)).status, 403, `GET ${path}: the confirmation page of a protected address`);
  }
  await assertOnlyChanged(before, {});
  assert.equal(await imapLogin(BOSS, passwordOf(BOSS)), true, 'boss keeps the old password');
  assert.equal(await imapLogin(BOSS, PW), false);
});

test('her own address is protected the same way (only the self-service is hers)', async () => {
  const r = await anna.post('/admin/domains/alpha.test/mailboxes/anna%40alpha.test/password', { password: PW, password2: PW }, { csrfPage: '/forgot', follow: false });
  assert.equal(r.status, 403);
  assert.equal(await imapLogin('anna@alpha.test', passwordOf('anna@alpha.test')), true);
});

test('the worker refuses the same with anna\'s actor: FORBIDDEN_SCOPE reason protected, nothing changed', async () => {
  const before = await snapshot();
  err(await callWorker('mailbox.setPassword', annaAlphaBeta, { address: BOSS, password: PW }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  err(await callWorker('mailbox.deactivate', annaAlphaBeta, { address: BOSS }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  err(await callWorker('mailbox.delete', annaAlphaBeta, { address: BOSS }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  err(await callWorker('alias.addTarget', annaAlphaBeta, { alias: BOSS, target: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  err(await callWorker('mailbox.create', annaAlphaBeta, { address: 'anna@alpha.test', password: PW }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  // reading is fine
  assert.equal(ok(await callWorker('mailbox.get', annaAlphaBeta, { address: BOSS })).address, BOSS);
  await assertOnlyChanged(before, {});
});

/**
 * v0.3: the quota of a
 * protected address is the server admin's. In range and with the budget field a domain admin
 * must send, so only the protection can refuse it. Needs worker and portal 0.3.0.
 */
test('v0.3: anna cannot set or remove the quota of boss@alpha.test or her own (portal 403, worker FORBIDDEN_SCOPE protected); the quota file is unchanged', async () => {
  const before = await snapshot();
  const file = await quotaFile();
  for (const address of [BOSS, 'anna@alpha.test']) {
    err(await callWorker('mailbox.setQuota', annaAlphaBeta, { address, quotaBytes: 100 * 1024 * 1024, budgetBytes: null }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
    err(await callWorker('mailbox.setQuota', annaAlphaBeta, { address, quotaBytes: null, budgetBytes: null }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
    err(await callWorker('mailbox.create', annaAlphaBeta, { address, password: PW, quotaBytes: 100 * 1024 * 1024, budgetBytes: null }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
    const base = `/admin/domains/alpha.test/mailboxes/${encodeURIComponent(address)}`;
    for (const [path, form] of [[`${base}/quota`, PH.quotaFields('100', 'MB')], [`${base}/quota/remove`, {}]] as const) {
      const r = await anna.post(path, form, { csrfPage: '/forgot', follow: false });
      assert.equal(r.status, 403, `${path}: expected 403, got ${r.status}`);
    }
  }
  assert.equal(await quotaFile(), file, 'the quota file changed');
  await assertOnlyChanged(before, {});
});

test('catch-all: anna sees @beta.test and where it leads, but cannot add or remove one (portal 403, worker catch_all); root can', async () => {
  const page = await anna.get('/admin/domains/beta.test/aliases');
  assert.equal(page.status, 200);
  assert.ok(has(page.body, 'catchall-banner'), 'the page says a catch-all exists');
  assert.ok((section(page.body, 'catchall-banner') ?? '').includes('dora@beta.test'), 'and where it leads');
  assert.ok(has(page.body, 'alias-row-@beta.test'));
  assert.equal(has(page.body, 'catchall-form'), false, 'no form to add a catch-all for a domain admin');
  assert.equal(has(page.body, 'alias-remove-form-@beta.test-dora@beta.test'), false, 'no remove button on the catch-all for a domain admin');
  assert.ok(has((await root.get('/admin/domains/beta.test/aliases')).body, 'catchall-form'), 'the server admin gets the form');

  const before = await snapshot();
  const add = await anna.post('/admin/domains/beta.test/aliases/add', { catch_all: 'on', target: 'emil@beta.test' }, { csrfPage: '/forgot', follow: false });
  assert.equal(add.status, 403, `add catch-all: ${add.status}`);
  const rm = await anna.post('/admin/domains/beta.test/aliases/remove', { alias: '@beta.test', target: 'dora@beta.test' }, { csrfPage: '/forgot', follow: false });
  assert.equal(rm.status, 403, `remove catch-all: ${rm.status}`);
  const lambda = await anna.post('/admin/domains/alpha.test/aliases/add', { catch_all: 'on', target: 'carl@alpha.test' }, { csrfPage: '/forgot', follow: false });
  assert.equal(lambda.status, 403, `new catch-all in her domain without one: ${lambda.status}`);
  err(await callWorker('alias.addTarget', annaAlphaBeta, { alias: '@beta.test', target: 'emil@beta.test' }), 'FORBIDDEN_SCOPE', { reason: 'catch_all' });
  err(await callWorker('alias.removeTarget', annaAlphaBeta, { alias: '@beta.test', target: 'dora@beta.test' }), 'FORBIDDEN_SCOPE', { reason: 'catch_all' });
  err(await callWorker('alias.addTarget', annaAlphaBeta, { alias: '@alpha.test', target: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'catch_all' });
  await assertOnlyChanged(before, {});
  // she still manages ordinary aliases of the same domain (positive control)
  const local = `prot${Date.now().toString(36)}`;
  const okAdd = await anna.post('/admin/domains/beta.test/aliases/add', { local, target: 'emil@beta.test' }, { csrfPage: '/admin/domains/beta.test/aliases' });
  assert.ok(has(okAdd.body, 'flash-alias-added'), `ordinary alias add: status ${okAdd.status}`);
  ok(await callWorker('alias.removeTarget', serverAdmin, { alias: `${local}@beta.test`, target: 'emil@beta.test' }));
});
