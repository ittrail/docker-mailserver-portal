/**
 * Background jobs: the daily DNS check of every domain and the hourly
 * cleanup. A failing job logs and the process goes on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Scheduler } from '../../src/jobs/scheduler.js';
import { getDnsReport } from '../../src/db/dns.js';
import { upsertDomain } from '../../src/db/domains.js';
import { audit, type AuditAction } from '../../src/db/audit.js';
import { issueLink } from '../../src/policy/links.js';
import { allow } from '../../src/policy/ratelimit.js';
import { flowSetup, NOW } from '../flow-helpers.js';

const HOUR = 3600_000;
const at = (iso: string) => new Date(iso);

function count(db: ReturnType<typeof flowSetup>['d']['db'], table: string): number {
  return (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
}

test('daily DNS check: one report per domain (mailserver and portal-only), once a day, from DNS_CHECK_HOUR_UTC on', async () => {
  const s = flowSetup({ env: { DNS_CHECK_HOUR_UTC: '4' } });
  upsertDomain(s.d.db, 'fresh.test', 'root@ops.test', NOW);
  const jobs = new Scheduler(s.d);
  await jobs.tick(at('2026-11-25T03:59:00Z'));
  assert.equal(s.fake.callsOf('dkim.get').length, 0, 'not before the hour');
  await jobs.tick(at('2026-11-25T04:00:30Z'));
  const domains = (await s.fake.call('domains.list', { kind: 'system', id: 'portal' }, {}, 'r')).map((x) => x.name);
  for (const d of [...domains, 'fresh.test']) assert.ok(getDnsReport(s.d.db, d), d);
  assert.equal(getDnsReport(s.d.db, 'alpha.test')!.checkedAt, '2026-11-25T04:00:30.000Z');
  assert.ok(s.fake.callsOf('dkim.get').every((c) => c.actor.kind === 'system'));
  const calls = s.fake.callsOf('dkim.get').length;
  await jobs.tick(at('2026-11-25T05:00:00Z'));
  assert.equal(s.fake.callsOf('dkim.get').length, calls, 'once per day');
  await jobs.tick(at('2026-11-26T04:01:00Z'));
  assert.equal(s.fake.callsOf('dkim.get').length, calls * 2, 'again the next day');
});

test('daily DNS check survives one domain throwing; the others are stored and the failure is logged', async () => {
  const s = flowSetup({ env: { DNS_CHECK_HOUR_UTC: '4' } });
  s.fake.failNext('dkim.get', { code: 'MAILSERVER_UNAVAILABLE', message: 'down', details: { applied: 'no' } });
  const r = await new Scheduler(s.d).dailyDnsCheck(at('2026-11-25T04:00:00Z'));
  assert.equal(r.failed.length, 1);
  assert.ok(r.checked.length > 5);
  assert.equal(getDnsReport(s.d.db, r.failed[0]!), null);
  for (const d of r.checked) assert.ok(getDnsReport(s.d.db, d), d);
  assert.ok(s.logs.raw.some((l) => /dns check failed/.test(l) && l.includes(r.failed[0]!)));
  // the reason survives the log scrubber (a field named `code` would be redacted)
  assert.ok(s.logs.lines.some((l) => l.msg === 'dns check failed' && l.errorCode === 'MAILSERVER_UNAVAILABLE'));
});

test('a job that fails as a whole logs and does not throw', async () => {
  const s = flowSetup({ env: { DNS_CHECK_HOUR_UTC: '4' } });
  s.fake.unreachable = true;
  const jobs = new Scheduler(s.d);
  await jobs.tick(at('2026-11-25T04:00:00Z'));
  assert.ok(s.logs.raw.some((l) => /daily dns check failed/.test(l)));
  s.d.db.close();
  await jobs.tick(at('2026-11-25T05:00:00Z'));
  assert.ok(s.logs.raw.some((l) => /cleanup failed/.test(l)));
});

test('hourly cleanup: expired sessions, old links and rate hits, and audit entries past the retention', async () => {
  const s = flowSetup({ env: { AUDIT_RETENTION_DAYS: '365' } });
  const db = s.d.db;
  const old = new Date(NOW.getTime() - 400 * 86400_000);
  s.d.sessions.create('mailbox', new Date(NOW.getTime() - 2 * HOUR), { mailbox: 'carl@alpha.test' });
  s.d.sessions.create('mailbox', NOW, { mailbox: 'dora@alpha.test' });
  issueLink(db, 'reset', 'carl@alpha.test', 1800, new Date(NOW.getTime() - 3 * 86400_000));
  issueLink(db, 'reset', 'dora@alpha.test', 1800, NOW);
  allow(db, 'pw-ip', '192.0.2.1', 10, 900, new Date(NOW.getTime() - 3 * HOUR));
  allow(db, 'pw-ip', '192.0.2.1', 10, 900, NOW);
  audit(db, old, { actor: 'root@ops.test', role: 'server_admin', ip: '192.0.2.1', action: 'old' as AuditAction, target: 'alpha.test', outcome: 'ok' });
  audit(db, NOW, { actor: 'root@ops.test', role: 'server_admin', ip: '192.0.2.1', action: 'new' as AuditAction, target: 'alpha.test', outcome: 'ok' });
  const r = new Scheduler(s.d).cleanup(NOW);
  assert.deepEqual(r, { sessions: 1, links: 1, rateHits: 1, audit: 1 });
  assert.deepEqual([count(db, 'sessions'), count(db, 'links'), count(db, 'rate_hits'), count(db, 'audit')], [1, 1, 1, 1]);
  assert.equal((db.prepare('SELECT action FROM audit').get() as { action: string }).action, 'new');
});

test('start and stop: the timer does not keep the process alive', () => {
  const s = flowSetup();
  const jobs = new Scheduler(s.d);
  jobs.start(60_000);
  jobs.stop();
  jobs.stop();
});

test('hourly cleanup keeps the hits of the public setup limit for its whole window', () => {
  const s = flowSetup({ env: { RL_SETUP_WINDOW_SECONDS: '7200' } });
  const db = s.d.db;
  allow(db, 'setup-apple', '192.0.2.1', 30, 7200, new Date(NOW.getTime() - 1.5 * HOUR));
  allow(db, 'setup-apple', '192.0.2.1', 30, 7200, new Date(NOW.getTime() - 2.5 * HOUR));
  assert.equal(new Scheduler(s.d).cleanup(NOW).rateHits, 1);
  assert.equal(count(db, 'rate_hits'), 1);
});
