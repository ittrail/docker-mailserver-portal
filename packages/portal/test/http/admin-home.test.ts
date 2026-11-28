/**
 * The overview shows problems as counters, each a link (server
 * admin: DNS errors of all domains, banned addresses; domain admin: only their domains, no
 * counter for a page they cannot open), stays fast when the worker is slow or down, and
 * names each version: portal, mailserver service (worker), mailserver.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { startApp, testidsOf, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';
import { saveDnsReport } from '../../src/db/dns.js';
import type { DomainReport } from '../../src/dns/check.js';
import { PORTAL_VERSION } from '../../src/version.js';
import { OVERVIEW_TIMEOUT_MS } from '../../src/pages/admin-home.js';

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

function stored(a: TestApp, domain: string, state: 'green' | 'yellow' | 'red' | 'elsewhere' | 'missing'): void {
  const level = state === 'yellow' ? 'yellow' : state === 'green' ? 'green' : 'red';
  const report: DomainReport = {
    domain,
    checkedAt: '2026-11-26T08:00:00.000Z',
    overall: state === 'elsewhere' || state === 'missing' ? 'info' : level,
    mailRunsHere: state !== 'elsewhere' && state !== 'missing',
    inPublicDns: state !== 'missing',
    results: [{ check: 'dmarc', level, reason: level === 'red' ? 'dmarc_none' : 'dmarc_no_rua', name: `_dmarc.${domain}`, expected: '', actual: [], answeredBy: '' }],
  };
  saveDnsReport(a.deps.db, report);
}

/** The element with this testid, up to its own end tag. */
function element(body: string, testid: string): string {
  const at = body.indexOf(`data-testid="${testid}"`);
  assert.ok(at >= 0, `no ${testid}`);
  const open = body.lastIndexOf('<', at);
  const tag = /^<([a-z0-9]+)/.exec(body.slice(open))![1]!;
  return body.slice(open, body.indexOf(`</${tag}>`, at) + tag.length + 3);
}
/** The text as a screen reader gets it: tags and aria-hidden marks gone. */
const textOf = (s: string) =>
  s
    .replace(/<span[^>]*aria-hidden="true"[^>]*>[^<]*<\/span>/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
const counters = (body: string) => testidsOf(body).filter((id) => id.startsWith('counter-'));

test('server admin: each version with its label; the configuration block stays, below the counters', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin')).text();
  assert.equal(textOf(element(page, 'version-portal')), PORTAL_VERSION);
  assert.equal(textOf(element(page, 'version-worker')), 'fake-1.0.0');
  assert.equal(textOf(element(page, 'version-mailserver')), 'v16.0.1');
  assert.match(page, /<dt>Version des Portals<\/dt>\s*<dd class="mono" data-testid="version-portal">/);
  assert.match(page, /<dt>Version des Mailserver-Dienstes<\/dt>\s*<dd class="mono" data-testid="version-worker">/);
  assert.match(page, /<dt>Version des Mailservers<\/dt>\s*<dd class="mono" data-testid="version-mailserver">/);
  assert.match(page, /data-testid="badge-mailserver"/);
  assert.match(page, /data-testid="badge-readonly"/);
  assert.ok(page.indexOf('data-testid="home-counters"') < page.indexOf('data-testid="server-status"'), 'counters first');
  root.cookies.set('lang', 'en');
  const en = await (await root.get('/admin')).text();
  assert.match(en, /<dt>Portal version<\/dt>/);
  assert.match(en, /<dt>Mailserver service version<\/dt>/);
  assert.match(en, /<dt>Mailserver version<\/dt>/);
});

test('server admin: DNS errors n of m link to the filtered list, banned addresses to the bans page', async () => {
  const a = await app();
  stored(a, 'alpha.test', 'green');
  stored(a, 'beta.test', 'red');
  stored(a, 'gamma.test', 'red');
  stored(a, 'delta.test', 'yellow');
  stored(a, 'eta.test', 'missing');
  stored(a, 'theta.test', 'elsewhere');
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin')).text();
  const domains = await (await root.get('/admin/domains')).text();
  const total = testidsOf(domains).filter((id) => id.startsWith('domain-row-')).length;
  // v0.3: two storage counters after the existing three
  assert.deepEqual(counters(page), ['counter-dns-red', 'counter-dns-yellow', 'counter-bans', 'counter-nearly-full', 'counter-over-budget']);

  const red = element(page, 'counter-dns-red');
  assert.match(red, /^<a [^>]*href="\/admin\/domains\?dns=red"/);
  assert.equal(textOf(red), `2 DNS fehlerhaft von ${total} Domains`, '"missing" and "elsewhere" are not errors');
  const yellow = element(page, 'counter-dns-yellow');
  assert.match(yellow, /href="\/admin\/domains\?dns=yellow"/);
  assert.equal(textOf(yellow), `1 DNS prüfen von ${total} Domains`);
  const bans = element(page, 'counter-bans');
  assert.match(bans, /href="\/admin\/fail2ban"/);
  assert.equal(textOf(bans), `${a.fake.state.bans.length} Gesperrte Adressen über alle Jails`);
  // the list the counter links to holds exactly the counted domains
  const filtered = await (await root.get('/admin/domains?dns=red')).text();
  assert.deepEqual(testidsOf(filtered).filter((id) => id.startsWith('domain-row-')), ['domain-row-beta.test', 'domain-row-gamma.test']);
});

test('zero is calm, non-zero stands out, and not by colour alone', async () => {
  const a = await app();
  stored(a, 'beta.test', 'red');
  a.fake.state.bans = [];
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin')).text();
  const red = element(page, 'counter-dns-red');
  const yellow = element(page, 'counter-dns-yellow');
  const bans = element(page, 'counter-bans');
  assert.match(red, /class="counter counter-alert counter-red" [^>]*data-state="attention"/);
  // the cue besides colour: a mark and a heavier number, both in the markup and the stylesheet
  assert.match(red, /<span class="counter-mark" aria-hidden="true">!<\/span>/);
  assert.match(yellow, /class="counter" [^>]*data-state="zero"/);
  assert.doesNotMatch(yellow, /counter-mark/);
  assert.match(bans, /class="counter" [^>]*data-state="zero"/);
  assert.equal(textOf(bans).startsWith('0 '), true);
  // the stylesheet: a wider edge and a heavier, larger number for a count above zero
  const css = readFileSync(path.resolve(__dirname, '../../../public/style.css'), 'utf8').replace(/\r\n/g, '\n');
  assert.match(css, /\.counter-alert \{ border-left-width: 7px; \}/);
  assert.match(css, /\.counter-alert \.counter-value \{ font-size: 2rem; font-weight: 700; \}/);
  assert.match(css, /\.counter-mark \{[^}]*border: 2px solid currentColor;/);
});

test('worker down: the overview still answers; counters show a dash and keep their link; the portal version stays', async () => {
  const a = await app();
  a.fake.unreachable = true;
  const root = await a.signIn('root@ops.test');
  const res = await root.get('/admin');
  assert.equal(res.status, 200);
  const page = await res.text();
  assert.match(page, /data-testid="worker-unreachable"/);
  assert.equal(textOf(element(page, 'version-portal')), PORTAL_VERSION);
  assert.doesNotMatch(page, /data-testid="version-worker"/);
  for (const [id, href] of [['counter-dns-red', '/admin/domains?dns=red'], ['counter-dns-yellow', '/admin/domains?dns=yellow'], ['counter-bans', '/admin/fail2ban']] as const) {
    const c = element(page, id);
    assert.match(c, new RegExp(`href="${href.replace(/[?]/g, '\\?')}"`), id);
    assert.match(c, /data-state="unavailable"/, id);
    assert.match(textOf(c), /^– /, `${id} shows a dash`);
    assert.match(textOf(c), /gerade nicht verfügbar/, id);
  }
});

test('worker slow: the overview gives up after the short timeout instead of waiting', async () => {
  const a = await app();
  stored(a, 'beta.test', 'red');
  a.fake.taskLatencyMs['fail2ban.bans.list'] = 20_000;
  a.fake.taskLatencyMs['status.get'] = 20_000;
  const root = await a.signIn('root@ops.test');
  const started = Date.now();
  const page = await (await root.get('/admin')).text();
  const ms = Date.now() - started;
  assert.ok(ms < OVERVIEW_TIMEOUT_MS + 1000, `answered in ${ms} ms`);
  assert.match(element(page, 'counter-bans'), /data-state="unavailable"/);
  assert.match(element(page, 'counter-dns-red'), /data-state="attention"/, 'the domain list answered in time');
  assert.match(page, /data-testid="worker-unreachable"/);
});

test('cost: the server admin overview makes four worker reads, in parallel, each with the short timeout', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const before = a.fake.calls.length;
  await root.get('/admin');
  const calls = a.fake.calls.slice(before);
  // v0.3: the mailbox list for "mailboxes nearly full"
  assert.deepEqual(calls.map((c) => c.task).sort(), ['domains.list', 'fail2ban.bans.list', 'mailboxes.list', 'status.get']);
  assert.deepEqual(calls.find((c) => c.task === 'mailboxes.list')!.params, {});
  assert.ok(calls.every((c) => c.timeoutMs === OVERVIEW_TIMEOUT_MS), 'each with the short timeout');
  assert.deepEqual(calls.find((c) => c.task === 'fail2ban.bans.list')!.params, { page: 1, pageSize: 1 }, 'only the total is needed');
  assert.ok(OVERVIEW_TIMEOUT_MS <= 2000);
});

test('domain admin: counters only for their own domains, none for the bans page; the storage reads are bounded by the short timeout', async () => {
  const a = await app();
  stored(a, 'alpha.test', 'red');
  stored(a, 'beta.test', 'yellow');
  stored(a, 'gamma.test', 'red'); // not hers
  const anna = await a.signIn('anna@alpha.test');
  const before = a.fake.calls.length;
  const page = await (await anna.get('/admin')).text();
  // v0.3: the storage counters need the domains and mailboxes she sees, read as herself
  const calls = a.fake.calls.slice(before);
  assert.deepEqual(calls.map((c) => c.task).sort(), ['domains.list', 'mailboxes.list']);
  assert.ok(calls.every((c) => c.timeoutMs === OVERVIEW_TIMEOUT_MS && c.actor.kind === 'domain_admin'));
  assert.deepEqual(counters(page), ['counter-dns-red', 'counter-dns-yellow', 'counter-nearly-full', 'counter-over-budget']);
  assert.equal(textOf(element(page, 'counter-dns-red')), '1 DNS fehlerhaft von 2 Domains');
  assert.equal(textOf(element(page, 'counter-dns-yellow')), '1 DNS prüfen von 2 Domains');
  assert.match(element(page, 'counter-dns-red'), /href="\/admin\/domains\?dns=red"/);
  assert.doesNotMatch(page, /href="\/admin\/fail2ban"/);
  assert.match(page, /data-testid="home-domain-list"/);
  assert.ok(page.indexOf('data-testid="home-counters"') < page.indexOf('data-testid="home-domain-list"'));
  anna.cookies.set('lang', 'en');
  const en = await (await anna.get('/admin')).text();
  assert.equal(textOf(element(en, 'counter-dns-red')), '1 DNS faulty of 2 domains');
});
