import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp, type Client } from '../helpers.js';
import { seedPassword } from '../fake-worker.js';
import { setRecoveryContact, getRecoveryContact } from '../../src/db/recovery.js';
import { issueLink, peekLink } from '../../src/policy/links.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(opts: Parameters<typeof startApp>[0] = {}): Promise<TestApp> {
  const a = await startApp(opts);
  apps.push(a);
  const now = a.clock.now();
  for (const [mailbox, value] of [
    ['carl@alpha.test', 'carl.private@example.test'],
    ['dora@alpha.test', 'dora.private@example.test'],
    ['old@theta.test', 'old.private@example.test'],
  ] as const) {
    setRecoveryContact(a.deps.db, { mailbox, value, verifiedAt: now, setBy: 'owner' }, now);
  }
  return a;
}

async function forgot(c: Client, address: string): Promise<{ status: number; body: string }> {
  const res = await c.submit('/forgot', '/forgot', { address });
  return { status: res.status, body: await res.text() };
}

const NEW_PW = 'a fresh password 2026';

/* ------------------------------------------------------------------ forgot */

test('forgot: existing with recovery, unknown, deactivated and the fourth request in an hour look the same; one mail only in the first case', async () => {
  const a = await app();
  const c = a.client();
  const known = await forgot(c, 'carl@alpha.test');
  await a.idle();
  assert.equal(a.mailer.sent.length, 1);
  assert.equal(a.mailer.sent[0]!.to, 'carl.private@example.test');
  a.mailer.clear();

  const unknown = await forgot(c, 'nobody-here@alpha.test');
  const deactivated = await forgot(c, 'old@theta.test');
  const noRecovery = await forgot(c, 'emil@alpha.test');
  const garbage = await forgot(c, 'not an address');
  await a.idle();
  assert.equal(a.mailer.sent.length, 0);

  for (let i = 0; i < 3; i++) await forgot(c, 'dora@alpha.test');
  await a.idle();
  assert.equal(a.mailer.sent.length, 3);
  const fourth = await forgot(c, 'dora@alpha.test');
  await a.idle();
  assert.equal(a.mailer.sent.length, 3, 'the fourth request sends nothing');

  for (const r of [unknown, deactivated, noRecovery, garbage, fourth]) {
    assert.equal(r.status, known.status);
    assert.equal(r.body, known.body);
  }
  assert.equal(known.status, 200);
  assert.match(known.body, /data-testid="forgot-sent"/);
});

test('forgot answers no sooner than LOGIN_MIN_RESPONSE_MS and before the lookup is done', async () => {
  const a = await app({ env: { LOGIN_MIN_RESPONSE_MS: '120' }, fake: { latencyMs: 400 } });
  const c = a.client();
  const token = await c.csrf('/forgot');
  const t0 = Date.now();
  const res = await c.post('/forgot', { _csrf: token, address: 'carl@alpha.test' });
  await res.text();
  const ms = Date.now() - t0;
  assert.ok(ms >= 115, `answered after ${ms} ms`);
  assert.ok(ms < 380, `answered after ${ms} ms, before the slow lookup finished`);
  assert.equal(a.mailer.sent.length, 0, 'the mail is sent after the response');
  await a.idle();
  assert.equal(a.mailer.sent.length, 1);
});

test('forgot with " Carl@Alpha.TEST " acts on carl@alpha.test (link, rate-limit key, worker parameter)', async () => {
  const a = await app();
  const c = a.client();
  await forgot(c, ' Carl@Alpha.TEST ');
  await a.idle();
  const token = a.mailer.tokenFor('carl.private@example.test');
  assert.ok(token);
  assert.equal(peekLink(a.deps.db, 'reset', token, a.clock.now())?.mailbox, 'carl@alpha.test');
  const keys = (a.deps.db.prepare("SELECT key FROM rate_hits WHERE bucket = 'link-addr'").all() as Array<{ key: string }>).map((r) => r.key);
  assert.deepEqual(keys, ['carl@alpha.test']);
  const lookups = a.fake.callsOf('mailbox.get');
  assert.equal(lookups.length, 1);
  assert.equal(lookups[0]!.params.address, 'carl@alpha.test');
  assert.equal(lookups[0]!.actor.kind, 'system');
});

/* ------------------------------------------------------------------ reset */

async function resetLink(a: TestApp, mailbox = 'carl@alpha.test'): Promise<string> {
  return issueLink(a.deps.db, 'reset', mailbox, a.config.resetLinkTtlSeconds, a.clock.now());
}

test('reset: GET shows the form; a GET changes nothing; POST sets the password as the mailbox actor', async () => {
  const a = await app();
  const token = await resetLink(a);
  const c = a.client();
  const page = await c.get(`/reset/${token}`);
  const body = await page.text();
  assert.equal(page.status, 200);
  assert.match(body, /data-testid="reset-form"/);
  assert.match(body, /carl@alpha\.test/);
  assert.equal(a.fake.writeCalls().length, 0);
  assert.ok(peekLink(a.deps.db, 'reset', token, a.clock.now()), 'still valid after GET');

  const res = await c.submit(`/reset/${token}`, `/reset/${token}`, { password: NEW_PW, password2: NEW_PW });
  const done = await res.text();
  assert.equal(res.status, 200);
  assert.match(done, /data-testid="reset-done"/);
  const sets = a.fake.callsOf('mailbox.setPassword');
  assert.equal(sets.length, 1);
  assert.deepEqual(sets[0]!.actor, { kind: 'mailbox', id: 'carl@alpha.test', ip: '127.0.0.1' });
  assert.ok(a.fake.passwordOf('carl@alpha.test', NEW_PW));
  assert.ok(!a.rawLogs.join('\n').includes(NEW_PW), 'no password in a log');
  assert.ok(!a.rawLogs.join('\n').includes(token), 'no token in a log');
});

test('reset: unknown, used, expired, deactivated and deleted all show the same "no longer valid" page with 410', async () => {
  const a = await app();
  const c = a.client();
  const used = await resetLink(a);
  await c.submit(`/reset/${used}`, `/reset/${used}`, { password: NEW_PW, password2: NEW_PW });
  const expired = await resetLink(a);
  const deactivated = await resetLink(a, 'old@theta.test');
  const gone = await resetLink(a, 'ghost@alpha.test');
  a.clock.advance(0);
  const bodies: string[] = [];
  for (const token of ['B'.repeat(43), used, deactivated, gone]) {
    const res = await c.get(`/reset/${token}`);
    assert.equal(res.status, 410, token);
    bodies.push(await res.text());
  }
  a.clock.advance(a.config.resetLinkTtlSeconds + 1);
  const res = await c.get(`/reset/${expired}`);
  assert.equal(res.status, 410);
  bodies.push(await res.text());
  const neutral = (b: string) => b.replace(/\/reset\/[A-Za-z0-9_-]{43}/g, '/reset/TOKEN');
  for (const b of bodies) {
    assert.match(b, /data-testid="link-invalid"/);
    assert.equal(neutral(b), neutral(bodies[0]!));
  }
});

test('reset: the policy is checked before the link is used', async () => {
  const a = await app();
  const token = await resetLink(a);
  const c = a.client();
  for (const [password, password2, reason] of [
    ['short', 'short', 'shape'],
    ['carl@alpha.test', 'carl@alpha.test', 'is_address'],
    ['QwertyQwerty', 'QwertyQwerty', 'common'],
    [NEW_PW, NEW_PW + 'x', 'mismatch'],
  ] as const) {
    const res = await c.submit(`/reset/${token}`, `/reset/${token}`, { password, password2 });
    const body = await res.text();
    assert.equal(res.status, 400, reason);
    assert.match(body, new RegExp(`data-testid="password-error-${reason}"`), reason);
    assert.ok(!body.includes(`value="${password}"`), 'the password is not echoed');
  }
  assert.equal(a.fake.callsOf('mailbox.setPassword').length, 0);
  assert.ok(peekLink(a.deps.db, 'reset', token, a.clock.now()), 'still usable');
});

test('two concurrent POSTs of one reset link: one worker call, one success, one 410, no 5xx', async () => {
  const a = await app({ fake: { latencyMs: 60 } });
  const token = await resetLink(a);
  const c = a.client();
  const csrf = await c.csrf(`/reset/${token}`);
  const [r1, r2] = await Promise.all([
    c.post(`/reset/${token}`, { _csrf: csrf, password: NEW_PW, password2: NEW_PW }),
    c.post(`/reset/${token}`, { _csrf: csrf, password: NEW_PW, password2: NEW_PW }),
  ]);
  const statuses = [r1.status, r2.status].sort();
  await r1.text();
  await r2.text();
  assert.deepEqual(statuses, [200, 410]);
  assert.equal(a.fake.callsOf('mailbox.setPassword').length, 1);
});

test('reset: COMMAND_FAILED with applied "no" → the same link works again; with "unknown" → it does not', async () => {
  const a = await app();
  const c = a.client();
  const token = await resetLink(a);
  a.fake.failNext('mailbox.setPassword', { code: 'COMMAND_FAILED', message: 'boom', details: { applied: 'no' } });
  const r1 = await c.submit(`/reset/${token}`, `/reset/${token}`, { password: NEW_PW, password2: NEW_PW });
  const b1 = await r1.text();
  assert.equal(r1.status, 502);
  assert.match(b1, /data-testid="reset-failed"/);
  const r2 = await c.submit(`/reset/${token}`, `/reset/${token}`, { password: NEW_PW, password2: NEW_PW });
  assert.equal(r2.status, 200);
  await r2.text();

  const token2 = await resetLink(a);
  a.fake.failNext('mailbox.setPassword', { code: 'COMMAND_FAILED', message: 'timeout', details: { applied: 'unknown' } });
  const r3 = await c.submit(`/reset/${token2}`, `/reset/${token2}`, { password: NEW_PW, password2: NEW_PW });
  const b3 = await r3.text();
  assert.equal(r3.status, 502);
  assert.match(b3, /data-testid="reset-unknown"/);
  assert.equal((await c.get(`/reset/${token2}`)).status, 410);
});

test('reset: the worker unreachable before connecting → the link stays valid', async () => {
  const a = await app();
  const c = a.client();
  const token = await resetLink(a);
  a.fake.failNext('mailbox.setPassword', 'unreachable');
  const r1 = await c.submit(`/reset/${token}`, `/reset/${token}`, { password: NEW_PW, password2: NEW_PW });
  assert.equal(r1.status, 503);
  await r1.text();
  assert.ok(peekLink(a.deps.db, 'reset', token, a.clock.now()));
});

test('after a reset: the other open link is invalid, the mailbox session is gone, two notices were sent', async () => {
  const a = await app();
  const owner = a.client();
  const login = await owner.submit('/mailbox/login', '/mailbox/login', { address: 'carl@alpha.test', password: seedPassword('carl@alpha.test') });
  assert.equal(login.status, 303);
  assert.equal((await owner.get('/mailbox')).status, 200);
  const other = await resetLink(a);
  const token = await resetLink(a);
  const c = a.client();
  const res = await c.submit(`/reset/${token}`, `/reset/${token}`, { password: NEW_PW, password2: NEW_PW });
  assert.equal(res.status, 200);
  await a.idle();
  assert.equal((await c.get(`/reset/${other}`)).status, 410);
  const after = await owner.get('/mailbox');
  assert.equal(after.status, 303);
  assert.equal(after.headers.get('location'), '/mailbox/login');
  const notices = a.mailer.sent.filter((m) => /geändert/.test(m.subject));
  assert.deepEqual(notices.map((m) => m.to).sort(), ['carl.private@example.test', 'carl@alpha.test']);
});

test('reset in read-only mode: the page explains it, and the link stays valid', async () => {
  const a = await app({ fake: { readOnly: true } });
  const token = await resetLink(a);
  const c = a.client();
  const page = await c.get(`/reset/${token}`);
  const body = await page.text();
  assert.match(body, /data-testid="readonly-notice"/);
  assert.match(body, /Nur-Lese-Modus/);
  const csrf = await c.csrf('/forgot');
  const res = await c.post(`/reset/${token}`, { _csrf: csrf, password: NEW_PW, password2: NEW_PW });
  const b2 = await res.text();
  assert.equal(res.status, 423);
  assert.match(b2, /data-testid="readonly-notice"/);
  assert.ok(peekLink(a.deps.db, 'reset', token, a.clock.now()), 'still valid');
  a.fake.readOnly = false;
  const ok = await c.submit(`/reset/${token}`, `/reset/${token}`, { password: NEW_PW, password2: NEW_PW });
  assert.equal(ok.status, 200);
});

test('an admin-issued link opens the same reset page', async () => {
  const a = await app();
  const token = issueLink(a.deps.db, 'admin_set', 'dora@alpha.test', a.config.adminLinkTtlSeconds, a.clock.now());
  const c = a.client();
  assert.match(await (await c.get(`/reset/${token}`)).text(), /data-testid="reset-form"/);
  const res = await c.submit(`/reset/${token}`, `/reset/${token}`, { password: NEW_PW, password2: NEW_PW });
  assert.equal(res.status, 200);
  assert.ok(a.fake.passwordOf('dora@alpha.test', NEW_PW));
});

/* ------------------------------------------------------------------ mailbox login */

async function login(c: Client, address: string, password: string): Promise<{ status: number; body: string; location: string | null }> {
  const res = await c.submit('/mailbox/login', '/mailbox/login', { address, password });
  return { status: res.status, body: await res.text(), location: res.headers.get('location') };
}

test('login: wrong password, unknown address, deactivated mailbox and over the limit give the same page and status', async () => {
  const a = await app();
  const c = a.client();
  const wrong = await login(c, 'carl@alpha.test', 'not the password at all');
  const unknown = await login(c, 'nobody-here@alpha.test', 'not the password at all');
  const deactivated = await login(c, 'old@theta.test', seedPassword('old@theta.test'));
  for (let i = 0; i < 4; i++) await login(c, 'carl@alpha.test', 'not the password at all');
  const limited = await login(c, 'carl@alpha.test', seedPassword('carl@alpha.test'));
  assert.equal(wrong.status, 401);
  assert.match(wrong.body, /data-testid="login-failed"/);
  for (const r of [unknown, deactivated, limited]) {
    assert.equal(r.status, wrong.status);
    assert.equal(r.body, wrong.body);
  }
  assert.ok(!wrong.body.includes('carl@alpha.test'), 'the address is not echoed');
});

test('login: the sixth attempt within 15 minutes never reaches the worker; a correct password then still gets the neutral page', async () => {
  const a = await app();
  const c = a.client();
  for (let i = 0; i < 5; i++) await login(c, 'carl@alpha.test', `wrong password number ${i}`);
  assert.equal(a.fake.callsOf('mailbox.verifyPassword').length, 5);
  const sixth = await login(c, 'carl@alpha.test', seedPassword('carl@alpha.test'));
  assert.equal(sixth.status, 401);
  assert.equal(a.fake.callsOf('mailbox.verifyPassword').length, 5);
  a.clock.advance(901);
  const later = await login(c, 'carl@alpha.test', seedPassword('carl@alpha.test'));
  assert.equal(later.status, 303);
});

test('login with " Carl@Alpha.TEST " acts on carl@alpha.test; five spellings exhaust the per-address limit', async () => {
  const a = await app();
  const ok = await login(a.client(), ' Carl@Alpha.TEST ', seedPassword('carl@alpha.test'));
  assert.equal(ok.status, 303);
  assert.equal(a.fake.callsOf('mailbox.verifyPassword')[0]!.params.address, 'carl@alpha.test');
  const c = a.client();
  for (const spelling of ['CARL@alpha.test', ' carl@ALPHA.test', 'Carl@Alpha.Test ', 'carl@alpha.TEST', '  cArL@aLpHa.tEsT']) {
    await login(c, spelling, 'wrong wrong wrong wrong');
  }
  const calls = a.fake.callsOf('mailbox.verifyPassword').length;
  const blocked = await login(a.client(), 'carl@alpha.test', seedPassword('carl@alpha.test'));
  assert.equal(blocked.status, 401);
  assert.equal(a.fake.callsOf('mailbox.verifyPassword').length, calls, 'blocked before the worker');
  const keys = new Set((a.deps.db.prepare("SELECT key FROM rate_hits WHERE bucket = 'pw-addr'").all() as Array<{ key: string }>).map((r) => r.key));
  assert.deepEqual([...keys], ['carl@alpha.test']);
});

test('login takes at least LOGIN_MIN_RESPONSE_MS, also for a malformed address', async () => {
  const a = await app({ env: { LOGIN_MIN_RESPONSE_MS: '100' } });
  const c = a.client();
  const token = await c.csrf('/mailbox/login');
  for (const address of ['carl@alpha.test', 'x']) {
    const t0 = Date.now();
    const res = await c.post('/mailbox/login', { _csrf: token, address, password: 'wrong wrong wrong' });
    await res.text();
    assert.ok(Date.now() - t0 >= 95, address);
  }
});

test('mailbox session: a new id at login, 901 s later the login page, and it cannot open /admin', async () => {
  const a = await app();
  const c = a.client();
  await c.csrf('/mailbox/login');
  const anonId = c.cookies.get('__Host-mailadmin');
  const ok = await login(c, 'carl@alpha.test', seedPassword('carl@alpha.test'));
  assert.equal(ok.status, 303);
  assert.equal(ok.location, '/mailbox');
  assert.notEqual(c.cookies.get('__Host-mailadmin'), anonId);
  const home = await c.get('/mailbox');
  const body = await home.text();
  assert.equal(home.status, 200);
  assert.match(body, /data-testid="password-form"/);
  assert.match(body, /data-testid="recovery-form"/);
  assert.match(body, /c…e@e…e\.test/, 'the recovery address masked');
  assert.ok(!body.includes('carl.private@example.test'));
  const admin = await c.get('/admin');
  assert.equal(admin.status, 303);
  assert.match(admin.headers.get('location') ?? '', /^\/admin\/login/);
  a.clock.advance(901);
  const later = await c.get('/mailbox');
  assert.equal(later.status, 303);
  assert.equal(later.headers.get('location'), '/mailbox/login');
});

test('mailbox: change password; the current session survives, others end; notices go out', async () => {
  const a = await app();
  const c = a.client();
  const second = a.client();
  await login(c, 'carl@alpha.test', seedPassword('carl@alpha.test'));
  await login(second, 'carl@alpha.test', seedPassword('carl@alpha.test'));
  const link = await resetLink(a);
  const res = await c.submit('/mailbox', '/mailbox/password', { password: NEW_PW, password2: NEW_PW });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/mailbox');
  const page = await c.get('/mailbox');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /data-testid="flash-password-changed"/);
  assert.equal((await second.get('/mailbox')).status, 303, 'the other session ended');
  assert.equal(peekLink(a.deps.db, 'reset', link, a.clock.now()), null, 'open links revoked');
  assert.ok(a.fake.passwordOf('carl@alpha.test', NEW_PW));
  await a.idle();
  assert.equal(a.mailer.sent.filter((m) => /geändert/.test(m.subject)).length, 2);
  const sets = a.fake.callsOf('mailbox.setPassword');
  assert.deepEqual(sets[0]!.actor, { kind: 'mailbox', id: 'carl@alpha.test', ip: '127.0.0.1' });
});

/* ------------------------------------------------------------------ recovery */

test('recovery: the mailbox itself (any case) is refused', async () => {
  const a = await app();
  const c = a.client();
  await login(c, 'carl@alpha.test', seedPassword('carl@alpha.test'));
  for (const address of ['carl@alpha.test', ' CARL@Alpha.Test ']) {
    const res = await c.submit('/mailbox', '/mailbox/recovery', { address });
    const body = await res.text();
    assert.equal(res.status, 400);
    assert.match(body, /data-testid="recovery-error-self"/);
  }
  assert.equal(a.mailer.sent.length, 0);
});

test('recovery: a new address takes effect only after the confirmation POST; the GET changes nothing', async () => {
  const a = await app();
  const c = a.client();
  await login(c, 'carl@alpha.test', seedPassword('carl@alpha.test'));
  const res = await c.submit('/mailbox', '/mailbox/recovery', { address: 'Carl.New@Example.TEST' });
  assert.equal(res.status, 303);
  await a.idle();
  assert.equal(getRecoveryContact(a.deps.db, 'carl@alpha.test')?.value, 'carl.private@example.test', 'the old one still counts');
  const confirm = a.mailer.to('carl.new@example.test');
  assert.equal(confirm.length, 1);
  assert.equal(a.mailer.to('carl@alpha.test').length, 1, 'the mailbox got a notice');
  const token = a.mailer.tokenFor('carl.new@example.test', 'recovery/confirm');
  assert.ok(token);

  const other = a.client();
  const page = await other.get(`/recovery/confirm/${token}`);
  const body = await page.text();
  assert.equal(page.status, 200);
  assert.match(body, /data-testid="recovery-confirm-form"/);
  await other.get(`/recovery/confirm/${token}`);
  assert.equal(getRecoveryContact(a.deps.db, 'carl@alpha.test')?.value, 'carl.private@example.test', 'GET changed nothing');

  const done = await other.submit(`/recovery/confirm/${token}`, `/recovery/confirm/${token}`, {});
  assert.equal(done.status, 200);
  assert.match(await done.text(), /data-testid="recovery-confirmed"/);
  const now = getRecoveryContact(a.deps.db, 'carl@alpha.test');
  assert.equal(now?.value, 'carl.new@example.test');
  assert.ok(now?.verifiedAt);
  assert.equal((await other.get(`/recovery/confirm/${token}`)).status, 410);
});

test('two concurrent confirmation POSTs: one success, one 410, no 5xx', async () => {
  const a = await app();
  const token = issueLink(a.deps.db, 'recovery_confirm', 'dora@alpha.test', 86400, a.clock.now(), { address: 'dora.new@example.test' });
  const c = a.client();
  const csrf = await c.csrf(`/recovery/confirm/${token}`);
  const [r1, r2] = await Promise.all([
    c.post(`/recovery/confirm/${token}`, { _csrf: csrf }),
    c.post(`/recovery/confirm/${token}`, { _csrf: csrf }),
  ]);
  await r1.text();
  await r2.text();
  assert.deepEqual([r1.status, r2.status].sort(), [200, 410]);
  assert.equal(getRecoveryContact(a.deps.db, 'dora@alpha.test')?.value, 'dora.new@example.test');
});

test('mailbox logout ends the session', async () => {
  const a = await app();
  const c = a.client();
  await login(c, 'carl@alpha.test', seedPassword('carl@alpha.test'));
  const res = await c.submit('/mailbox', '/mailbox/logout', {});
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/');
  assert.equal((await c.get('/mailbox')).status, 303);
});
