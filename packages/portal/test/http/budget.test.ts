/**
 * The storage budget of a domain: the storage block on the domain
 * page, setting it (server admins), the domain list, the mailbox list filtered to what the
 * block names, and two more counters on the overview.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, testidsOf, type StartOptions, type TestApp } from '../helpers.js';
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
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', now);
  return a;
}

const ALPHA = '/admin/domains/alpha.test';

function budget(a: TestApp, domain: string, bytes: number): void {
  storage.setBudget(a.deps.db, domain, bytes, 'root@ops.test', a.clock.now());
}

function quota(a: TestApp, address: string, bytes: number | null, used?: number): void {
  const m = a.fake.mailbox(address)!;
  m.quotaBytes = bytes;
  if (used !== undefined) m.usedBytes = used;
}

/** The text of the element with this testid, tags removed and spaces collapsed. */
function textOf(body: string, testid: string): string {
  const start = body.indexOf(`data-testid="${testid}"`);
  assert.ok(start >= 0, `no ${testid}`);
  const open = body.lastIndexOf('<', start);
  const tag = /^<([a-z0-9]+)/.exec(body.slice(open))![1]!;
  let depth = 0;
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'g');
  re.lastIndex = open;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return body.slice(open, re.lastIndex).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  throw new Error(`unclosed ${testid}`);
}

/* ------------------------------------------------------------------ the storage block */

test('v0.3 budget: the storage block shows used, assigned, budget, what is left, and names the mailboxes without a limit with a link to them', async () => {
  const a = await app();
  budget(a, 'alpha.test', 50 * GiB);
  quota(a, 'carl@alpha.test', 10 * GiB);
  quota(a, 'dora@alpha.test', 2 * GiB);
  const root = await a.signIn('root@ops.test');
  const body = await (await root.get(ALPHA)).text();
  const ids = testidsOf(body);
  for (const id of ['storage-block', 'storage-used', 'storage-used-meter', 'storage-assigned', 'storage-assigned-meter', 'storage-budget', 'storage-left', 'storage-unlimited']) assert.ok(ids.includes(id), id);
  assert.equal(textOf(body, 'storage-used'), '214,6 MB von 50 GB Budget');
  assert.equal(textOf(body, 'storage-assigned'), '12 GB 38 GB noch zu vergeben');
  assert.equal(textOf(body, 'storage-unlimited'), '7 Postfächer ohne Quota. Das Budget begrenzt sie nicht. anzeigen');
  assert.match(body, /href="\/admin\/domains\/alpha\.test\/mailboxes\?filter=unlimited" data-testid="storage-unlimited-link"/);

  // the link: the list filtered to those mailboxes
  const list = await (await root.get(`${ALPHA}/mailboxes?filter=unlimited`)).text();
  const rows = testidsOf(list).filter((id) => id.startsWith('mailbox-row-'));
  assert.equal(rows.length, 7);
  assert.ok(!rows.includes('mailbox-row-carl@alpha.test') && !rows.includes('mailbox-row-dora@alpha.test'));
  assert.ok(testidsOf(list).includes('mailbox-filter-unlimited'));
  assert.match(list, /href="\/admin\/domains\/alpha\.test\/mailboxes" data-testid="mailbox-filter-clear"/);
});

test('v0.3 budget: a domain without a budget shows used and assigned only', async () => {
  const a = await app();
  quota(a, 'carl@alpha.test', 10 * GiB);
  const root = await a.signIn('root@ops.test');
  const body = await (await root.get(ALPHA)).text();
  const ids = testidsOf(body);
  assert.ok(ids.includes('storage-used') && ids.includes('storage-assigned'));
  for (const id of ['storage-budget', 'storage-left', 'storage-used-meter', 'storage-assigned-meter']) assert.ok(!ids.includes(id), id);
  assert.equal(textOf(body, 'storage-used'), '214,6 MB');
  assert.equal(textOf(body, 'storage-assigned'), '10 GB');
  assert.equal(textOf(body, 'storage-unlimited'), '8 Postfächer ohne Quota. anzeigen');
});

test('v0.3 budget: an older worker without the sums shows what is used, and nothing it cannot know', async () => {
  const a = await app({ fake: { legacy: true } });
  const root = await a.signIn('root@ops.test');
  const body = await (await root.get(ALPHA)).text();
  const ids = testidsOf(body);
  assert.ok(ids.includes('storage-used'));
  assert.ok(!ids.includes('storage-assigned') && !ids.includes('storage-unlimited'));
});

/* ------------------------------------------------------------------ setting it */

test('v0.3 budget: a server admin sets and clears it, each audited with old and new value; the field refuses what is no size', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get(ALPHA)).text();
  for (const id of ['budget-form', 'budget-size', 'budget-unit', 'budget-submit']) assert.ok(testidsOf(page).includes(id), id);

  const set = await root.post(`${ALPHA}/budget`, { _csrf: await root.csrf(ALPHA), size: '50', unit: 'GB' });
  assert.equal(set.status, 303);
  assert.equal(set.headers.get('location'), ALPHA);
  assert.equal(storage.getBudget(a.deps.db, 'alpha.test')?.budgetBytes, 50 * GiB);
  const after1 = await (await root.get(ALPHA)).text();
  assert.ok(testidsOf(after1).includes('flash-budget-set'));
  assert.match(after1, /id="budget-size"[^>]*value="50"/);

  const big = await root.post(`${ALPHA}/budget`, { _csrf: await root.csrf(ALPHA), size: '2048', unit: 'GB' });
  assert.equal(big.status, 303, 'a budget may be larger than a quota');
  assert.equal(storage.getBudget(a.deps.db, 'alpha.test')?.budgetBytes, 2048 * GiB);

  const cleared = await root.post(`${ALPHA}/budget`, { _csrf: await root.csrf(ALPHA), size: '', unit: 'GB' });
  assert.equal(cleared.status, 303);
  assert.equal(storage.getBudget(a.deps.db, 'alpha.test'), null);
  assert.ok(testidsOf(await (await root.get(ALPHA)).text()).includes('flash-budget-cleared'));

  for (const [size, unit, code] of [
    ['5', 'MB', 'size_too_small'],
    ['viel', 'GB', 'size_not_a_number'],
    ['2000000', 'GB', 'size_too_large'],
    ['1', 'TB', 'size_unit'],
  ]) {
    const res = await root.post(`${ALPHA}/budget`, { _csrf: await root.csrf(ALPHA), size: size!, unit: unit! });
    assert.equal(res.status, 400, `${size} ${unit}`);
    const body = await res.text();
    assert.ok(testidsOf(body).includes(`budget-error-${code}`), `${size} ${unit} → ${code}`);
    assert.match(body, new RegExp(`id="budget-size"[^>]*value="${size}"`));
  }
  assert.equal(storage.getBudget(a.deps.db, 'alpha.test'), null);

  const rows = a.deps.db.prepare("SELECT outcome, detail FROM audit WHERE action = 'domain.budget_set' ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(rows.slice(0, 3), [
    { outcome: 'ok', detail: `none>${50 * GiB}` },
    { outcome: 'ok', detail: `${50 * GiB}>${2048 * GiB}` },
    { outcome: 'ok', detail: `${2048 * GiB}>none` },
  ]);
  assert.deepEqual(rows.slice(3).map((r) => r.outcome), ['refused', 'refused', 'refused', 'refused']);
  const audit = await (await root.get('/admin/audit')).text();
  assert.match(audit, /Speicher-Budget gesetzt/);
  assert.match(audit, /<dt>Vorher<\/dt><dd class="">kein Budget<\/dd>/);
});

test('a budget of "50.000" GB is refused as ambiguous, not saved as 50 GB; the message says how to write it', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const res = await root.post(`${ALPHA}/budget`, { _csrf: await root.csrf(ALPHA), size: '50.000', unit: 'GB' });
  assert.equal(res.status, 400);
  const body = await res.text();
  assert.ok(testidsOf(body).includes('budget-error-size_ambiguous'));
  assert.match(body, /Schreib Tausender ohne Punkt \(50000\)/);
  assert.match(body, /id="budget-size"[^>]*value="50\.000"/);
  assert.equal(storage.getBudget(a.deps.db, 'alpha.test'), null);
  assert.equal((await root.post(`${ALPHA}/budget`, { _csrf: await root.csrf(ALPHA), size: '50000', unit: 'GB' })).status, 303);
  assert.equal(storage.getBudget(a.deps.db, 'alpha.test')?.budgetBytes, 50000 * GiB);
  const rows = a.deps.db.prepare("SELECT outcome, detail FROM audit WHERE action = 'domain.budget_set' ORDER BY id").all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [
    { outcome: 'refused', detail: 'size_ambiguous' },
    { outcome: 'ok', detail: `none>${50000 * GiB}` },
  ]);
});

test('v0.3 budget: below what is assigned it is saved for a server admin, with a warning naming both', async () => {
  const a = await app();
  quota(a, 'carl@alpha.test', 10 * GiB);
  quota(a, 'dora@alpha.test', 2 * GiB);
  const root = await a.signIn('root@ops.test');
  const res = await root.post(`${ALPHA}/budget`, { _csrf: await root.csrf(ALPHA), size: '10', unit: 'GB' });
  assert.equal(res.status, 303);
  assert.equal(storage.getBudget(a.deps.db, 'alpha.test')?.budgetBytes, 10 * GiB);
  const page = await (await root.get(ALPHA)).text();
  assert.ok(testidsOf(page).includes('flash-budget-below-assigned'));
  assert.match(page, /12 GB vergeben, mehr als das neue Budget von 10 GB/);
  assert.ok(testidsOf(page).includes('storage-over'), 'and the block says the domain is over its budget');
});

test('v0.3 budget: a domain admin sees the block and cannot change the budget; the POST answers as the limit\'s POST does', async () => {
  const a = await app();
  budget(a, 'alpha.test', 50 * GiB);
  const anna = await a.signIn('anna@alpha.test');
  const page = await (await anna.get(ALPHA)).text();
  assert.ok(testidsOf(page).includes('storage-block') && testidsOf(page).includes('storage-budget'));
  assert.ok(!testidsOf(page).includes('budget-form'));
  const token = await anna.csrf(ALPHA);
  const limit = await anna.post(`${ALPHA}/limit`, { _csrf: token, limit: '5' });
  const res = await anna.post(`${ALPHA}/budget`, { _csrf: token, size: '1', unit: 'TB' });
  assert.equal(res.status, limit.status);
  assert.equal(res.status, 403);
  assert.equal(storage.getBudget(a.deps.db, 'alpha.test')?.budgetBytes, 50 * GiB);
});

/* ------------------------------------------------------------------ the domain list */

test('v0.3 budget in the domain list: used and budget per domain, a mark when assigned or used is above the budget, a filter for them', async () => {
  const a = await app();
  budget(a, 'alpha.test', 10 * GiB);
  quota(a, 'carl@alpha.test', 10 * GiB);
  quota(a, 'dora@alpha.test', 2 * GiB);
  budget(a, 'beta.test', 50 * GiB);
  budget(a, 'delta.test', 10 * MiB);
  quota(a, 'nora@delta.test', null, 20 * MiB);
  const root = await a.signIn('root@ops.test');
  const body = await (await root.get('/admin/domains')).text();
  const ids = testidsOf(body);
  assert.equal(textOf(body, 'domain-storage-alpha.test'), '214,6 MB belegt, Budget 10 GB');
  assert.equal(textOf(body, 'domain-storage-gamma.test'), '2 MB belegt');
  assert.ok(ids.includes('domain-over-budget-alpha.test'), 'more assigned than the budget');
  assert.ok(ids.includes('domain-over-budget-delta.test'), 'more used than the budget');
  assert.ok(!ids.includes('domain-over-budget-beta.test') && !ids.includes('domain-over-budget-gamma.test'));
  const over = await (await root.get('/admin/domains?storage=over')).text();
  assert.deepEqual(testidsOf(over).filter((id) => id.startsWith('domain-row-')), ['domain-row-alpha.test', 'domain-row-delta.test']);
});

/* ------------------------------------------------------------------ the overview */

test('v0.3 budget on the overview: "mailboxes nearly full" and "domains over budget", each a link; a domain admin\'s cover only their domains', async () => {
  const a = await app();
  quota(a, 'greta@alpha.test', 5 * GiB, Math.round(4.6 * GiB));
  quota(a, 'finn@alpha.test', GiB, GiB);
  quota(a, 'karl@gamma.test', GiB, GiB);
  budget(a, 'gamma.test', 10 * MiB);
  const root = await a.signIn('root@ops.test');
  const home = await (await root.get('/admin')).text();
  const ids = testidsOf(home);
  assert.ok(ids.includes('counter-nearly-full') && ids.includes('counter-over-budget'));
  assert.match(home, /data-testid="counter-nearly-full" data-state="attention"/);
  assert.match(home, /href="\/admin\/domains\?storage=full" data-testid="counter-nearly-full"/);
  assert.match(home, /href="\/admin\/domains\?storage=over" data-testid="counter-over-budget"/);
  assert.match(home, /<span class="counter-value">3<\/span>\s*<span class="counter-label">Postfächer fast voll<\/span>/);
  assert.match(home, /<span class="counter-value">1<\/span>\s*<span class="counter-label">Domains über Budget<\/span>/);

  // the link: domains with nearly full mailboxes, each with the way to them
  const full = await (await root.get('/admin/domains?storage=full')).text();
  assert.deepEqual(testidsOf(full).filter((id) => id.startsWith('domain-row-')), ['domain-row-alpha.test', 'domain-row-gamma.test']);
  assert.match(full, /href="\/admin\/domains\/alpha\.test\/mailboxes\?filter=full" data-testid="domain-nearly-full-alpha\.test">2 Postfächer fast voll</);
  const boxes = await (await root.get(`${ALPHA}/mailboxes?filter=full`)).text();
  assert.deepEqual(testidsOf(boxes).filter((id) => id.startsWith('mailbox-row-')).sort(), ['mailbox-row-finn@alpha.test', 'mailbox-row-greta@alpha.test']);

  const anna = await a.signIn('anna@alpha.test');
  const own = await (await anna.get('/admin')).text();
  assert.match(own, /<span class="counter-value">2<\/span>\s*<span class="counter-label">Postfächer fast voll<\/span>/);
  assert.match(own, /<span class="counter-value">0<\/span>\s*<span class="counter-label">Domains über Budget<\/span>/);
});
