/**
 * The domain list can be searched and filtered by DNS state
 * (a GET form, state in the URL, "n von m Domains"); its badge names the failed checks;
 * "mail runs elsewhere" and "not in public DNS" are notes with their own label, not errors,
 * and their single checks are shown as not rated.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, testidsOf, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';
import { saveDnsReport } from '../../src/db/dns.js';
import type { CheckResult, DomainReport, Level } from '../../src/dns/check.js';
import { operatorDomain } from '../fake-dns.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(): Promise<TestApp> {
  const a = await startApp();
  apps.push(a);
  const now = a.clock.now();
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', now);
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', now);
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'beta.test', 'root@ops.test', now);
  return a;
}

type Row = [CheckResult['check'], Level, string];
const GREEN: Row[] = [['mx', 'green', 'mx_ok'], ['spf', 'green', 'spf_ok'], ['dkim', 'green', 'dkim_ok'], ['dmarc', 'green', 'dmarc_ok']];

function report(domain: string, rows: Row[], extra: Partial<DomainReport> = {}): DomainReport {
  const results = rows.map(([check, level, reason]) => ({ check, level, reason, name: domain, expected: '', actual: [], answeredBy: '192.0.2.53' }));
  const rank = { info: 0, green: 1, yellow: 2, red: 3 } as const;
  const overall = results.reduce<Level>((w, r) => (rank[r.level] > rank[w] ? r.level : w), 'green');
  return { domain, checkedAt: '2026-11-26T08:00:00.000Z', overall, mailRunsHere: true, inPublicDns: true, results, ...extra };
}

/** Stored checks: one domain per state. */
function seedStates(a: TestApp): void {
  const db = a.deps.db;
  saveDnsReport(db, report('alpha.test', GREEN));
  saveDnsReport(db, report('beta.test', [['mx', 'green', 'mx_ok'], ['spf', 'green', 'spf_ok'], ['dkim', 'red', 'dkim_none'], ['dmarc', 'green', 'dmarc_ok']]));
  saveDnsReport(db, report('gamma.test', [['mx', 'green', 'mx_ok'], ['spf', 'yellow', 'spf_neutral_all'], ['dkim', 'green', 'dkim_ok'], ['dmarc', 'yellow', 'dmarc_no_rua']]));
  saveDnsReport(db, report('delta.test', [['mx', 'red', 'mx_elsewhere'], ['spf', 'red', 'spf_none'], ['dkim', 'red', 'dkim_none'], ['dmarc', 'red', 'dmarc_none']], { overall: 'info', mailRunsHere: false }));
  saveDnsReport(db, report('eta.test', [['mx', 'red', 'mx_none'], ['spf', 'red', 'spf_none'], ['dkim', 'red', 'dkim_none'], ['dmarc', 'red', 'dmarc_none']], { overall: 'info', mailRunsHere: false, inPublicDns: false }));
}

/** The element with this testid, up to its own end tag (badges and paragraphs hold no nesting of their kind). */
function element(body: string, testid: string): string {
  const at = body.indexOf(`data-testid="${testid}"`);
  assert.ok(at >= 0, `no ${testid}`);
  const open = body.lastIndexOf('<', at);
  const tag = /^<([a-z0-9]+)/.exec(body.slice(open))![1]!;
  return body.slice(open, body.indexOf(`</${tag}>`, at) + tag.length + 3);
}
const textOf = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const rowsOf = (body: string) => testidsOf(body).filter((id) => id.startsWith('domain-row-')).map((id) => id.slice('domain-row-'.length));

test('list: the badge names the failed checks; "elsewhere" and "missing" have labels of their own', async () => {
  const a = await app();
  seedStates(a);
  const root = await a.signIn('root@ops.test');
  const de = await (await root.get('/admin/domains')).text();
  assert.equal(textOf(element(de, 'dns-light-alpha.test-green')), 'DNS in Ordnung');
  assert.equal(textOf(element(de, 'dns-light-beta.test-red')), 'DKIM fehlt');
  assert.match(element(de, 'dns-light-beta.test-red'), /class="badge badge-red"/);
  assert.equal(textOf(element(de, 'dns-light-gamma.test-yellow')), 'SPF und DMARC prüfen');
  assert.equal(textOf(element(de, 'dns-light-delta.test-info')), 'Mail läuft woanders');
  assert.equal(textOf(element(de, 'dns-light-eta.test-missing')), 'nicht im öffentlichen DNS');
  assert.doesNotMatch(element(de, 'dns-light-eta.test-missing'), /badge-red/);
  assert.equal(textOf(element(de, 'dns-light-epsilon.test-none')), 'nicht geprüft');
  root.cookies.set('lang', 'en');
  const en = await (await root.get('/admin/domains')).text();
  root.cookies.set('lang', 'de');
  assert.equal(textOf(element(en, 'dns-light-beta.test-red')), 'DKIM is missing');
  assert.equal(textOf(element(en, 'dns-light-gamma.test-yellow')), 'check SPF and DMARC');
  assert.equal(textOf(element(en, 'dns-light-eta.test-missing')), 'not in public DNS');
  // the domain's own page says the same
  const eta = await (await root.get('/admin/domains/eta.test')).text();
  assert.equal(textOf(element(eta, 'dns-light-eta.test-missing')), 'nicht im öffentlichen DNS');
});

test('list filter: a GET form whose state lives in the URL; "n von m Domains"; search by part of the name', async () => {
  const a = await app();
  seedStates(a);
  const root = await a.signIn('root@ops.test');
  const all = await (await root.get('/admin/domains')).text();
  const total = rowsOf(all).length;
  assert.ok(total >= 10, `seeded domains: ${total}`);
  const form = element(all, 'domain-filter-form').slice(0, 200);
  assert.match(form, /<form method="get" action="\/admin\/domains"/);
  assert.match(all, /<input type="search" id="domain-q" name="q" value=""[^>]*data-testid="domain-filter-q"/);
  assert.match(all, /<select id="domain-dns" name="dns" data-testid="domain-filter-dns">/);
  assert.equal(textOf(element(all, 'domain-count')), `${total} von ${total} Domains`);
  assert.doesNotMatch(all, /data-testid="domain-filter-clear"/);

  const red = await (await root.get('/admin/domains?dns=red')).text();
  assert.deepEqual(rowsOf(red), ['beta.test']);
  assert.equal(textOf(element(red, 'domain-count')), `1 von ${total} Domains`);
  assert.match(red, /<option value="red" selected>DNS fehlerhaft<\/option>/);
  assert.match(red, /data-testid="domain-filter-clear"/);

  assert.deepEqual(rowsOf(await (await root.get('/admin/domains?dns=yellow')).text()), ['gamma.test']);
  assert.deepEqual(rowsOf(await (await root.get('/admin/domains?dns=green')).text()), ['alpha.test']);
  assert.deepEqual(rowsOf(await (await root.get('/admin/domains?dns=elsewhere')).text()), ['delta.test']);
  assert.deepEqual(rowsOf(await (await root.get('/admin/domains?dns=missing')).text()), ['eta.test']);
  const none = rowsOf(await (await root.get('/admin/domains?dns=none')).text());
  assert.equal(none.length, total - 5);
  assert.ok(!none.includes('alpha.test') && none.includes('epsilon.test'));

  const search = await (await root.get('/admin/domains?q=ETA')).text();
  assert.deepEqual(rowsOf(search), ['beta.test', 'eta.test', 'theta.test', 'zeta.test']);
  assert.match(search, /name="q" value="eta"/);
  assert.deepEqual(rowsOf(await (await root.get('/admin/domains?q=eta&dns=red')).text()), ['beta.test']);

  const nothing = await (await root.get('/admin/domains?q=nosuchname')).text();
  assert.deepEqual(rowsOf(nothing), []);
  assert.equal(textOf(element(nothing, 'domain-count')), `0 von ${total} Domains`);
  assert.match(nothing, /data-testid="domains-none-match"/);

  // a state the form does not offer is ignored, not an error; the page escapes what it echoes
  const odd = await root.get('/admin/domains?dns=%3Cb%3E&q=%3Cx%3E');
  assert.equal(odd.status, 200);
  const oddBody = await odd.text();
  assert.ok(!oddBody.includes('<x>') && !oddBody.includes('<b>'));
  assert.equal(a.fake.writeCalls().length, 0, 'a GET changes nothing');
});

test('list filter for a domain admin: only their domains, counted the same way; English', async () => {
  const a = await app();
  seedStates(a);
  const anna = await a.signIn('anna@alpha.test');
  const own = await (await anna.get('/admin/domains')).text();
  assert.deepEqual(rowsOf(own), ['alpha.test', 'beta.test']);
  assert.equal(textOf(element(own, 'domain-count')), '2 von 2 Domains');
  anna.cookies.set('lang', 'en');
  const red = await (await anna.get('/admin/domains?dns=red')).text();
  anna.cookies.set('lang', 'de');
  assert.deepEqual(rowsOf(red), ['beta.test']);
  assert.equal(textOf(element(red, 'domain-count')), '1 of 2 domains');
  const one = await (await anna.get('/admin/domains?q=alpha')).text();
  assert.equal(textOf(element(one, 'domain-count')), '1 von 2 Domains');
});

test('DNS tab, mail runs elsewhere: every check "nicht bewertet", none red, the banner says why', async () => {
  const a = await app();
  operatorDomain(a.dns, 'alpha.test', a.fake.state.dkim['alpha.test']!.active!);
  a.dns.setMx('alpha.test', [10, 'mx.elsewhere.test']);
  a.dns.txtRecords.delete('_dmarc.alpha.test');
  const root = await a.signIn('root@ops.test');
  const run = await root.submit('/admin/domains/alpha.test/dns', '/admin/domains/alpha.test/dns/check', {});
  assert.equal(run.status, 303);
  const page = await (await root.get('/admin/domains/alpha.test/dns')).text();
  assert.match(element(page, 'flash-dns-checked'), /class="flash flash-ok"/);
  assert.match(page, /data-testid="dns-not-here"/);
  assert.doesNotMatch(page, /data-testid="dns-missing"/);
  assert.match(page, /data-testid="dns-light-alpha\.test-info"/);
  for (const c of ['mx', 'spf', 'dkim', 'dmarc']) {
    const id = testidsOf(page).find((x) => x.startsWith(`level-${c}-`));
    assert.ok(id, `level badge of ${c}`);
    const badge = element(page, id);
    assert.match(badge, /class="badge badge-muted"/, `${c} is shown neutral`);
    assert.match(badge, /data-rated="no"/);
    assert.equal(textOf(badge), 'nicht bewertet');
  }
  // the computed level stays in the testid (the browser tests read it)
  assert.match(page, /data-testid="level-mx-red"/);
  assert.match(page, /data-testid="level-spf-green"/);
  assert.doesNotMatch(page.slice(page.indexOf('data-testid="dns-records"')), /badge-red|fehlt oder falsch/);
});

test('DNS tab and page, a domain public DNS does not know: own banner and label, not rated, not an error', async () => {
  const a = await app();
  a.dns.missing.add('alpha.test');
  const anna = await a.signIn('anna@alpha.test');
  await anna.submit('/admin/domains/alpha.test/dns', '/admin/domains/alpha.test/dns/check', {});
  const page = await (await anna.get('/admin/domains/alpha.test/dns')).text();
  assert.match(page, /data-testid="flash-dns-checked"/);
  assert.doesNotMatch(element(page, 'flash-dns-checked'), /flash-warn/);
  assert.match(page, /data-testid="dns-missing"/);
  assert.match(textOf(element(page, 'dns-missing')), /alpha\.test gibt es im öffentlichen DNS nicht/);
  assert.doesNotMatch(page, /data-testid="dns-not-here"/);
  assert.equal(textOf(element(page, 'dns-light-alpha.test-missing')), 'nicht im öffentlichen DNS');
  assert.equal((page.match(/data-rated="no"/g) ?? []).length, 4);
  const list = await (await anna.get('/admin/domains?dns=red')).text();
  assert.deepEqual(rowsOf(list), [], 'not counted as an error');
  assert.deepEqual(rowsOf(await (await anna.get('/admin/domains?dns=missing')).text()), ['alpha.test']);
  assert.deepEqual(rowsOf(await (await anna.get('/admin/domains?dns=elsewhere')).text()), [], 'nor as "mail runs elsewhere"');
});

test('DNS tab, mail runs here and a record is missing: rated, red, and the flash warns', async () => {
  const a = await app();
  operatorDomain(a.dns, 'alpha.test', a.fake.state.dkim['alpha.test']!.active!);
  a.dns.txtRecords.delete('_dmarc.alpha.test');
  const root = await a.signIn('root@ops.test');
  await root.submit('/admin/domains/alpha.test/dns', '/admin/domains/alpha.test/dns/check', {});
  const page = await (await root.get('/admin/domains/alpha.test/dns')).text();
  assert.match(element(page, 'flash-dns-checked'), /flash-warn/);
  assert.match(element(page, 'level-dmarc-red'), /class="badge badge-red"/);
  assert.equal(textOf(element(page, 'level-dmarc-red')), 'fehlt oder falsch');
  assert.doesNotMatch(page, /data-rated="no"/);
  assert.equal(textOf(element(page, 'dns-light-alpha.test-red')), 'DMARC fehlt');
});
