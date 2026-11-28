import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DkimState } from '@mailadmin/contract';
import { checkDomain, checkDkimKey, dnsLight, dnsState, type CheckResult, type DomainReport } from '../../src/dns/check.js';
import { problemText } from '../../src/dns/text.js';
import { FakeDns, operatorDomain, splitTxt, DNS_ENV, MAIL_HOST, PUBLIC_RESOLVER, ZONE_NS } from '../fake-dns.js';
import { fakeKey } from '../fake-worker.js';
import { testConfig } from '../helpers.js';

const config = testConfig(DNS_ENV);
const NOW = new Date('2026-11-25T04:00:00Z');
const KEY = fakeKey('a.test', 'mail', '2025-03-01T08:00:00.000Z');
const OTHER = fakeKey('a.test', 'mail', '2025-03-01T08:00:00.000Z', 'other');
const DKIM: DkimState = { domain: 'a.test', active: KEY, pending: null, retired: [] };

function setup(): FakeDns {
  return operatorDomain(new FakeDns(), 'a.test', KEY);
}

function result(r: DomainReport, check: CheckResult['check']): CheckResult {
  const found = r.results.find((x) => x.check === check);
  assert.ok(found, check);
  return found;
}

test("the operator's setup is green everywhere; the zone's own nameserver answered", async () => {
  const r = await checkDomain('a.test', DKIM, config, setup(), NOW);
  assert.equal(r.overall, 'green');
  assert.equal(r.mailRunsHere, true);
  assert.equal(r.checkedAt, NOW.toISOString());
  assert.deepEqual(r.results.map((x) => [x.check, x.level]), [['mx', 'green'], ['spf', 'green'], ['dkim', 'green'], ['dmarc', 'green']]);
  for (const x of r.results) assert.equal(x.answeredBy, ZONE_NS[0], x.check);
  assert.equal(result(r, 'dkim').expected, KEY.dnsValue);
  assert.equal(result(r, 'dmarc').expected, 'v=DMARC1; p=none; pct=100; rua=mailto:postmaster@a.test; adkim=s; aspf=r');
  assert.equal(result(r, 'spf').expected, DNS_ENV.DNS_SPF_SUGGESTION);
});

/* ------------------------------------------------------------------ MX */

test('MX: only mx1 → green; plus another → yellow; elsewhere or none → red and mail does not run here', async () => {
  const d = setup();
  d.setMx('a.test', [10, 'MX1.Central.TEST.']);
  assert.equal(result(await checkDomain('a.test', DKIM, config, d, NOW), 'mx').level, 'green');
  d.setMx('a.test', [10, MAIL_HOST], [20, 'backup.example.test']);
  const both = await checkDomain('a.test', DKIM, config, d, NOW);
  assert.equal(result(both, 'mx').level, 'yellow');
  assert.equal(both.mailRunsHere, true);
  assert.equal(both.overall, 'yellow');

  d.setMx('a.test', [10, 'mx.elsewhere.test']);
  const away = await checkDomain('a.test', DKIM, config, d, NOW);
  assert.equal(result(away, 'mx').level, 'red');
  assert.equal(away.mailRunsHere, false);
  assert.equal(away.overall, 'info', 'the other checks do not count as failures');
  d.mxRecords.delete('a.test');
  const none = await checkDomain('a.test', DKIM, config, d, NOW);
  assert.equal(result(none, 'mx').level, 'red');
  assert.equal(none.mailRunsHere, false);
  assert.equal(none.overall, 'info');
});

/* ------------------------------------------------------------------ SPF */

test('SPF levels: ?all and no all → yellow; +all, two records, none, not allowed, permerror → red', async () => {
  const d = setup();
  const level = async (...records: string[]) => {
    d.setTxt('a.test', ...records);
    return result(await checkDomain('a.test', DKIM, config, d, NOW), 'spf');
  };
  assert.equal((await level(`v=spf1 include:${MAIL_HOST} ?all`)).level, 'yellow');
  assert.equal((await level(`v=spf1 include:${MAIL_HOST}`)).level, 'yellow');
  assert.equal((await level('v=spf1 ip4:203.0.113.0/24 -all')).level, 'green');
  assert.equal((await level('v=spf1 +all')).level, 'red');
  assert.equal((await level(`v=spf1 include:${MAIL_HOST} -all`, 'v=spf1 -all')).level, 'red');
  assert.equal((await level('unrelated text')).level, 'red');
  const notAllowed = await level('v=spf1 include:mail.multi.test -all');
  assert.equal(notAllowed.level, 'red');
  assert.equal(notAllowed.reason, 'spf_not_allowed');
  for (let i = 0; i < 11; i++) d.setTxt(`c${i}.chain.test`, `v=spf1 include:c${i + 1}.chain.test -all`);
  const loop = await level('v=spf1 include:c0.chain.test -all');
  assert.equal(loop.level, 'red');
  assert.equal(loop.reason, 'spf_permerror');
});

/* ------------------------------------------------------------------ DKIM */

test('DKIM: three strings, capitals and spaces, a second TXT, a CNAME → green', async () => {
  const d = setup();
  const name = KEY.dnsName;
  d.setTxt(name, splitTxt(KEY.dnsValue, 150));
  assert.ok(d.txtRecords.get(name)![0]!.length === 3, 'three strings');
  assert.equal((await checkDkimKey('a.test', KEY, d)).level, 'green');

  d.setTxt(name, `V=DKIM1 ; K=rsa ;  P=${KEY.publicKey} `);
  assert.equal((await checkDkimKey('a.test', KEY, d)).level, 'green');

  d.setTxt(name, 'some unrelated verification text', KEY.dnsValue);
  assert.equal((await checkDkimKey('a.test', KEY, d)).level, 'green');

  d.txtRecords.delete(name);
  d.cnames.set(name, 'mail.dkim.provider.test');
  d.setTxt('mail.dkim.provider.test', splitTxt(KEY.dnsValue));
  assert.equal((await checkDkimKey('a.test', KEY, d)).level, 'green');
});

test('DKIM: a different p=, no record, a record without p= → red', async () => {
  const d = setup();
  d.setTxt(KEY.dnsName, OTHER.dnsValue);
  const other = await checkDkimKey('a.test', KEY, d);
  assert.equal(other.level, 'red');
  assert.equal(other.reason, 'dkim_other');
  assert.deepEqual(other.actual, [OTHER.dnsValue]);
  d.txtRecords.delete(KEY.dnsName);
  const none = await checkDkimKey('a.test', KEY, d);
  assert.equal(none.level, 'red');
  assert.equal(none.reason, 'dkim_none');
  d.setTxt(KEY.dnsName, 'v=DKIM1; k=rsa; p=');
  assert.equal((await checkDkimKey('a.test', KEY, d)).level, 'red', 'an empty p= is a revoked key');
});

test("DKIM: the zone's nameservers time out → the public resolver answers and is named", async () => {
  const d = setup();
  for (const ns of ZONE_NS) d.down.add(ns);
  const r = await checkDkimKey('a.test', KEY, d);
  assert.equal(r.level, 'green');
  assert.equal(r.answeredBy, PUBLIC_RESOLVER);
  d.down.add(PUBLIC_RESOLVER);
  const none = await checkDkimKey('a.test', KEY, d);
  assert.equal(none.level, 'red');
  assert.equal(none.reason, 'no_answer');
  assert.equal(none.answeredBy, '');
});

test('DKIM: a domain whose mail is not signed is red with its own reason', async () => {
  const r = await checkDomain('a.test', { domain: 'a.test', active: null, pending: KEY, retired: [] }, config, setup(), NOW);
  assert.equal(result(r, 'dkim').level, 'red');
  assert.equal(result(r, 'dkim').reason, 'dkim_no_key');
});

/* ------------------------------------------------------------------ DMARC */

test("DMARC: the operator's record → green; no rua → yellow; no p= → red; two → red; none → red", async () => {
  const d = setup();
  const dmarc = async (...records: string[]) => {
    if (records.length) d.setTxt('_dmarc.a.test', ...records);
    else d.txtRecords.delete('_dmarc.a.test');
    return result(await checkDomain('a.test', DKIM, config, d, NOW), 'dmarc');
  };
  assert.equal((await dmarc('v=DMARC1; p=none; pct=100; rua=mailto:postmaster@a.test; adkim=s; aspf=r')).level, 'green');
  assert.equal((await dmarc('v=DMARC1; p=quarantine')).level, 'yellow');
  assert.equal((await dmarc('V=DMARC1;P=reject;RUA=mailto:x@a.test')).level, 'green');
  assert.equal((await dmarc('v=DMARC1; rua=mailto:x@a.test')).level, 'red');
  assert.equal((await dmarc('v=DMARC1; p=sometimes; rua=mailto:x@a.test')).level, 'red');
  assert.equal((await dmarc('v=DMARC1; p=none; rua=mailto:x@a.test', 'v=DMARC1; p=reject')).level, 'red');
  assert.equal((await dmarc('p=none; v=DMARC1')).level, 'red', 'v= must come first');
  assert.equal((await dmarc()).level, 'red');
});

/* ------------------------------------------------------------------ failures and timing */

test('nothing answers: every check is red with no_answer, and no exception', async () => {
  const d = setup();
  for (const ns of ZONE_NS) d.down.add(ns);
  d.down.add(PUBLIC_RESOLVER);
  const r = await checkDomain('a.test', DKIM, config, d, NOW);
  assert.equal(r.overall, 'red');
  assert.equal(r.mailRunsHere, true, 'unknown is not "elsewhere"');
  for (const x of r.results) assert.equal(x.reason, 'no_answer', x.check);
});

test('checkDomain stores nothing itself and returns within the injected timeouts when servers hang', async () => {
  const d = setup();
  for (const ns of ZONE_NS) d.hang.add(ns);
  d.hang.add(PUBLIC_RESOLVER);
  const started = Date.now();
  const r = await checkDomain('a.test', DKIM, config, d, NOW, { queryTimeoutMs: 40 });
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  assert.equal(r.overall, 'red');
  assert.ok(d.queries.every((q) => ['ns', 'txt', 'mx', 'addr', 'cname', 'srv'].includes(q.type)), 'only reads');
  assert.equal(r.setup?.checked, false, 'the optional records are "not checked"');
});

test('with DNS_SERVER_OVERRIDE the zone nameservers are not looked up', async () => {
  const d = setup();
  const r = await checkDomain('a.test', DKIM, testConfig({ ...DNS_ENV, DNS_SERVER_OVERRIDE: '192.0.2.99' }), d, NOW);
  assert.equal(d.queries.filter((q) => q.type === 'ns').length, 0);
  assert.equal(r.overall, 'green');
});

/* ------------------------------------------------------------------ state */

test('a domain that public DNS does not know (NXDOMAIN): its own state, neither an error nor "elsewhere"', async () => {
  const d = new FakeDns();
  d.missing.add('test.local');
  const r = await checkDomain('test.local', { domain: 'test.local', active: null, pending: null, retired: [] }, config, d, NOW);
  assert.equal(r.inPublicDns, false);
  assert.equal(r.mailRunsHere, false);
  assert.notEqual(r.overall, 'red', 'the stored light is not an error');
  assert.equal(dnsState(r), 'missing');
  // the checks keep their own result; the pages show them as not rated
  assert.deepEqual(r.results.map((x) => x.level), ['red', 'red', 'red', 'red']);
});

test('dnsState: green, yellow and red where mail runs here; elsewhere when the MX points away; reports from before 0.1.2 too', async () => {
  const d = setup();
  assert.equal(dnsState(await checkDomain('a.test', DKIM, config, d, NOW)), 'green');
  d.setTxt('_dmarc.a.test', 'v=DMARC1; p=none');
  assert.equal(dnsState(await checkDomain('a.test', DKIM, config, d, NOW)), 'yellow');
  d.txtRecords.delete('_dmarc.a.test');
  const red = await checkDomain('a.test', DKIM, config, d, NOW);
  assert.equal(dnsState(red), 'red');
  assert.equal(red.inPublicDns, true);
  d.setMx('a.test', [10, 'mx.elsewhere.test']);
  assert.equal(dnsState(await checkDomain('a.test', DKIM, config, d, NOW)), 'elsewhere');
  // a stored report of 0.1.1 has no inPublicDns: it existed
  const old = { domain: 'a.test', checkedAt: NOW.toISOString(), overall: 'info', mailRunsHere: false, results: [] } as unknown as DomainReport;
  assert.equal(dnsState(old), 'elsewhere');
  assert.equal(dnsState({ ...old, overall: 'red', mailRunsHere: true }), 'red');
});

test('dnsLight names the checks that are not green, worst first, with their reason', async () => {
  const d = setup();
  d.txtRecords.delete('_dmarc.a.test');
  d.setTxt('a.test', 'v=spf1 include:mx1.central.test ?all');
  const light = dnsLight(await checkDomain('a.test', DKIM, config, d, NOW));
  assert.equal(light.state, 'red');
  assert.equal(light.checkedAt, NOW.toISOString());
  assert.deepEqual(light.problems, [
    { check: 'dmarc', level: 'red', reason: 'dmarc_none' },
    { check: 'spf', level: 'yellow', reason: 'spf_neutral_all' },
  ]);
});

test('problemText: the badge names the failed checks in plain words, in both languages', () => {
  const p = (check: CheckResult['check'], level: 'red' | 'yellow', reason: string) => ({ check, level, reason });
  assert.equal(problemText('de', [p('dkim', 'red', 'dkim_none')]), 'DKIM fehlt');
  assert.equal(problemText('en', [p('dkim', 'red', 'dkim_none')]), 'DKIM is missing');
  assert.equal(problemText('de', [p('dkim', 'red', 'dkim_no_key')]), 'DKIM fehlt');
  assert.equal(problemText('de', [p('spf', 'red', 'spf_none'), p('dmarc', 'red', 'dmarc_none')]), 'SPF und DMARC fehlen');
  assert.equal(problemText('en', [p('spf', 'red', 'spf_none'), p('dmarc', 'red', 'dmarc_none')]), 'SPF and DMARC are missing');
  assert.equal(problemText('de', [p('mx', 'red', 'mx_none'), p('spf', 'red', 'spf_none'), p('dmarc', 'red', 'dmarc_none')]), 'MX, SPF und DMARC fehlen');
  assert.equal(problemText('de', [p('spf', 'red', 'spf_plus_all')]), 'SPF falsch');
  assert.equal(problemText('en', [p('dkim', 'red', 'dkim_other')]), 'DKIM wrong');
  assert.equal(problemText('de', [p('mx', 'red', 'no_answer')]), 'MX: keine Antwort');
  assert.equal(problemText('de', [p('spf', 'yellow', 'spf_no_all'), p('dmarc', 'yellow', 'dmarc_no_rua')]), 'SPF und DMARC prüfen');
  assert.equal(problemText('en', [p('spf', 'yellow', 'spf_no_all')]), 'check SPF');
  assert.equal(
    problemText('de', [p('dkim', 'red', 'dkim_none'), p('spf', 'red', 'spf_plus_all'), p('dmarc', 'yellow', 'dmarc_no_rua')]),
    'DKIM fehlt · SPF falsch · DMARC prüfen',
  );
  assert.equal(problemText('de', []), '');
});
