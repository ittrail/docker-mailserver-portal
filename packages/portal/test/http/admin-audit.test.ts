/**
 * The Protokoll page names each action in plain words (the code stays
 * at hand), shows details labelled, survives codes it does not know, offers readable
 * names in the action filter, and a sign-out records the role the session had.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, testidsOf, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';
import { audit, AUDIT_ACTIONS, type AuditAction } from '../../src/db/audit.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(): Promise<TestApp> {
  const a = await startApp();
  apps.push(a);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', a.clock.now());
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', a.clock.now());
  return a;
}

const AT = new Date('2026-11-26T09:00:00Z');
function entry(a: TestApp, action: string, outcome: string, detail: string | null, extra: { role?: string; target?: string } = {}): number {
  audit(a.deps.db, AT, {
    actor: 'root@ops.test',
    role: extra.role ?? 'server_admin',
    ip: '192.0.2.1',
    action: action as AuditAction,
    target: extra.target ?? 'alpha.test',
    outcome,
    detail,
  });
  return (a.deps.db.prepare('SELECT max(id) AS id FROM audit').get() as { id: number }).id;
}

/** The element with this testid, nested ones of the same tag included. */
function element(body: string, testid: string): string {
  const at = body.indexOf(`data-testid="${testid}"`);
  assert.ok(at >= 0, `no ${testid}`);
  const open = body.lastIndexOf('<', at);
  const tag = /^<([a-z0-9]+)/.exec(body.slice(open))![1]!;
  const re = new RegExp(`<(/?)${tag}\\b[^>]*>`, 'g');
  re.lastIndex = open;
  let depth = 0;
  for (let m = re.exec(body); m; m = re.exec(body)) {
    depth += m[1] ? -1 : 1;
    if (depth === 0) return body.slice(open, m.index + m[0].length);
  }
  throw new Error(`${testid} not closed`);
}
const textOf = (s: string) =>
  s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();

test('a row names the action in plain words, keeps the code in a title and in the raw data, and labels the detail', async () => {
  const a = await app();
  const id = entry(a, 'domain.limit', 'refused', 'limit');
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin/audit')).text();
  const row = element(page, `audit-row-${id}`);
  assert.match(row, /<span title="domain\.limit" data-testid="audit-action-\d+">Postfach-Limit gesetzt<\/span>/);
  assert.equal(textOf(element(row, `audit-detail-${id}`)), 'Grund ungültiger Wert');
  assert.match(element(row, `audit-detail-${id}`), /^<dl class="audit-detail"/);
  const rawData = element(row, `audit-raw-${id}`);
  assert.match(rawData, /^<details/);
  assert.match(textOf(rawData), /^Rohdaten domain\.limit refused limit$/);
  // the row's text still holds the code, as the browser and security tests read it
  assert.ok(textOf(row).includes('domain.limit'));

  root.cookies.set('lang', 'en');
  const en = await (await root.get('/admin/audit')).text();
  const enRow = element(en, `audit-row-${id}`);
  assert.match(enRow, /<span title="domain\.limit" data-testid="audit-action-\d+">Mailbox limit set<\/span>/);
  assert.equal(textOf(element(enRow, `audit-detail-${id}`)), 'Reason invalid value');
  assert.match(textOf(element(enRow, `audit-raw-${id}`)), /^Raw data /);
});

test('a lost mail: kind, recipient, attempts and error labelled; the raw line stays complete', async () => {
  const a = await app();
  const id = entry(a, 'mail.failed', 'failed', 'kind=admin_link to=p…l@e…e.test attempts=4 error=connection', { target: 'm@alpha.test' });
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin/audit?action=mail.failed')).text();
  const row = element(page, `audit-row-${id}`);
  assert.equal(textOf(element(row, `audit-detail-${id}`)), 'Mail Link vom Admin An p…l@e…e.test Versuche 4 Fehler keine Verbindung');
  assert.ok(textOf(row).includes('mail.failed'));
  assert.ok(textOf(row).includes('kind=admin_link to=p…l@e…e.test attempts=4 error=connection'));
});

test('an unknown action or detail shows the raw text and the page still answers', async () => {
  const a = await app();
  const legacy = entry(a, 'legacy.thing', 'ok', 'x=1 <b>bold</b>');
  const odd = entry(a, 'mailbox.create', 'refused', 'NEW_CODE');
  const root = await a.signIn('root@ops.test');
  const res = await root.get('/admin/audit');
  assert.equal(res.status, 200);
  const page = await res.text();
  const row = element(page, `audit-row-${legacy}`);
  assert.match(row, /<span class="mono" data-testid="audit-action-\d+">legacy\.thing<\/span>/);
  assert.equal(textOf(element(row, `audit-detail-raw-${legacy}`)), 'x=1 <b>bold</b>');
  assert.ok(!page.includes('<b>bold</b>'), 'escaped');
  assert.doesNotMatch(row, /data-testid="audit-detail-\d+"/);
  const oddRow = element(page, `audit-row-${odd}`);
  assert.match(oddRow, /Postfach angelegt/);
  assert.equal(textOf(element(oddRow, `audit-detail-raw-${odd}`)), 'NEW_CODE');
  // the filter offers the unknown code under its own name
  assert.match(element(page, 'audit-filter-action'), /<option value="legacy\.thing" >legacy\.thing<\/option>/);
});

test('the action filter lists readable names, sorted by name, with the codes as values; filtering still works', async () => {
  const a = await app();
  entry(a, 'domain.add', 'ok', 'mail2026');
  entry(a, 'domain.limit', 'ok', '7');
  entry(a, 'mailbox.create', 'ok', 'link');
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin/audit?action=domain.limit')).text();
  const select = element(page, 'audit-filter-action');
  const options = [...select.matchAll(/<option value="([^"]*)" ?(selected)?>([^<]*)<\/option>/g)].map((m) => ({ value: m[1]!, selected: m[2] === 'selected', label: m[3]! }));
  assert.deepEqual(options[0], { value: '', selected: false, label: 'Alle Aktionen' });
  const rest = options.slice(1);
  assert.deepEqual(rest.map((o) => o.label), [...rest.map((o) => o.label)].sort((x, y) => x.localeCompare(y, 'de')), 'sorted by name');
  assert.deepEqual(rest.find((o) => o.value === 'domain.add'), { value: 'domain.add', selected: false, label: 'Domain angelegt' });
  assert.deepEqual(rest.find((o) => o.value === 'domain.limit'), { value: 'domain.limit', selected: true, label: 'Postfach-Limit gesetzt' });
  assert.ok(rest.some((o) => o.value === 'mail.failed' && o.label === 'Mail nicht zugestellt'), 'always offered');
  assert.ok(rest.some((o) => o.value === 'admin.signin'), 'the sign-in just made');
  const rows = testidsOf(page).filter((t) => /^audit-row-\d+$/.test(t));
  assert.equal(rows.length, 1, 'only the limit row');
});

test('every known action is accepted by the filter, including those with a digit (fail2ban.*)', async () => {
  const a = await app();
  entry(a, 'fail2ban.thresholds_set', 'ok', null);
  const root = await a.signIn('root@ops.test');
  const offered = [...element(await (await root.get('/admin/audit')).text(), 'audit-filter-action').matchAll(/<option value="([^"]+)"/g)].map((m) => m[1]!);
  assert.ok(offered.includes('fail2ban.thresholds_set'), 'offered once it is in the log');
  for (const action of AUDIT_ACTIONS) {
    const page = await (await root.get(`/admin/audit?action=${encodeURIComponent(action)}`)).text();
    assert.doesNotMatch(page, /data-testid="filter-error-action"/, action);
  }
  const page = await (await root.get('/admin/audit?action=fail2ban.thresholds_set')).text();
  assert.equal(testidsOf(page).filter((t) => /^audit-row-\d+$/.test(t)).length, 1, 'the thresholds row is found');
});

test('sign-out records the role the session had; a row without a role shows none', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const out = await root.post('/admin/logout', { _csrf: await root.csrf('/admin') });
  assert.equal(out.status, 303);
  const anna = await a.signIn('anna@alpha.test');
  await anna.post('/admin/logout', { _csrf: await anna.csrf('/admin') });
  const rows = a.deps.db.prepare("SELECT actor, role FROM audit WHERE action = 'admin.signout' ORDER BY id").all() as Array<{ actor: string; role: string }>;
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { actor: 'root@ops.test', role: 'server_admin' },
      { actor: 'anna@alpha.test', role: 'domain_admin' },
    ],
  );

  const none = entry(a, 'admin.signin', 'refused', 'email_not_verified', { role: 'none', target: 'x@example.test' });
  const again = await a.signIn('root@ops.test');
  const page = await (await again.get('/admin/audit')).text();
  assert.ok(!page.includes('ohne Rolle'));
  assert.doesNotMatch(element(page, `audit-row-${none}`), /data-testid="audit-role-/);
  const signout = (a.deps.db.prepare("SELECT id FROM audit WHERE action = 'admin.signout' ORDER BY id LIMIT 1").get() as { id: number }).id;
  assert.equal(textOf(element(page, `audit-role-${signout}`)), 'Server-Admin');
  assert.match(element(page, `audit-row-${signout}`), /Admin-Abmeldung/);
});
