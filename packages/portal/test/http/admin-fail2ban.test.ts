import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, samplePath, manifest, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(): Promise<TestApp> {
  const a = await startApp();
  apps.push(a);
  const now = a.clock.now();
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', now);
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', now);
  return a;
}

test('every fail2ban route as domain admin → 403 and no worker call', async () => {
  const a = await app();
  const routes = manifest().filter((e) => e.path.startsWith('/admin/fail2ban'));
  assert.ok(routes.length >= 5, `${routes.length} routes`);
  const anna = await a.signIn('anna@alpha.test');
  const csrf = await anna.csrf('/admin');
  for (const r of routes) {
    const before = a.fake.calls.length;
    const res = r.method === 'GET' ? await anna.get(samplePath(r)) : await anna.post(samplePath(r), { _csrf: csrf, ip: '203.0.113.5', mode: 'once', scope: 'runtime' });
    assert.equal(res.status, 403, `${r.method} ${r.path}`);
    await res.text();
    assert.equal(a.fake.calls.length, before, `${r.method} ${r.path}`);
  }
});

test('filters reach the worker normalized; an invalid IP filter shows a message and asks nothing', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const res = await root.get('/admin/fail2ban?login=Info@Beta.Test&jail=Postfix');
  const body = await res.text();
  assert.equal(res.status, 200);
  const call = a.fake.callsOf('fail2ban.bans.list').at(-1)!;
  assert.deepEqual(call.params, { filter: { login: 'info@beta.test', jail: 'postfix' }, page: 1, pageSize: 50 });
  assert.match(body, /data-testid="ban-198\.51\.100\.7"/);
  assert.match(body, /name="login"[^>]*value="info@beta\.test"/);

  const before = a.fake.callsOf('fail2ban.bans.list').length;
  const bad = await root.get('/admin/fail2ban?ip=203.0.113.5%3Cscript%3E');
  const badBody = await bad.text();
  assert.equal(bad.status, 400);
  assert.match(badBody, /data-testid="filter-error-ip"/);
  assert.ok(!badBody.includes('<script>'));
  assert.equal(a.fake.callsOf('fail2ban.bans.list').length, before);
});

test('log lines and logins are HTML-escaped; tried logins and jails are shown', async () => {
  const a = await app();
  a.fake.state.bans.unshift({
    ip: '192.0.2.66',
    jails: [{ jail: 'dovecot', bannedAt: '2026-11-25T09:00:00.000Z', expiresAt: null }],
    failures: 3,
    logins: ['x"><img src=x onerror=alert(2)>@alpha.test'],
    matches: ['Nov 25 dovecot: auth failed user=<img src=x onerror=alert(1)>'],
    newestAt: '2026-11-25T09:00:00.000Z',
  });
  const root = await a.signIn('root@ops.test');
  const body = await (await root.get('/admin/fail2ban')).text();
  assert.ok(!body.includes('<img src=x'), 'no live tag');
  assert.ok(body.includes('x&quot;&gt;&lt;img src=x onerror=alert(2)&gt;@alpha.test'));
  assert.ok(body.includes('user=&lt;img src=x onerror=alert(1)&gt;'));
  assert.match(body, /data-testid="ban-jail-203\.0\.113\.66-postfix"/);
  assert.match(body, /data-testid="ban-logins-203\.0\.113\.5"[^>]*>[\s\S]*carl@alpha\.test/);
});

test('paging: 50 per page; the page 3 link carries the filters', async () => {
  const a = await app();
  for (let i = 0; i < 130; i++) {
    a.fake.state.bans.push({
      ip: `192.0.2.${i}`,
      jails: [{ jail: 'dovecot', bannedAt: '2026-11-20T00:00:00.000Z', expiresAt: null }],
      failures: 1,
      logins: ['eve@alpha.test'],
      matches: [],
      newestAt: `2026-11-20T00:${String(i % 60).padStart(2, '0')}:00.000Z`,
    });
  }
  const root = await a.signIn('root@ops.test');
  const body = await (await root.get('/admin/fail2ban?domain=alpha.test&jail=dovecot')).text();
  const rows = body.match(/data-testid="ban-[0-9a-f.:]+"/g) ?? [];
  assert.equal(rows.length, 50);
  assert.match(body, /href="\/admin\/fail2ban\?domain=alpha\.test&amp;jail=dovecot&amp;page=3"[^>]*data-testid="pager-page-3"/);
  const third = await (await root.get('/admin/fail2ban?domain=alpha.test&jail=dovecot&page=3')).text();
  assert.equal((third.match(/data-testid="ban-[0-9a-f.:]+"/g) ?? []).length, 132 - 100);
});

test('unban: permanent without a note is refused; once works and comes back to the filtered list', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const list = '/admin/fail2ban?login=carl@alpha.test';
  const refused = await root.submit(list, '/admin/fail2ban/unban', { ip: '203.0.113.5', mode: 'permanent', note: '' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /data-testid="unban-error-note"/);
  assert.equal(a.fake.callsOf('fail2ban.unban').length, 0);
  const ok = await root.submit(list, '/admin/fail2ban/unban', { ip: '203.0.113.5', mode: 'once', q: '?login=carl%40alpha.test' });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/admin/fail2ban?login=carl%40alpha.test');
  assert.equal(a.fake.state.bans.some((b) => b.ip === '203.0.113.5'), false);
});

test('exceptions page: runtime and permanent entries with notes; /8 refused with the /16 message; remove works', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const page = '/admin/fail2ban/ignores';
  const first = await (await root.get(page)).text();
  assert.match(first, /data-testid="ignore-runtime-192\.0\.2\.10"/);
  const before = a.fake.calls.length;
  const wide = await root.submit(page, page, { ip: '10.0.0.0/8', note: 'Büro' });
  const wideBody = await wide.text();
  assert.equal(wide.status, 400);
  assert.match(wideBody, /data-testid="ignore-error-too_wide"/);
  assert.match(wideBody, /\/16/);
  assert.equal(a.fake.calls.filter((c) => c.task === 'fail2ban.unban').length, 0);
  assert.ok(a.fake.calls.length >= before);

  const added = await root.submit(page, page, { ip: '192.0.2.0/24', note: 'Büro <Wien>' });
  assert.equal(added.status, 303);
  const after = await (await root.get(page)).text();
  assert.match(after, /data-testid="ignore-permanent-192\.0\.2\.0\/24"/);
  assert.ok(after.includes('Büro &lt;Wien&gt;'));
  const removed = await root.submit(page, '/admin/fail2ban/ignores/remove', { ip: '192.0.2.10', scope: 'runtime' });
  assert.equal(removed.status, 303);
  assert.equal(a.fake.state.ignores.runtime.some((r) => r.ip === '192.0.2.10'), false);
});
