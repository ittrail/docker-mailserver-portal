/**
 * A mail is not lost because submission was away for a minute. One immediate
 * attempt, then one retry after each configured delay; 4xx and transport errors are
 * retried, a 5xx is final at once. A final failure leaves one `mail.failed` audit entry
 * (kind, recipient as the audit log shows it, attempts, error class) and no secret.
 * The delays are injected in milliseconds, so nothing here sleeps for a minute.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/db.js';
import { listAudit } from '../../src/db/audit.js';
import { Background } from '../../src/jobs/background.js';
import { Outbox, MAIL_KINDS, type QueuedMail } from '../../src/mail/outbox.js';
import { emailChannel } from '../../src/mail/channel.js';
import { resetLinkMail, passwordChangedMail } from '../../src/mail/templates.js';
import { FakeMailer } from '../fake-mailer.js';
import { captureLog, testConfig } from '../helpers.js';

const config = testConfig();
const NOW = new Date('2026-11-25T10:00:00Z');
const TOKEN = 'R'.repeat(43);

function setup(delaysMs: number[] = [1, 1, 1], maxWaiting?: number) {
  const db = openDatabase(':memory:');
  const logs = captureLog();
  const mailer = new FakeMailer();
  const background = new Background(logs.log);
  const outbox = new Outbox({ mailer, db, log: logs.log, clock: () => NOW, background }, { delaysMs, maxWaiting });
  return { db, logs, mailer, background, outbox, entries: () => listAudit(db, {}, 1, 500).rows };
}

function notice(to = 'carl@alpha.test'): QueuedMail {
  return { kind: 'password_notice', about: 'carl@alpha.test', to, toRecovery: false, ...passwordChangedMail(config, { mailbox: 'carl@alpha.test', when: NOW, how: 'self' }) };
}

function resetLink(): QueuedMail {
  return { kind: 'reset_link', about: 'carl@alpha.test', to: 'carl.private@example.test', toRecovery: true, ...resetLinkMail(config, { mailbox: 'carl@alpha.test', token: TOKEN }) };
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), what);
}

test('the mail kinds are the six the portal sends', () => {
  assert.deepEqual([...MAIL_KINDS], ['reset_link', 'admin_link', 'recovery_confirm', 'password_notice', 'recovery_notice', 'admin_invite']);
});

test('two connection errors, then success: exactly one mail, three attempts, an info line with the attempt number, no audit entry', async () => {
  const s = setup();
  s.mailer.failNext('connection', 'connection');
  s.outbox.send(notice());
  await s.background.idle();
  assert.equal(s.mailer.attempts.length, 3);
  assert.equal(s.mailer.sent.length, 1);
  assert.deepEqual(s.entries(), []);
  const ok = s.logs.lines.find((l) => l.msg === 'mail sent after retry');
  assert.equal(ok?.level, 'info');
  assert.equal(ok?.attempt, 3);
  assert.equal(ok?.kind, 'password_notice');
  assert.equal(s.logs.lines.filter((l) => l.msg === 'mail failed').length, 0);
});

test('a 4xx reply, then success: two attempts, one mail, no audit entry', async () => {
  const s = setup();
  s.mailer.failNext('smtp-4xx');
  s.outbox.send(notice());
  await s.background.idle();
  assert.equal(s.mailer.attempts.length, 2);
  assert.equal(s.mailer.sent.length, 1);
  assert.deepEqual(s.entries(), []);
});

test('always failing: four attempts, then one mail.failed entry with kind, masked recipient, attempts and class, and no secret anywhere', async () => {
  const s = setup();
  s.mailer.failing = 'timeout';
  s.outbox.send(resetLink());
  await s.background.idle();
  assert.equal(s.mailer.attempts.length, 4);
  assert.equal(s.mailer.sent.length, 0);
  const rows = s.entries();
  assert.equal(rows.length, 1);
  const e = rows[0]!;
  assert.equal(e.action, 'mail.failed');
  assert.equal(e.outcome, 'failed');
  assert.equal(e.role, 'system');
  assert.equal(e.actor, '');
  assert.equal(e.target, 'carl@alpha.test', 'the mailbox the mail was about');
  assert.equal(e.domain, 'alpha.test');
  assert.equal(e.detail, 'kind=reset_link to=c…e@e…e.test attempts=4 error=timeout');
  const everything = JSON.stringify(rows) + s.logs.raw.join('\n');
  for (const secret of [TOKEN, '/reset/', 'carl.private@example.test', 'dummy-smtp-password']) assert.ok(!everything.includes(secret), secret);
  const failed = s.logs.lines.find((l) => l.msg === 'mail failed');
  assert.equal(failed?.level, 'error');
  assert.equal(failed?.attempts, 4);
  assert.equal(failed?.errorClass, 'timeout');
});

test('a 5xx reply is final at once: one attempt, the entry right away', async () => {
  const s = setup([60_000, 60_000, 60_000]);
  s.mailer.failNext('smtp-5xx');
  s.outbox.send(notice());
  await s.background.idle();
  assert.equal(s.mailer.attempts.length, 1);
  assert.equal(s.outbox.waiting, 0);
  assert.equal(s.entries()[0]?.detail, 'kind=password_notice to=carl@alpha.test attempts=1 error=smtp-5xx', 'a mailbox of this server is shown in full');
});

test('no retries configured (empty setting): one attempt, then the entry', async () => {
  const s = setup([]);
  s.mailer.failNext('connection');
  s.outbox.send(notice());
  await s.background.idle();
  assert.equal(s.mailer.attempts.length, 1);
  assert.match(s.entries()[0]!.detail!, /attempts=1 error=connection$/);
});

test('the recovery channel hands its mail to the outbox as a recovery-address mail: masked in the entry', async () => {
  const s = setup([]);
  s.mailer.failNext('smtp-5xx');
  emailChannel(s.outbox).send('dora.home@example.test', passwordChangedMail(config, { mailbox: 'dora@alpha.test', when: NOW, how: 'reset' }), { kind: 'password_notice', about: 'dora@alpha.test' });
  await s.background.idle();
  assert.equal(s.mailer.attempts[0]?.to, 'dora.home@example.test');
  assert.equal(s.entries()[0]?.detail, 'kind=password_notice to=d…e@e…e.test attempts=1 error=smtp-5xx');
});

test('at most 200 mails wait for a retry; the next one fails at once (logged, audited); shutdown drops the waiting ones and logs their number', async () => {
  const s = setup([60_000]);
  s.mailer.failing = 'connection';
  for (let i = 0; i < 200; i++) s.outbox.send(notice(`m${i}@alpha.test`));
  await until(() => s.outbox.waiting === 200, 'all 200 wait');
  assert.deepEqual(s.entries(), []);

  s.outbox.send(notice('one-too-many@alpha.test'));
  await until(() => s.entries().length === 1, 'the 201st fails at once');
  assert.equal(s.outbox.waiting, 200);
  assert.equal(s.entries()[0]!.detail, 'kind=password_notice to=one-too-many@alpha.test attempts=1 error=connection queue=full');
  assert.ok(s.logs.lines.some((l) => l.msg === 'mail retry queue full' && l.level === 'warn'));

  assert.equal(s.outbox.stop(), 200);
  await s.background.idle();
  assert.equal(s.outbox.waiting, 0);
  assert.equal(s.mailer.attempts.length, 201, 'no attempt after the stop');
  const dropped = s.logs.lines.find((l) => l.msg === 'mail retries dropped at shutdown');
  assert.equal(dropped?.count, 200);
  assert.equal(s.entries().length, 1, 'dropped mails are logged, not audited');
});

test('after the stop, a mail still gets its one attempt but no retry', async () => {
  const s = setup([1, 1, 1]);
  assert.equal(s.outbox.stop(), 0);
  s.mailer.failNext('connection');
  s.outbox.send(notice());
  await s.background.idle();
  assert.equal(s.mailer.attempts.length, 1);
  assert.ok(s.logs.lines.some((l) => l.msg === 'mail dropped at shutdown'));
});

test('send returns at once: the first attempt runs after the caller has gone on', async () => {
  const s = setup();
  s.outbox.send(notice());
  assert.equal(s.mailer.attempts.length, 0);
  await s.background.idle();
  assert.equal(s.mailer.sent.length, 1);
});
