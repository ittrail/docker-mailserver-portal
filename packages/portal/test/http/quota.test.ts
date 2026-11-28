/**
 * A quota per mailbox, on the mailbox page, at creation, in the
 * list, on the owner's page and in the status panel; the worker's refusals of contract
 * 1.3.0 in plain words with their numbers.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, testidsOf, type StartOptions, type TestApp } from '../helpers.js';
import { seedPassword } from '../fake-worker.js';
import * as admins from '../../src/db/admins.js';
import * as storage from '../../src/db/storage.js';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(opts: StartOptions = {}): Promise<TestApp> {
  const a = await startApp(opts);
  apps.push(a);
  const now = a.clock.now();
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', now);
  admins.addServerAdmin(a.deps.db, 'boss@alpha.test', 'test', now);
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', now);
  return a;
}

const LIST = '/admin/domains/alpha.test/mailboxes';
const CARL = `${LIST}/carl@alpha.test`;

function budget(a: TestApp, domain: string, bytes: number): void {
  storage.setBudget(a.deps.db, domain, bytes, 'root@ops.test', a.clock.now());
}

async function postQuota(c: Awaited<ReturnType<TestApp['signIn']>>, page: string, form: Record<string, string>, remove = false) {
  return c.post(`${page}/quota${remove ? '/remove' : ''}`, { _csrf: await c.csrf(page), ...form });
}

/* ------------------------------------------------------------------ the mailbox page */

test('v0.3 quota: the mailbox page offers size and unit, says what a full mailbox means; set and remove, each audited with old and new value', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get(CARL)).text();
  const ids = testidsOf(page);
  for (const id of ['quota-panel', 'quota-form', 'quota-size', 'quota-unit', 'quota-submit', 'quota-hint-full']) assert.ok(ids.includes(id), id);
  assert.ok(!ids.includes('quota-remove-form'), 'no quota of its own yet: nothing to remove');
  assert.match(page, /abgewiesen oder an den Absender zurückgeschickt/);
  assert.match(page, /zwei Warn-Mails/);
  assert.doesNotMatch(page, /verloren/);

  const set = await postQuota(root, CARL, { size: '5', unit: 'GB' });
  assert.equal(set.status, 303);
  assert.equal(set.headers.get('location'), CARL);
  assert.equal(a.fake.mailbox('carl@alpha.test')!.quotaBytes, 5 * GiB);
  const call = a.fake.callsOf('mailbox.setQuota')[0]!;
  assert.deepEqual(call.params, { address: 'carl@alpha.test', quotaBytes: 5 * GiB }, 'a server admin\'s call carries no budgetBytes');
  const after1 = await (await root.get(CARL)).text();
  const ids1 = testidsOf(after1);
  assert.ok(ids1.includes('flash-quota-set') && ids1.includes('quota-remove-form'));
  assert.match(after1, /id="quota-size"[^>]*value="5"/);
  assert.match(after1, /<option value="GB" selected>/);

  const removed = await postQuota(root, CARL, {}, true);
  assert.equal(removed.status, 303);
  assert.equal(a.fake.mailbox('carl@alpha.test')!.quotaBytes, null);
  assert.deepEqual(a.fake.callsOf('mailbox.setQuota')[1]!.params, { address: 'carl@alpha.test', quotaBytes: null });
  assert.ok(testidsOf(await (await root.get(CARL)).text()).includes('flash-quota-removed'));

  const rows = a.deps.db.prepare("SELECT action, outcome, detail FROM audit WHERE action LIKE 'mailbox.quota%' ORDER BY id").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { action: 'mailbox.quota_set', outcome: 'ok', detail: 'none>5368709120' },
    { action: 'mailbox.quota_remove', outcome: 'ok', detail: '5368709120>none' },
  ]);
  const audit = await (await root.get('/admin/audit')).text();
  assert.match(audit, /Quota gesetzt/);
  assert.match(audit, /Quota entfernt/);
  assert.match(audit, /<dt>Vorher<\/dt><dd class="">keine Grenze<\/dd>/);
  assert.match(audit, /<dt>Nachher<\/dt><dd class="">5 GB<\/dd>/);
  const en = await (await a.client({ cookie: `lang=en; ${root.cookieHeader()}` }).get('/admin/audit')).text();
  assert.match(en, /Quota set/);
  assert.match(en, /<dt>Before<\/dt><dd class="">no limit<\/dd>/);
});

test('v0.3 quota: a domain admin\'s call carries the domain\'s budget, or null when it has none', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  assert.equal((await postQuota(anna, CARL, { size: '100', unit: 'MB' })).status, 303);
  assert.deepEqual(a.fake.callsOf('mailbox.setQuota')[0]!.params, { address: 'carl@alpha.test', quotaBytes: 100 * MiB, budgetBytes: null });
  budget(a, 'alpha.test', 5 * GiB);
  assert.equal((await postQuota(anna, CARL, { size: '200', unit: 'MB' })).status, 303);
  assert.deepEqual(a.fake.callsOf('mailbox.setQuota')[1]!.params, { address: 'carl@alpha.test', quotaBytes: 200 * MiB, budgetBytes: 5 * GiB });
});

test('v0.3 quota: input in the wild gets a message at the field, status 400, the input kept, and the worker is not asked', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const cases: Array<[Record<string, string>, string, RegExp]> = [
    [{ size: '', unit: 'GB' }, 'size_empty', /Gib eine Größe an/],
    [{ size: 'viel', unit: 'GB' }, 'size_not_a_number', /keine Zahl/],
    [{ size: '1e3', unit: 'MB' }, 'size_not_a_number', /keine Zahl/],
    [{ size: '-5', unit: 'GB' }, 'size_not_a_number', /keine Zahl/],
    [{ size: '5.5', unit: 'MB' }, 'size_not_whole_mb', /ganze MB/],
    [{ size: '0', unit: 'GB' }, 'size_too_small', /mindestens 10 MB/],
    [{ size: '5', unit: 'MB' }, 'size_too_small', /mindestens 10 MB/],
    [{ size: '5000', unit: 'GB' }, 'size_too_large', /höchstens 1 TB/],
    [{ size: '5', unit: 'TB' }, 'size_unit', /MB oder GB/],
  ];
  for (const [form, code, text] of cases) {
    const res = await postQuota(root, CARL, form);
    const body = await res.text();
    assert.equal(res.status, 400, `${JSON.stringify(form)}`);
    assert.ok(testidsOf(body).includes(`quota-error-${code}`), `${JSON.stringify(form)} → ${code}`);
    assert.match(body, text);
    assert.match(body, new RegExp(`id="quota-size"[^>]*value="${form.size!.replace(/[.\\-]/g, '\\$&')}"`), 'the input is kept');
    assert.match(body, code === 'size_unit' ? /aria-invalid="true"[^>]*data-testid="quota-unit"/ : /aria-invalid="true"[^>]*data-testid="quota-size"/);
  }
  assert.equal(a.fake.callsOf('mailbox.setQuota').length, 0);
});

test('a quota of "50.000" is refused as ambiguous, not saved as 50; the message says how to write it, in both languages', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  for (const size of ['50.000', '10,240']) {
    const res = await postQuota(root, CARL, { size, unit: 'MB' });
    const body = await res.text();
    assert.equal(res.status, 400, size);
    assert.ok(testidsOf(body).includes('quota-error-size_ambiguous'), size);
    assert.match(body, /Das ist nicht eindeutig: 50\.000 kann 50 oder 50000 heißen\. Schreib Tausender ohne Punkt \(50000\) und einen Bruchteil wie 5,5\./);
    assert.match(body, new RegExp(`id="quota-size"[^>]*value="${size.replace(/[.\\-]/g, '\\$&')}"`), 'the input is kept');
    assert.match(body, /aria-invalid="true"[^>]*data-testid="quota-size"/);
  }
  root.cookies.set('lang', 'en');
  const en = await (await postQuota(root, CARL, { size: '50.000', unit: 'MB' })).text();
  assert.match(en, /That is ambiguous: 50\.000 can mean 50 or 50000\. Write thousands without a separator \(50000\) and a fraction such as 5\.5\./);
  assert.equal(a.fake.callsOf('mailbox.setQuota').length, 0);
  const audit = a.deps.db.prepare("SELECT outcome, detail FROM audit WHERE action = 'mailbox.quota_set' ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(audit, [1, 2, 3].map(() => ({ outcome: 'refused', detail: 'size_ambiguous' })));
});

test('v0.3 quota: each refusal of the worker has its own message with the numbers; status 409; the input kept', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const anna = await a.signIn('anna@alpha.test');
  budget(a, 'alpha.test', GiB);
  a.fake.mailbox('dora@alpha.test')!.quotaBytes = 512 * MiB;

  // budget: the budget, what the others hold, what is left
  const over = await postQuota(anna, CARL, { size: '1', unit: 'GB' });
  const overBody = await over.text();
  assert.equal(over.status, 409);
  assert.ok(testidsOf(overBody).includes('quota-error-budget'));
  assert.match(overBody, /Budget: 1 GB, an andere Postfächer vergeben: 512 MB, noch frei: 512 MB/);
  assert.match(overBody, /id="quota-size"[^>]*value="1"/);
  assert.match(overBody, /<option value="GB" selected>/);

  // usage: what the mailbox holds (carl holds 20 000 000 bytes)
  const below = await postQuota(anna, CARL, { size: '10', unit: 'MB' });
  const belowBody = await below.text();
  assert.equal(below.status, 409);
  assert.ok(testidsOf(belowBody).includes('quota-error-usage'));
  assert.match(belowBody, /belegt schon 19,1 MB/);

  // quota_required: removing in a domain with a budget (the page does not offer it; the POST is answered all the same)
  a.fake.mailbox('carl@alpha.test')!.quotaBytes = 100 * MiB;
  const remove = await postQuota(anna, CARL, {}, true);
  assert.equal(remove.status, 409);
  assert.ok(testidsOf(await remove.text()).includes('quota-error-quota_required'));
  assert.equal(a.fake.mailbox('carl@alpha.test')!.quotaBytes, 100 * MiB);

  // deactivated
  a.fake.mailbox('emil@alpha.test')!.status = 'deactivated';
  const deact = await postQuota(root, `${LIST}/emil@alpha.test`, { size: '1', unit: 'GB' });
  assert.equal(deact.status, 409);
  assert.ok(testidsOf(await deact.text()).includes('quota-error-deactivated'));

  // quota_off: the mailserver stopped doing quotas between loading the page and sending the form
  const token = await root.csrf(CARL);
  a.fake.quota = { enabled: false, defaultBytes: null };
  const off = await root.post(`${CARL}/quota`, { _csrf: token, size: '1', unit: 'GB' });
  assert.equal(off.status, 409);
  const offBody = await off.text();
  assert.ok(testidsOf(offBody).includes('quota-error-quota_off'));
  assert.ok(!testidsOf(offBody).includes('quota-form'), 'and the form is gone now');

  const refused = a.deps.db.prepare("SELECT outcome, detail FROM audit WHERE action LIKE 'mailbox.quota%' ORDER BY id").all();
  assert.deepEqual(refused.map((r) => ({ ...r })), [
    { outcome: 'failed', detail: 'budget' },
    { outcome: 'failed', detail: 'usage' },
    { outcome: 'failed', detail: 'quota_required' },
    { outcome: 'failed', detail: 'deactivated' },
    { outcome: 'failed', detail: 'quota_off' },
  ]);
});

test('v0.3 quota: a mailbox that fills up between loading the page and sending the form; an unreadable usage is a plain refusal, never a 500', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  a.fake.beforeQuotaCheck = (m) => {
    m.usedBytes = 3 * GiB;
  };
  const full = await postQuota(root, CARL, { size: '2', unit: 'GB' });
  assert.equal(full.status, 409);
  assert.match(await full.text(), /belegt schon 3 GB/);
  a.fake.beforeQuotaCheck = null;

  const unread = await postQuota(root, '/admin/domains/delta.test/mailboxes/nora@delta.test', { size: '2', unit: 'GB' });
  assert.equal(unread.status, 502);
  assert.ok(testidsOf(await unread.text()).includes('worker-error-COMMAND_FAILED'));
});

test('v0.3 quota: in a domain with a budget a domain admin must give a size at creation and finds no "remove"; a server admin keeps both', async () => {
  const a = await app();
  budget(a, 'alpha.test', 50 * GiB);
  a.fake.mailbox('carl@alpha.test')!.quotaBytes = GiB;
  const anna = await a.signIn('anna@alpha.test');
  const list = await (await anna.get(LIST)).text();
  assert.match(list, /<input[^>]*required[^>]*data-testid="create-size"/);
  assert.ok(testidsOf(list).includes('create-size-required'));
  const detail = await (await anna.get(CARL)).text();
  assert.ok(testidsOf(detail).includes('quota-form'));
  assert.ok(!testidsOf(detail).includes('quota-remove-form'));
  assert.ok(testidsOf(detail).includes('quota-budget-note'));

  // the worker's refusal when the size is left out anyway
  const before = a.fake.callsOf('mailbox.create').length;
  const res = await anna.post(LIST, { _csrf: await anna.csrf(LIST), local: 'neu', mode: 'link', delivery: 'own', size: '', unit: 'GB' });
  const body = await res.text();
  assert.equal(res.status, 409);
  assert.ok(testidsOf(body).includes('create-error-quota_required'));
  assert.match(body, /data-testid="create-local"/);
  assert.match(body, /value="neu"/);
  assert.equal(a.fake.callsOf('mailbox.create').length, before + 1);
  // with a size it is created with it
  const ok = await anna.post(LIST, { _csrf: await anna.csrf(LIST), local: 'neu', mode: 'link', delivery: 'own', size: '2', unit: 'GB' });
  assert.equal(ok.status, 201);
  assert.equal(a.fake.mailbox('neu@alpha.test')!.quotaBytes, 2 * GiB);

  const root = await a.signIn('root@ops.test');
  const rootList = await (await root.get(LIST)).text();
  assert.doesNotMatch(rootList, /<input[^>]*required[^>]*data-testid="create-size"/);
  assert.ok(testidsOf(await (await root.get(CARL)).text()).includes('quota-remove-form'));
});

test('v0.3 quota at creation: a size is checked at the field before the worker is asked; a server admin creates with it', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const bad = await root.post(LIST, { _csrf: await root.csrf(LIST), local: 'neu', mode: 'link', delivery: 'own', size: '5,5', unit: 'MB' });
  assert.equal(bad.status, 400);
  const body = await bad.text();
  assert.ok(testidsOf(body).includes('create-error-size_not_whole_mb'));
  assert.match(body, /id="create-size"[^>]*value="5,5"/);
  assert.equal(a.fake.callsOf('mailbox.create').length, 0);
  const ok = await root.post(LIST, { _csrf: await root.csrf(LIST), local: 'neu', mode: 'link', delivery: 'own', size: '1', unit: 'GB' });
  assert.equal(ok.status, 201);
  assert.equal(a.fake.callsOf('mailbox.create')[0]!.params.quotaBytes, GiB);
  assert.equal(Object.hasOwn(a.fake.callsOf('mailbox.create')[0]!.params, 'budgetBytes'), false);
  // without a size: no quota of its own
  await root.post(LIST, { _csrf: await root.csrf(LIST), local: 'neu2', mode: 'link', delivery: 'own', size: '', unit: 'GB' });
  assert.equal(Object.hasOwn(a.fake.callsOf('mailbox.create')[1]!.params, 'quotaBytes'), false);
});

test('v0.3 quota: a protected address offers a domain admin no quota form, and the POST is refused before the worker is called', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const page = `${LIST}/boss@alpha.test`;
  assert.ok(!testidsOf(await (await anna.get(page)).text()).includes('quota-form'));
  const token = await anna.csrf(page);
  for (const remove of [false, true]) {
    const before = a.fake.calls.length;
    const res = await anna.post(`${page}/quota${remove ? '/remove' : ''}`, { _csrf: token, size: '1', unit: 'GB' });
    assert.equal(res.status, 403);
    assert.equal(a.fake.calls.length, before, 'the worker saw no call');
  }
  const root = await a.signIn('root@ops.test');
  assert.ok(testidsOf(await (await root.get(page)).text()).includes('quota-form'));
});

test('v0.3 quota: a server admin who pushes the domain over its budget gets the change and a warning with the numbers', async () => {
  const a = await app();
  budget(a, 'alpha.test', GiB);
  const root = await a.signIn('root@ops.test');
  const res = await postQuota(root, CARL, { size: '2', unit: 'GB' });
  assert.equal(res.status, 303);
  assert.equal(a.fake.mailbox('carl@alpha.test')!.quotaBytes, 2 * GiB);
  const page = await (await root.get(CARL)).text();
  assert.ok(testidsOf(page).includes('flash-quota-over-budget'));
  assert.match(page, /2 GB vergeben, mehr als das Budget von 1 GB/);
});

/* ------------------------------------------------------------------ the list */

test('v0.3 quota in the list: "3,2 von 5 GB", "fast voll" from 90 %, "voll" from 100 %, nothing of the kind without a limit', async () => {
  const a = await app();
  const set = (local: string, used: number, quota: number | null) => {
    const m = a.fake.mailbox(`${local}@alpha.test`)!;
    m.usedBytes = used;
    m.quotaBytes = quota;
  };
  set('hugo', Math.round(3.2 * GiB), 5 * GiB);
  set('greta', Math.round(4.6 * GiB), 5 * GiB);
  set('finn', 5 * GiB, 5 * GiB);
  set('emil', 7 * GiB, null);
  const root = await a.signIn('root@ops.test');
  const body = await (await root.get(LIST)).text();
  const ids = testidsOf(body);
  assert.match(body, /data-testid="quota-usage-hugo@alpha\.test">3,2 von 5 GB</);
  assert.ok(!ids.includes('badge-nearly-full-hugo@alpha.test') && !ids.includes('badge-full-hugo@alpha.test'));
  assert.ok(ids.includes('badge-nearly-full-greta@alpha.test'));
  assert.match(body, /data-testid="badge-nearly-full-greta@alpha\.test">fast voll</);
  assert.ok(ids.includes('badge-full-finn@alpha.test') && !ids.includes('badge-nearly-full-finn@alpha.test'));
  assert.match(body, /data-testid="badge-full-finn@alpha\.test">voll</);
  assert.ok(!ids.includes('quota-usage-emil@alpha.test'));
  assert.ok(!ids.some((id) => id.endsWith('-emil@alpha.test') && /full/.test(id)));
  const en = await (await a.client({ cookie: `lang=en; ${root.cookieHeader()}` }).get(LIST)).text();
  assert.match(en, /3\.2 of 5 GB/);
  assert.match(en, />nearly full</);
});

/* ------------------------------------------------------------------ quotas off, older worker */

const NO_QUOTA: Array<[string, StartOptions['fake'], string]> = [
  ['quotas off on the mailserver', { quota: { enabled: false, defaultBytes: null } }, 'badge-quota-off'],
  ['quota state not readable', { quota: { enabled: null, defaultBytes: null } }, 'badge-quota-unknown'],
  ['a worker older than contract 1.3.0', { legacy: true }, 'badge-quota-unknown'],
];
for (const [name, fake, expected] of NO_QUOTA) {
  test(`v0.3 quota: ${name}: no size input anywhere, and the status panel says so`, async () => {
    const a = await app({ fake });
    const root = await a.signIn('root@ops.test');
    const detail = testidsOf(await (await root.get(CARL)).text());
    assert.ok(!detail.includes('quota-form') && !detail.includes('quota-panel'));
    const list = testidsOf(await (await root.get(LIST)).text());
    assert.ok(list.includes('create-form') && !list.includes('create-size'));
    const home = await (await root.get('/admin')).text();
    assert.ok(testidsOf(home).includes(expected), expected);
    if (expected === 'badge-quota-off') assert.match(home, /Der Mailserver läuft ohne Quota/);
  });
}

test('v0.3 quota: the status panel says quotas are on and names the server\'s default', async () => {
  const a = await app({ fake: { quota: { enabled: true, defaultBytes: 2 * GiB } } });
  const root = await a.signIn('root@ops.test');
  const home = await (await root.get('/admin')).text();
  assert.ok(testidsOf(home).includes('badge-quota-on'));
  assert.match(home, /Standard 2 GB/);
  const none = await app();
  const home2 = await (await (await none.signIn('root@ops.test')).get('/admin')).text();
  assert.match(home2, /ohne Grenze für Postfächer ohne eigene Quota/);
  // the mailbox page names where the limit comes from
  const carl = await (await root.get(CARL)).text();
  assert.match(carl, /data-testid="mailbox-quota">2 GB \(Standard des Servers\)</);
});

/* ------------------------------------------------------------------ the owner's page */

test('v0.3 quota: the owner\'s page shows usage and limit with a bar and offers no change', async () => {
  const a = await app();
  a.fake.mailbox('carl@alpha.test')!.quotaBytes = 50 * MiB;
  const c = a.client();
  await c.submit('/mailbox/login', '/mailbox/login', { address: 'carl@alpha.test', password: seedPassword('carl@alpha.test') });
  const res = await c.get('/mailbox');
  assert.equal(res.status, 200);
  const body = await res.text();
  const ids = testidsOf(body);
  assert.ok(ids.includes('mailbox-usage') && ids.includes('mailbox-usage-meter'));
  assert.match(body, /data-testid="mailbox-usage-text">19,1 von 50 MB</);
  assert.match(body, /<meter[^>]*min="0"[^>]*max="52428800"[^>]*value="20000000"/);
  assert.match(body, /abgewiesen oder an den Absender zurückgeschickt/);
  assert.doesNotMatch(body, /action="[^"]*quota/);
  assert.ok(!ids.includes('quota-form'));
  assert.equal(a.fake.callsOf('mailbox.get').at(-1)!.actor.kind, 'mailbox', 'read as the mailbox itself');
});

test('v0.3 quota: the owner\'s page without a limit shows the usage only; without an answer from the worker it shows nothing of it', async () => {
  const a = await app();
  const c = a.client();
  await c.submit('/mailbox/login', '/mailbox/login', { address: 'dora@alpha.test', password: seedPassword('dora@alpha.test') });
  const body = await (await c.get('/mailbox')).text();
  const ids = testidsOf(body);
  assert.ok(ids.includes('mailbox-usage') && ids.includes('mailbox-usage-nolimit') && !ids.includes('mailbox-usage-meter'));
  assert.match(body, /23,8 MB belegt/);
  a.fake.failNext('mailbox.get', 'unreachable');
  const res = await c.get('/mailbox');
  assert.equal(res.status, 200);
  assert.ok(!testidsOf(await res.text()).includes('mailbox-usage'));
});
