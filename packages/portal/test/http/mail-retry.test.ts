/**
 * The mail retries through HTTP: the request that causes a mail never waits for its retries, the
 * public answer stays uniform, and a mail that is finally lost shows in the Protokoll
 * page, selectable in the action filter.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';
import { setRecoveryContact } from '../../src/db/recovery.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(opts: Parameters<typeof startApp>[0] = {}): Promise<TestApp> {
  const a = await startApp(opts);
  apps.push(a);
  const now = a.clock.now();
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', now);
  setRecoveryContact(a.deps.db, { mailbox: 'carl@alpha.test', value: 'carl.private@example.test', verifiedAt: now, setBy: 'owner' }, now);
  return a;
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), what);
}

const BASE = '/admin/domains/alpha.test';

test('forgot: submission down → the same answer as for an unknown address, at once; the mail waits for its retry', async () => {
  const a = await app({ mailRetryDelaysMs: [60_000, 60_000, 60_000] });
  a.mailer.failing = 'connection';
  const c = a.client();
  const t0 = Date.now();
  const known = await c.submit('/forgot', '/forgot', { address: 'carl@alpha.test' });
  const knownBody = await known.text();
  const ms = Date.now() - t0;
  await until(() => a.deps.outbox.waiting === 1, 'the reset mail waits for its retry');
  assert.equal(a.mailer.attempts.length, 1);
  assert.ok(ms < 2_000, `answered after ${ms} ms, retries take a minute`);

  const unknown = await c.submit('/forgot', '/forgot', { address: 'nobody-here@alpha.test' });
  assert.equal(unknown.status, known.status);
  assert.equal(await unknown.text(), knownBody);
  assert.match(knownBody, /data-testid="forgot-sent"/);
  assert.equal(a.deps.outbox.stop(), 1);
});

test('admin link sent to the recovery address: the page answers while the mail still waits for its retry; the wording stays', async () => {
  const a = await app({ mailRetryDelaysMs: [60_000, 60_000, 60_000] });
  a.mailer.failing = 'timeout';
  const root = await a.signIn('root@ops.test');
  const page = `${BASE}/mailboxes/carl@alpha.test`;
  const res = await root.submit(page, `${page}/link`, { send: 'on' });
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.match(body, /data-testid="admin-link"/);
  await until(() => a.deps.outbox.waiting === 1, 'the link mail waits for its retry');
  assert.equal(a.mailer.attempts.length, 1);
  assert.equal((a.deps.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'mail.failed'").get() as { n: number }).n, 0, 'nothing final yet');
  assert.equal(a.deps.outbox.stop(), 1);
});

test('a lost mail shows in the Protokoll page as mail.failed, selectable in the action filter, with no secret in it', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const empty = await (await root.get('/admin/audit')).text();
  assert.match(empty, /<option value="mail\.failed"\s*>Mail nicht zugestellt<\/option>/, 'offered before the first one happens, by its name');

  a.mailer.failing = 'connection';
  const page = `${BASE}/mailboxes/carl@alpha.test`;
  const set = await root.submit(page, `${page}/password`, { password: 'a fresh password 2026', password2: 'a fresh password 2026' });
  assert.equal(set.status, 303);
  await a.idle();
  assert.equal(a.mailer.attempts.length, 8, 'two notices, four attempts each');

  const list = await (await root.get('/admin/audit?action=mail.failed')).text();
  const rows = list.match(/data-testid="audit-row-\d+"/g) ?? [];
  assert.equal(rows.length, 2);
  assert.match(list, /data-testid="audit-outcome-failed"/);
  assert.match(list, /kind=password_notice to=carl@alpha\.test attempts=4 error=connection/);
  assert.match(list, /kind=password_notice to=c…e@e…e\.test attempts=4 error=connection/);
  assert.match(list, /<option value="mail\.failed"\s*selected>Mail nicht zugestellt<\/option>/);
  assert.doesNotMatch(list, /carl\.private@example\.test|a fresh password|dummy-smtp-password/);
  const byDomain = await (await root.get('/admin/audit?domain=alpha.test&action=mail.failed')).text();
  assert.equal((byDomain.match(/data-testid="audit-row-\d+"/g) ?? []).length, 2, 'filed under the mailbox domain');
});
