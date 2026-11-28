import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, manifest, samplePath, CHROMIUM_FORM_POST, type TestApp } from '../helpers.js';
import { seedPassword } from '../fake-worker.js';
import * as admins from '../../src/db/admins.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

test('every POST route of the manifest refuses a missing or wrong _csrf with 403, before anything else', async () => {
  const a = await startApp();
  apps.push(a);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', new Date());
  // Every POST but autodiscover, which mail apps send without a form (setup-xml.test.ts).
  const posts = manifest().filter((e) => e.method === 'POST' && e.csrf);
  assert.ok(posts.length >= 1);
  assert.deepEqual(manifest().filter((e) => e.method === 'POST' && !e.csrf).map((e) => e.path), ['/autodiscover/autodiscover.xml']);
  const anon = a.client();
  await anon.csrf('/forgot');
  const admin = await a.signIn('root@ops.test');
  const callsBefore = a.fake.calls.length;
  for (const entry of posts) {
    const path = samplePath(entry);
    for (const [who, client] of [['no session', a.client()], ['anonymous', anon], ['server admin', admin]] as const) {
      for (const form of [{}, { _csrf: 'wrong' }, { _csrf: '' }] as Array<Record<string, string>>) {
        const res = await client.post(path, { ...form, address: 'carl@alpha.test', password: 'whatever-long-enough' });
        const body = await res.text();
        assert.equal(res.status, 403, `${entry.path} as ${who} with ${JSON.stringify(form)}`);
        assert.match(body, /data-testid="error-csrf"/, entry.path);
      }
    }
    // a CSRF token of another session does not count either
    const other = a.client();
    const foreign = await other.csrf('/forgot');
    const res = await anon.post(path, { _csrf: foreign });
    assert.equal(res.status, 403, `${entry.path} with a foreign token`);
  }
  assert.equal(a.fake.calls.length, callsBefore, 'no refused POST reached the worker');
});

test('a POST with the right _csrf passes the check', async () => {
  const a = await startApp();
  apps.push(a);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', new Date());
  const c = await a.signIn('root@ops.test');
  const token = await c.csrf('/admin');
  const res = await c.post('/admin/logout', { _csrf: token });
  assert.equal(res.status, 303);
});

test('a POST from a foreign Origin is refused even with a valid token', async () => {
  const a = await startApp();
  apps.push(a);
  const c = a.client();
  const token = await c.csrf('/forgot');
  const res = await c.post('/admin/logout', { _csrf: token }, { origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  const same = await c.post('/admin/logout', { _csrf: token }, { origin: 'https://mailadmin.test' });
  assert.notEqual(same.status, 403);
});

test('what Chromium sends under no-referrer (Origin: null, Sec-Fetch-Site: same-origin) passes in every form family', async () => {
  const a = await startApp();
  apps.push(a);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', new Date());
  const chromium = { ...CHROMIUM_FORM_POST };
  const plain = (c: ReturnType<TestApp['client']>) => {
    c.browser = false; // only the headers given per request below
    return c;
  };

  // self-service: forgot
  const anon = plain(a.client());
  const forgot = await anon.post('/forgot', { _csrf: await anon.csrf('/forgot'), address: 'carl@alpha.test' }, chromium);
  assert.equal(forgot.status, 200);
  assert.match(await forgot.text(), /data-testid="forgot-sent"/);

  // mailbox sign-in, then the mailbox's own form and its sign-out
  const box = plain(a.client());
  const login = await box.post('/mailbox/login', { _csrf: await box.csrf('/mailbox/login'), address: 'carl@alpha.test', password: seedPassword('carl@alpha.test') }, chromium);
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('location'), '/mailbox');
  const token = await box.csrf('/mailbox');
  const recovery = await box.post('/mailbox/recovery', { _csrf: token, address: 'carl.private@example.test' }, chromium);
  assert.equal(recovery.status, 303);
  const out = await box.post('/mailbox/logout', { _csrf: token }, chromium);
  assert.equal(out.status, 303);

  // an admin form, then the admin sign-out
  const root = plain(await a.signIn('root@ops.test'));
  const adminToken = await root.csrf('/admin/admins');
  const add = await root.post('/admin/admins/server', { _csrf: adminToken, email: 'zweit@ops.test' }, chromium);
  assert.equal(add.status, 303);
  assert.ok(admins.isServerAdmin(a.deps.db, 'zweit@ops.test'));
  const create = await root.post('/admin/domains/theta.test/mailboxes', { _csrf: adminToken, local: 'neu', mode: 'link' }, chromium);
  assert.equal(create.status, 201);
  const signOut = await root.post('/admin/logout', { _csrf: adminToken }, chromium);
  assert.equal(signOut.status, 303);
  assert.ok(!a.rawLogs.some((l) => /csrf check failed/.test(l)), 'no POST was refused');
});

test('Origin: null is decided by Sec-Fetch-Site; the token is still required', async () => {
  const a = await startApp();
  apps.push(a);
  const c = a.client();
  c.browser = false;
  const token = await c.csrf('/forgot');
  const post = (headers: Record<string, string>, csrf = token) => c.post('/forgot', { _csrf: csrf, address: 'nobody@alpha.test' }, headers);
  for (const site of ['cross-site', 'same-site', 'none']) {
    const res = await post({ origin: 'null', 'sec-fetch-site': site });
    assert.equal(res.status, 403, site);
    assert.match(await res.text(), /data-testid="error-csrf"/);
  }
  assert.equal((await post({ origin: 'null', 'sec-fetch-site': 'same-origin' })).status, 200);
  assert.equal((await post({ origin: 'null' })).status, 200, 'no Fetch Metadata: the token decides');
  assert.equal((await post({})).status, 200, 'no Origin at all (curl): the token decides');
  for (const headers of [{ origin: 'null', 'sec-fetch-site': 'same-origin' }, { origin: 'null' }, {}] as Array<Record<string, string>>) {
    const res = await post(headers, 'wrong-token');
    assert.equal(res.status, 403, `wrong token with ${JSON.stringify(headers)}`);
  }
  const foreign = await post({ origin: 'https://evil.example', 'sec-fetch-site': 'same-origin' });
  assert.equal(foreign.status, 403, 'a foreign Origin stays refused');
  // the refusal log says which header shape was refused, as fixed words only
  const refusals = a.logs.filter((l) => l.msg === 'csrf check failed');
  assert.ok(refusals.some((l) => l.failed === 'origin' && l.origin === 'null' && l.fetchSite === 'cross-site'));
  assert.ok(refusals.some((l) => l.failed === 'origin' && l.origin === 'other' && l.fetchSite === 'same-origin'));
  assert.ok(refusals.some((l) => l.failed === 'form' && l.origin === 'null' && l.fetchSite === 'same-origin'));
  assert.ok(refusals.some((l) => l.failed === 'form' && l.origin === 'absent' && l.fetchSite === 'absent'));
  assert.ok(!a.rawLogs.some((l) => l.includes('evil.example') || l.includes('wrong-token')));
});
