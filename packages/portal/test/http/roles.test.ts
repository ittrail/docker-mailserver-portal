import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

test('a domain admin removed from all domains gets "no access" on the next request of the existing session', async () => {
  const a = await startApp();
  apps.push(a);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', new Date());
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', new Date());
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'beta.test', 'root@ops.test', new Date());
  const c = await a.signIn('anna@alpha.test');
  const first = await c.get('/admin');
  assert.equal(first.status, 200);
  assert.match(await first.text(), /alpha\.test/);
  admins.removeDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test');
  const second = await c.get('/admin');
  const body2 = await second.text();
  assert.equal(second.status, 200);
  assert.doesNotMatch(body2, /data-testid="domain-link-alpha\.test"/, 'alpha.test is gone at once');
  admins.removeDomainAdmin(a.deps.db, 'anna@alpha.test', 'beta.test');
  const third = await c.get('/admin');
  const body3 = await third.text();
  assert.equal(third.status, 403);
  assert.match(body3, /data-testid="no-access"/);
});

test('a domain admin is refused on a server-admin route; promoting takes effect on the next request', async () => {
  const a = await startApp({
    extraRoutes: [{ method: 'GET', path: '/admin/only-server', role: 'server_admin', handler: (ctx) => ctx.res.send('server ok') }],
  });
  apps.push(a);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', new Date());
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', new Date());
  const c = await a.signIn('anna@alpha.test');
  const refused = await c.get('/admin/only-server');
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /data-testid="error-403"/);
  admins.addServerAdmin(a.deps.db, 'anna@alpha.test', 'root@ops.test', new Date());
  const ok = await c.get('/admin/only-server');
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), 'server ok');
});

test('the admin landing page differs by role', async () => {
  const a = await startApp();
  apps.push(a);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', new Date());
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', new Date());
  const root = await a.signIn('root@ops.test');
  const rootBody = await (await root.get('/admin')).text();
  assert.match(rootBody, /data-testid="nav-fail2ban"/);
  assert.match(rootBody, /data-testid="nav-admins"/);
  const anna = await a.signIn('anna@alpha.test');
  const annaBody = await (await anna.get('/admin')).text();
  assert.doesNotMatch(annaBody, /data-testid="nav-fail2ban"/);
  assert.match(annaBody, /data-testid="domain-link-alpha\.test"/);
});
