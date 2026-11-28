/**
 * The group "Automatische Einrichtung (optional)" on a domain's DNS tab. Always
 * neutral; it never changes the domain's label or the counters.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';
import { MAIL_HOST, operatorDomain } from '../fake-dns.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(env: Record<string, string> = {}): Promise<TestApp> {
  const a = await startApp({ env });
  apps.push(a);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', a.clock.now());
  operatorDomain(a.dns, 'alpha.test', a.fake.state.dkim['alpha.test']!.active!);
  return a;
}

const DNS = '/admin/domains/alpha.test/dns';

function element(body: string, testid: string): string {
  const at = body.indexOf(`data-testid="${testid}"`);
  assert.ok(at >= 0, `no ${testid}`);
  const open = body.lastIndexOf('<', at);
  const tag = /^<([a-z0-9]+)/.exec(body.slice(open))![1]!;
  return body.slice(open, body.indexOf(`</${tag}>`, at) + tag.length + 3);
}
/** The value to copy: the code element of a record box. */
const valueOf = (s: string) => /<code[^>]*>([^<]*)<\/code>/.exec(s)?.[1] ?? '';
const textOf = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
/** The group from its heading to the end of its list. */
function group(body: string): string {
  const at = body.indexOf('data-testid="dns-setup"');
  return at < 0 ? '' : body.slice(at, body.indexOf('</section>', at));
}

test('before a check: the group lists what to enter, with no state', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get(DNS)).text();
  const g = group(page);
  assert.match(g, /<h2>Automatische Einrichtung \(optional\)<\/h2>/);
  assert.equal(valueOf(element(g, 'setup-value-autoconfig')), 'mailadmin.test.');
  assert.equal(valueOf(element(g, 'setup-value-autodiscover')), '0 0 443 mailadmin.test.');
  assert.equal(valueOf(element(g, 'setup-value-imaps')), `0 1 993 ${MAIL_HOST}.`);
  assert.equal(valueOf(element(g, 'setup-value-submissions')), `0 1 465 ${MAIL_HOST}.`);
  assert.doesNotMatch(g, /setup-value-pop3s/);
  assert.match(textOf(element(g, 'setup-record-autodiscover')), /SRV-Eintrag für _autodiscover\._tcp\.alpha\.test/);
  assert.doesNotMatch(g, /data-testid="setup-state-|data-testid="setup-unchecked"/);
});

test('after a check: present, missing and differs in the neutral style; the label and the counters stay green', async () => {
  const a = await app({ CLIENT_POP3: '995/tls' });
  a.dns.setCname('autoconfig.alpha.test', 'MailAdmin.Test.');
  a.dns.setSrv('_autodiscover._tcp.alpha.test', [0, 0, 443, 'autodiscover.elsewhere.test.']);
  a.dns.setSrv('_submissions._tcp.alpha.test', [0, 1, 465, MAIL_HOST]);
  const root = await a.signIn('root@ops.test');
  await root.submit(DNS, `${DNS}/check`, {});
  const page = await (await root.get(DNS)).text();
  const g = group(page);
  const states = [...g.matchAll(/data-testid="setup-state-(\w+)-(\w+)"/g)].map((m) => `${m[1]}=${m[2]}`);
  assert.deepEqual(states, ['autoconfig=present', 'autodiscover=differs', 'imaps=missing', 'pop3s=missing', 'submissions=present']);
  for (const s of states) {
    const badge = element(g, `setup-state-${s.replace('=', '-')}`);
    assert.match(badge, /class="badge badge-muted"/, `${s} is neutral`);
  }
  assert.equal(textOf(element(g, 'setup-state-autoconfig-present')), 'vorhanden');
  assert.equal(textOf(element(g, 'setup-state-imaps-missing')), 'fehlt');
  assert.equal(textOf(element(g, 'setup-state-autodiscover-differs')), 'weicht ab');
  assert.match(textOf(element(g, 'setup-record-autodiscover')), /Steht im DNS: 0 0 443 autodiscover\.elsewhere\.test\./);
  assert.doesNotMatch(g, /badge-(red|yellow|green)|data-rated/);
  assert.match(page, /data-testid="dns-light-alpha\.test-green"/);
  for (const c of ['mx', 'spf', 'dkim', 'dmarc']) assert.match(page, new RegExp(`data-testid="level-${c}-green"`));
  const list = await (await root.get('/admin/domains?dns=red')).text();
  assert.doesNotMatch(list, /domain-row-alpha\.test/);
  const yellow = await (await root.get('/admin/domains?dns=yellow')).text();
  assert.doesNotMatch(yellow, /domain-row-alpha\.test/);
  root.cookies.set('lang', 'en');
  const en = group(await (await root.get(DNS)).text());
  assert.match(en, /<h2>Automatic setup \(optional\)<\/h2>/);
  assert.equal(textOf(element(en, 'setup-state-autodiscover-differs')), 'differs');
});

test('a resolver timeout on these records: "not checked" for the group, the other checks as before', async () => {
  const a = await app();
  a.dns.downTypes.add('cname');
  const root = await a.signIn('root@ops.test');
  await root.submit(DNS, `${DNS}/check`, {});
  const page = await (await root.get(DNS)).text();
  const g = group(page);
  assert.match(textOf(element(g, 'setup-unchecked')), /nicht geprüft/);
  assert.match(textOf(element(g, 'setup-unchecked')), /weil der DNS-Server nicht rechtzeitig antwortete/);
  assert.doesNotMatch(g, /data-testid="setup-state-/);
  assert.equal(valueOf(element(g, 'setup-value-autoconfig')), 'mailadmin.test.', 'what to enter is still shown');
  assert.match(page, /data-testid="dns-light-alpha\.test-green"/);
});

test('mail runs elsewhere: no group', async () => {
  const a = await app();
  a.dns.setMx('alpha.test', [10, 'mx.elsewhere.test']);
  const root = await a.signIn('root@ops.test');
  await root.submit(DNS, `${DNS}/check`, {});
  const page = await (await root.get(DNS)).text();
  assert.match(page, /data-testid="dns-not-here"/);
  assert.doesNotMatch(page, /data-testid="dns-setup"/);
});

test('a report stored by 0.1.x (no setup group) still renders the DNS tab, with the group as before a check', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  await root.submit(DNS, `${DNS}/check`, {});
  const row = a.deps.db.prepare("SELECT report FROM dns_results WHERE domain = 'alpha.test'").get() as { report: string };
  const old = JSON.parse(row.report) as Record<string, unknown>;
  assert.ok('setup' in old, 'the 0.2 report has the group');
  delete old.setup;
  a.deps.db.prepare("UPDATE dns_results SET report = ? WHERE domain = 'alpha.test'").run(JSON.stringify(old));
  const res = await root.get(DNS);
  assert.equal(res.status, 200);
  const page = await res.text();
  assert.match(page, /data-testid="dns-records"/);
  assert.match(page, /data-testid="dns-light-alpha\.test-green"/);
  const g = group(page);
  assert.equal(valueOf(element(g, 'setup-value-autoconfig')), 'mailadmin.test.');
  assert.doesNotMatch(g, /data-testid="setup-state-|data-testid="setup-unchecked"/, 'nothing claimed for records never read');
  assert.equal((await root.get('/admin/domains')).status, 200, 'the list reads it too');
  assert.equal((await root.get('/admin')).status, 200, 'and the overview');
});
