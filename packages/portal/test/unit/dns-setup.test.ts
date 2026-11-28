/**
 * The optional records for automatic setup. They are read with the
 * DNS check and shown neutral: present, missing or differs. They never rate the domain.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DkimState } from '@mailadmin/contract';
import { checkDomain, dnsLight, setupRecords, type DomainReport, type SetupRecord } from '../../src/dns/check.js';
import { FakeDns, operatorDomain, DNS_ENV, MAIL_HOST } from '../fake-dns.js';
import { fakeKey } from '../fake-worker.js';
import { testConfig } from '../helpers.js';

const config = testConfig(DNS_ENV);
const NOW = new Date('2026-11-27T04:00:00Z');
const KEY = fakeKey('a.test', 'mail', '2025-03-01T08:00:00.000Z');
const DKIM: DkimState = { domain: 'a.test', active: KEY, pending: null, retired: [] };

/** The four records as the operator would enter them. */
function withSetup(d: FakeDns): FakeDns {
  d.setCname('autoconfig.a.test', 'mailadmin.test.');
  d.setSrv('_autodiscover._tcp.a.test', [0, 0, 443, 'mailadmin.test.']);
  d.setSrv('_imaps._tcp.a.test', [0, 1, 993, `${MAIL_HOST}.`]);
  d.setSrv('_submissions._tcp.a.test', [0, 1, 465, `${MAIL_HOST}.`]);
  return d;
}

function setup(): FakeDns {
  return operatorDomain(new FakeDns(), 'a.test', KEY);
}

function rec(r: DomainReport, kind: SetupRecord['kind']): SetupRecord {
  const found = r.setup?.records.find((x) => x.kind === kind);
  assert.ok(found, kind);
  return found;
}

test('the expected records: autoconfig CNAME, autodiscover SRV to the portal, imaps and submissions to the mail server', () => {
  assert.deepEqual(
    setupRecords(config, 'a.test').map((r) => [r.kind, r.type, r.name, r.expected]),
    [
      ['autoconfig', 'CNAME', 'autoconfig.a.test', 'mailadmin.test.'],
      ['autodiscover', 'SRV', '_autodiscover._tcp.a.test', '0 0 443 mailadmin.test.'],
      ['imaps', 'SRV', '_imaps._tcp.a.test', `0 1 993 ${MAIL_HOST}.`],
      ['submissions', 'SRV', '_submissions._tcp.a.test', `0 1 465 ${MAIL_HOST}.`],
    ],
  );
  // ports from CLIENT_*, the first tls entry; POP3 only when it has one; none without tls
  const other = testConfig({ ...DNS_ENV, PUBLIC_URL: 'https://portal.host.test:8443', CLIENT_IMAP: '143/starttls,994/tls', CLIENT_SMTP: '587/starttls', CLIENT_POP3: '110/starttls,995/tls' });
  assert.deepEqual(
    setupRecords(other, 'a.test').map((r) => [r.kind, r.expected]),
    [
      ['autoconfig', 'portal.host.test.'],
      ['autodiscover', '0 0 8443 portal.host.test.'],
      ['imaps', `0 1 994 ${MAIL_HOST}.`],
      ['pop3s', `0 1 995 ${MAIL_HOST}.`],
    ],
  );
  assert.ok(setupRecords(config, 'a.test').every((r) => r.state === null && r.actual.length === 0));
});

test('present, with trailing dot and upper case compared equal; the domain stays green', async () => {
  const d = withSetup(setup());
  d.setCname('autoconfig.a.test', 'MailAdmin.Test');
  d.setSrv('_imaps._tcp.a.test', [10, 5, 993, 'MX1.CENTRAL.TEST']);
  const r = await checkDomain('a.test', DKIM, config, d, NOW);
  assert.equal(r.overall, 'green');
  assert.equal(r.setup?.checked, true);
  assert.deepEqual(r.setup?.records.map((x) => [x.kind, x.state]), [['autoconfig', 'present'], ['autodiscover', 'present'], ['imaps', 'present'], ['submissions', 'present']]);
  assert.deepEqual(rec(r, 'imaps').actual, ['10 5 993 mx1.central.test.'], 'priority and weight are the operator\'s choice');
  assert.deepEqual(rec(r, 'autoconfig').actual, ['mailadmin.test.']);
});

test('missing and differs (with the value found); a domain with all four missing keeps its badge', async () => {
  const d = setup();
  const bare = await checkDomain('a.test', DKIM, config, d, NOW);
  assert.deepEqual(bare.setup?.records.map((x) => x.state), ['missing', 'missing', 'missing', 'missing']);
  assert.equal(bare.overall, 'green');
  assert.deepEqual(dnsLight(bare).problems, []);
  assert.deepEqual(bare.results.map((x) => x.check), ['mx', 'spf', 'dkim', 'dmarc'], 'not among the rated checks');

  d.setCname('autoconfig.a.test', 'autoconfig.elsewhere.test.');
  d.setSrv('_autodiscover._tcp.a.test', [0, 0, 443, 'autodiscover.elsewhere.test.']);
  d.setSrv('_imaps._tcp.a.test', [0, 1, 143, `${MAIL_HOST}.`]);
  d.setSrv('_submissions._tcp.a.test', [0, 1, 587, 'smtp.elsewhere.test.'], [0, 1, 465, `${MAIL_HOST}.`]);
  const r = await checkDomain('a.test', DKIM, config, d, NOW);
  assert.deepEqual(r.setup?.records.map((x) => [x.kind, x.state]), [['autoconfig', 'differs'], ['autodiscover', 'differs'], ['imaps', 'differs'], ['submissions', 'present']]);
  assert.deepEqual(rec(r, 'autoconfig').actual, ['autoconfig.elsewhere.test.']);
  assert.deepEqual(rec(r, 'imaps').actual, [`0 1 143 ${MAIL_HOST}.`], 'another port differs');
  assert.deepEqual(rec(r, 'submissions').actual, ['0 1 465 mx1.central.test.', '0 1 587 smtp.elsewhere.test.'], 'sorted; one match is enough');
  assert.equal(r.overall, 'green');
});

test('mail runs elsewhere: the group is skipped and nothing is asked for it', async () => {
  const d = withSetup(setup());
  d.setMx('a.test', [10, 'mx.elsewhere.test']);
  const r = await checkDomain('a.test', DKIM, config, d, NOW);
  assert.equal(r.mailRunsHere, false);
  assert.equal(r.setup, undefined);
  assert.equal(d.queries.filter((q) => q.type === 'cname' || q.type === 'srv').length, 0);
});

test('a resolver timeout on these lookups: the group is "not checked", the other checks are untouched', async () => {
  const d = withSetup(setup());
  d.downTypes.add('srv');
  const r = await checkDomain('a.test', DKIM, config, d, NOW, { queryTimeoutMs: 50 });
  assert.equal(r.overall, 'green');
  assert.deepEqual(r.results.map((x) => x.level), ['green', 'green', 'green', 'green']);
  assert.equal(r.setup?.checked, false);
  assert.ok(r.setup?.records.every((x) => x.state === null && x.actual.length === 0));
  assert.equal(r.setup?.records.length, 4, 'the expected values are still there');
});
