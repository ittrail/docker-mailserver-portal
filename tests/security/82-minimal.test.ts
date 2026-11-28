/**
 * An operator who sets nothing optional: portal-min runs with the required
 * variables only (tests/stack/compose.yaml, started by tests/run.sh) and serves / and /setup
 * with every default; a copy of it without MAIL_SERVER_NAME exits 1 and its one log line names
 * the variable; a copy without any required variable names all ten in that one line, so an
 * operator fixes them in one go. No secret value in it.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../lib/env.js';
import { createLike, logs, remove, start, waitExit } from '../lib/docker.js';
import { has, section, text } from '../lib/portal.js';
import { newSession } from '../lib/signin.js';

const COPY = 'mailadmin-test-portal-min-check';
const WORKER_COPY = 'mailadmin-test-worker-min-check';
/** Required since 0.2.0 (README of the portal; config.ts `required`). */
const REQUIRED = ['PUBLIC_URL', 'WORKER_TOKEN', 'OIDC_ISSUER', 'PLATFORM_URL', 'APP_KEY', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM', 'MAIL_SERVER_NAME', 'MAIL_SERVER_IP'];
const SECRETS = ['test-only-worker-token-0123456789abcdef0123', 'ssk_test_mailadmin_min_not_registered_00000', 'Dummy-mailadmin-portal-0001'];

after(async () => {
  await remove(COPY);
  await remove(WORKER_COPY);
});

test('portal-min (required variables only) serves / and /setup with the defaults: no operator name, IMAP 993/143 and SMTP 465/587, no POP3, no ManageSieve, no webmail link', async () => {
  const s = newSession(ENV.portalMinUrl);
  const home = await s.get('/');
  assert.equal(home.status, 200);
  assert.ok(has(home.body, 'start-setup'), 'the fourth way on the start page');
  assert.equal(has(home.body, 'footer-operator'), false, 'an operator footer without OPERATOR_NAME');
  // "<page> – Mail-Verwaltung · mx1": the app's name without an operator in front of it,
  // the label from MAIL_SERVER_NAME
  assert.match(/<title>([^<]*)<\/title>/.exec(home.body)?.[1] ?? '', /(?:^| – )(?:Mail-Verwaltung|Mail administration) · mx1$/);

  const setup = await s.get('/setup');
  assert.equal(setup.status, 200);
  for (const id of ['setup-apple-form', 'setup-imap', 'setup-imap-993', 'setup-imap-143', 'setup-smtp', 'setup-smtp-465', 'setup-smtp-587']) assert.ok(has(setup.body, id), `/setup: ${id}`);
  for (const id of ['setup-pop3', 'setup-sieve', 'setup-webmail']) assert.equal(has(setup.body, id), false, `/setup: ${id} without its variable`);
  assert.ok(text(section(setup.body, 'setup-imap-993') ?? '').includes('mx1.example.test'), 'the server is MAIL_SERVER_NAME');
  const health = await fetch(`${ENV.portalMinUrl}/healthz`);
  assert.equal(health.status, 200);
});

async function startWithout(names: string[]): Promise<{ exitCode: number; log: string }> {
  await remove(COPY);
  await createLike(ENV.portalMinContainer, COPY, (env) => env.filter((e) => !names.includes(e.split('=')[0]!)));
  await start(COPY);
  const exitCode = await waitExit(COPY, 60_000);
  return { exitCode, log: await logs(COPY) };
}

test('without MAIL_SERVER_NAME the portal does not start: exit code 1, one log line that names the variable', async () => {
  const r = await startWithout(['MAIL_SERVER_NAME']);
  assert.equal(r.exitCode, 1);
  const lines = r.log.split('\n').filter((l) => l.trim() !== '');
  assert.equal(lines.length, 1, r.log);
  const line = JSON.parse(lines[0]!) as { level: string; msg: string };
  assert.equal(line.level, 'error');
  assert.match(line.msg, /MAIL_SERVER_NAME is required/);
  for (const other of REQUIRED.filter((n) => n !== 'MAIL_SERVER_NAME')) assert.equal(line.msg.includes(other), false, `${other} named although it is set`);
  for (const secret of SECRETS) assert.equal(r.log.includes(secret), false, 'a secret value in the log');
});

test('without any required variable: exit code 1, one log line that names all ten', async () => {
  const r = await startWithout(REQUIRED);
  assert.equal(r.exitCode, 1);
  const lines = r.log.split('\n').filter((l) => l.trim() !== '');
  assert.equal(lines.length, 1, r.log);
  const msg = (JSON.parse(lines[0]!) as { msg: string }).msg;
  for (const name of REQUIRED) assert.match(msg, new RegExp(`\\b${name} is required\\b`), `${name} not named: ${msg}`);
});

async function workerWithout(names: string[]): Promise<{ exitCode: number; log: string }> {
  await remove(WORKER_COPY);
  // worker-ro as the template: read-only, and the copy has no network
  await createLike(ENV.workerReadOnlyContainer, WORKER_COPY, (env) => env.filter((e) => !names.includes(e.split('=')[0]!)));
  await start(WORKER_COPY);
  const exitCode = await waitExit(WORKER_COPY, 60_000);
  return { exitCode, log: await logs(WORKER_COPY) };
}

test('worker without MAILSERVER_CONTAINER (required since 0.2.0): exit code 1, one log line that names it, no token in it', async (t) => {
  const r = await workerWithout(['MAILSERVER_CONTAINER']);
  assert.equal(r.exitCode, 1);
  const lines = r.log.split('\n').filter((l) => l.trim() !== '');
  assert.equal(lines.length, 1, r.log);
  const line = JSON.parse(lines[0]!) as { level: string; msg: string; reason?: string };
  assert.equal(line.level, 'error');
  assert.match(line.reason ?? '', /MAILSERVER_CONTAINER is required/);
  for (const secret of SECRETS) assert.equal(r.log.includes(secret), false, 'a secret value in the log');
  // Not required, only reported: the
  // worker stops at its first problem, so without both required variables it names one.
  const both = await workerWithout(['MAILSERVER_CONTAINER', 'WORKER_TOKEN']);
  t.diagnostic(`worker without WORKER_TOKEN and MAILSERVER_CONTAINER: exit ${both.exitCode}, ${both.log.trim()}`);
});
