import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { serve } from '../../src/main.js';
import { openDatabase } from '../../src/db/db.js';
import { isServerAdmin } from '../../src/db/admins.js';
import { createSignIn } from '../../src/auth/oidc.js';
import { Background } from '../../src/jobs/background.js';
import { captureLog, rawRequest, testConfig, TEST_ENV, type CapturedLog } from '../helpers.js';
import { Outbox } from '../../src/mail/outbox.js';
import { FakeWorker } from '../fake-worker.js';
import { FakeMailer } from '../fake-mailer.js';
import { FakeDns } from '../fake-dns.js';
import { FakeStack } from '../fake-signin.js';
import type { AppDeps } from '../../src/app.js';

function deps(env: Record<string, string>, mailRetryDelaysMs: number[] = [1, 1, 1]): AppDeps & { logs: CapturedLog; fakeMailer: FakeMailer } {
  const config = { ...testConfig(env), port: 0 };
  const logs = captureLog();
  const stack = new FakeStack({ issuer: config.oidcIssuer, platformUrl: config.platformUrl, clientId: config.clientId });
  const db = openDatabase(':memory:');
  const mailer = new FakeMailer();
  const background = new Background(logs.log);
  const clock = () => new Date();
  return {
    config,
    log: logs.log,
    clock,
    db,
    worker: new FakeWorker(),
    signin: createSignIn(config, logs.log, { fetch: stack.fetch, retryDelaysMs: [20] }),
    mailer,
    outbox: new Outbox({ mailer, db, log: logs.log, clock, background }, { delaysMs: mailRetryDelaysMs }),
    background,
    dns: new FakeDns(),
    logs,
    fakeMailer: mailer,
  };
}

test('serve: adds BOOTSTRAP_SERVER_ADMINS (never removes one), answers /healthz and /, stops cleanly', async () => {
  const d = deps({ BOOTSTRAP_SERVER_ADMINS: ' Root@Ops.Test , not-an-address, boss@alpha.test' });
  const running = await serve(d, { host: '127.0.0.1', jobs: false });
  try {
    assert.ok(isServerAdmin(d.db, 'root@ops.test'));
    assert.ok(isServerAdmin(d.db, 'boss@alpha.test'));
    assert.equal((d.db.prepare('SELECT count(*) AS n FROM server_admins').get() as { n: number }).n, 2);
    const base = `http://127.0.0.1:${(running.server.address() as AddressInfo).port}`;
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true });
    // fetch() sends the listener's address as Host: a foreign host gets the plain 404
    const foreign = await fetch(`${base}/`);
    assert.equal(foreign.status, 404);
    assert.equal(await foreign.text(), '404');
    const start = await rawRequest(base, '/', { host: new URL(d.config.publicUrl).host });
    assert.equal(start.status, 200);
    assert.match(start.text, /Mail-Verwaltung · mx1/);
  } finally {
    await running.stop();
    await running.stop();
  }
  assert.throws(() => d.db.prepare('SELECT 1').get(), 'database closed');
  assert.equal(running.server.listening, false);
});

test('stop: a mail waiting for its retry does not hold the shutdown; it is dropped and the number is logged', async () => {
  const d = deps({}, [60_000, 60_000, 60_000]);
  const running = await serve(d, { host: '127.0.0.1', jobs: false });
  d.fakeMailer.failing = 'connection';
  d.outbox.send({ kind: 'recovery_notice', about: 'carl@alpha.test', to: 'carl@alpha.test', toRecovery: false, subject: 's', text: 't', html: '<p>h</p>' });
  for (let i = 0; i < 200 && d.outbox.waiting === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(d.outbox.waiting, 1);
  const t0 = Date.now();
  await running.stop();
  assert.ok(Date.now() - t0 < 5_000, 'stopped without waiting for the retry');
  assert.equal(d.fakeMailer.attempts.length, 1);
  assert.equal(d.logs.lines.find((l) => l.msg === 'mail retries dropped at shutdown')?.count, 1);
});

/** Start dist/src/main.js with exactly `env` (plus PATH) and wait for it to end. */
function startMain(env: Record<string, string>) {
  const main = path.resolve(__dirname, '../../src/main.js');
  return spawnSync(process.execPath, [main], { env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8', timeout: 20_000 });
}

test('start: a missing required variable ends the process with exit 1 and one log line naming it', () => {
  for (const name of ['MAIL_SERVER_NAME', 'MAIL_SERVER_IP', 'PUBLIC_URL']) {
    const env: Record<string, string> = { ...TEST_ENV, DATA_DIR: '/nonexistent-never-created' };
    delete env[name];
    const r = startMain(env);
    assert.equal(r.status, 1, `${name}: exit code`);
    const lines = r.stderr.trim().split('\n');
    assert.equal(lines.length, 1, `${name}: one line, got ${JSON.stringify(r.stderr)}`);
    const line = JSON.parse(lines[0]!) as { level: string; msg: string };
    assert.equal(line.level, 'error');
    assert.match(line.msg, new RegExp(`${name} is required`));
    assert.equal(r.stdout, '');
  }
});

test('start: both MAIL_SERVER_* missing (an instance updated from 0.1.x): one line that names both', () => {
  const env: Record<string, string> = { ...TEST_ENV, DATA_DIR: '/nonexistent-never-created', TIME_ZONE: 'Mars/Olympus' };
  delete env.MAIL_SERVER_NAME;
  delete env.MAIL_SERVER_IP;
  const r = startMain(env);
  assert.equal(r.status, 1);
  const lines = r.stderr.trim().split('\n');
  assert.equal(lines.length, 1, JSON.stringify(r.stderr));
  const line = JSON.parse(lines[0]!) as { level: string; msg: string };
  assert.equal(line.level, 'error');
  assert.match(line.msg, /MAIL_SERVER_NAME is required/);
  assert.match(line.msg, /MAIL_SERVER_IP is required/);
  assert.match(line.msg, /TIME_ZONE must be a time zone/, 'and every other problem of the same start');
  assert.equal(r.stdout, '');
});

test('start: a set but invalid value ends the process with exit 1, naming variable and reason', () => {
  const r = startMain({ ...TEST_ENV, TIME_ZONE: 'Mars/Olympus' });
  assert.equal(r.status, 1);
  const line = JSON.parse(r.stderr.trim()) as { msg: string };
  assert.match(line.msg, /TIME_ZONE must be a time zone/);
  const secret = startMain({ ...TEST_ENV, WORKER_TOKEN: 'short-dummy-token' });
  assert.equal(secret.status, 1);
  assert.match(secret.stderr, /WORKER_TOKEN must be at least 32 characters/);
  assert.doesNotMatch(secret.stderr, /short-dummy-token/, 'the value is not logged');
});

test('v0.3 start: without ADMIN_SIGNIN (an instance updated from 0.2.0) the process ends, its line names the variable and its three values', () => {
  const env: Record<string, string> = { ...TEST_ENV, DATA_DIR: '/nonexistent-never-created' };
  delete env.ADMIN_SIGNIN;
  const r = startMain(env);
  assert.equal(r.status, 1);
  const lines = r.stderr.trim().split('\n');
  assert.equal(lines.length, 1, JSON.stringify(r.stderr));
  const line = JSON.parse(lines[0]!) as { level: string; msg: string };
  assert.equal(line.level, 'error');
  assert.match(line.msg, /ADMIN_SIGNIN is required: stack, oidc or off/);
});

test('v0.3 serve: both admin ways off logs exactly one warning; with a way on there is none', async () => {
  const off = deps({ ADMIN_SIGNIN: 'off' });
  const running = await serve(off, { host: '127.0.0.1', jobs: false });
  try {
    const warnings = off.logs.lines.filter((l) => l.level === 'warn');
    assert.equal(warnings.length, 1, JSON.stringify(warnings));
    assert.equal(warnings[0]!.msg, 'no admin sign-in is switched on: only self-service and /setup are available');
  } finally {
    await running.stop();
  }
  const stack = deps({});
  const r2 = await serve(stack, { host: '127.0.0.1', jobs: false });
  try {
    assert.equal(stack.logs.lines.filter((l) => /no admin sign-in/.test(String(l.msg))).length, 0);
  } finally {
    await r2.stop();
  }
});

test('v0.3 serve with ADMIN_SIGNIN=off and the switch on: each bootstrap address loses its open links, mailbox sessions and recovery address; one log line and one audit entry per address', async () => {
  const { setRecoveryContact, getRecoveryContact } = await import('../../src/db/recovery.js');
  const { issueLink } = await import('../../src/policy/links.js');
  const { SessionStore } = await import('../../src/http/session.js');
  const env = { ADMIN_SIGNIN: 'off', ADMIN_MAILBOX_SIGNIN: 'on', BOOTSTRAP_SERVER_ADMINS: 'root@ops.test, boss@alpha.test' };
  const prepare = (d: ReturnType<typeof deps>) => {
    const now = new Date();
    for (const m of ['root@ops.test', 'carl@alpha.test']) {
      setRecoveryContact(d.db, { mailbox: m, value: `${m.split('@')[0]}.private@example.test`, verifiedAt: now, setBy: 'owner' }, now);
      issueLink(d.db, 'reset', m, 3600, now);
      new SessionStore(d.db, d.config).create('mailbox', now, { mailbox: m });
    }
  };
  const n = (d: ReturnType<typeof deps>, sql: string, m: string) => (d.db.prepare(sql).get(m) as { n: number }).n;
  const d = deps(env);
  prepare(d);
  const running = await serve(d, { host: '127.0.0.1', jobs: false });
  try {
    assert.equal(getRecoveryContact(d.db, 'root@ops.test'), null);
    assert.equal(n(d, 'SELECT count(*) AS n FROM links WHERE mailbox = ?', 'root@ops.test'), 0);
    assert.equal(n(d, 'SELECT count(*) AS n FROM sessions WHERE mailbox = ?', 'root@ops.test'), 0);
    // an address that is not in the list keeps everything
    assert.notEqual(getRecoveryContact(d.db, 'carl@alpha.test'), null);
    assert.equal(n(d, 'SELECT count(*) AS n FROM links WHERE mailbox = ?', 'carl@alpha.test'), 1);
    assert.equal(n(d, 'SELECT count(*) AS n FROM sessions WHERE mailbox = ?', 'carl@alpha.test'), 1);
    const lines = d.logs.lines.filter((l) => l.msg === 'bootstrap address: links, mailbox sessions and recovery address removed');
    assert.equal(lines.length, 2, JSON.stringify(lines));
    assert.ok(!d.logs.raw.some((l) => l.includes('root@ops.test') || l.includes('root.private')), 'no address in the log');
    const rows = d.db.prepare("SELECT actor, role, target, outcome, detail FROM audit WHERE action = 'admin.bootstrap_cleanup' ORDER BY target").all().map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      { actor: 'portal', role: 'system', target: 'boss@alpha.test', outcome: 'ok', detail: 'links=0,sessions=0,recovery=0' },
      { actor: 'portal', role: 'system', target: 'root@ops.test', outcome: 'ok', detail: 'links=1,sessions=1,recovery=1' },
    ]);
  } finally {
    await running.stop();
  }
  // with a sign-in service on, nothing of this
  for (const other of [{ ...env, ADMIN_SIGNIN: 'stack' }, { ADMIN_SIGNIN: 'off', BOOTSTRAP_SERVER_ADMINS: 'root@ops.test' }]) {
    const e = deps(other);
    prepare(e);
    const r = await serve(e, { host: '127.0.0.1', jobs: false });
    try {
      assert.notEqual(getRecoveryContact(e.db, 'root@ops.test'), null, JSON.stringify(other));
      assert.equal(e.db.prepare("SELECT count(*) AS n FROM audit WHERE action = 'admin.bootstrap_cleanup'").get()!.n, 0);
    } finally {
      await r.stop();
    }
  }
});
