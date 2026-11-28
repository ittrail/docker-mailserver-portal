import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, samplePath, manifest, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';
import { audit } from '../../src/db/audit.js';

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

test('admins and audit pages: a domain admin gets 403 on every route, and nothing changes', async () => {
  const a = await app();
  const routes = manifest().filter((e) => e.path.startsWith('/admin/admins') || e.path.startsWith('/admin/audit'));
  assert.ok(routes.length >= 6, `${routes.length} routes`);
  const anna = await a.signIn('anna@alpha.test');
  const csrf = await anna.csrf('/admin');
  const before = a.deps.db.prepare('SELECT count(*) AS n FROM server_admins').get() as { n: number };
  for (const r of routes) {
    const res = r.method === 'GET' ? await anna.get(samplePath(r)) : await anna.post(samplePath(r), { _csrf: csrf, email: 'anna@alpha.test', domain: 'beta.test' });
    assert.equal(res.status, 403, `${r.method} ${r.path}`);
    await res.text();
  }
  assert.deepEqual(a.deps.db.prepare('SELECT count(*) AS n FROM server_admins').get(), before);
  assert.deepEqual(admins.domainsOf(a.deps.db, 'anna@alpha.test'), ['alpha.test']);
});

test('add a server admin with an invitation: bilingual, with PUBLIC_URL and the address; the person has the rights at once', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const r = await root.submit('/admin/admins', '/admin/admins/server', { email: ' Neu@Example.Test ', invite: 'on' });
  assert.equal(r.status, 303);
  assert.match(await (await root.get('/admin/admins')).text(), /data-testid="flash-admin-added"/);
  assert.ok(admins.isServerAdmin(a.deps.db, 'neu@example.test'));
  await a.deps.background.idle();
  const mail = a.mailer.to('neu@example.test')[0];
  assert.ok(mail, 'invitation sent');
  assert.match(mail.text, /Mail-Verwaltung/);
  assert.match(mail.text, /mail administration/);
  assert.ok(mail.text.includes('https://mailadmin.test'));
  assert.ok(mail.text.includes('neu@example.test'));
  const neu = await a.signIn('neu@example.test');
  assert.equal((await neu.get('/admin/admins')).status, 200);
  // without the box ticked, no mail
  await root.submit('/admin/admins', '/admin/admins/server', { email: 'stumm@example.test' });
  await a.deps.background.idle();
  assert.equal(a.mailer.to('stumm@example.test').length, 0);
});

test('the last server admin cannot be removed; another one can, and loses the rights at the next request', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const last = await root.submit('/admin/admins', '/admin/admins/server/remove', { email: 'root@ops.test' });
  assert.equal(last.status, 409);
  assert.match(await last.text(), /data-testid="admins-error-last"/);
  assert.ok(admins.isServerAdmin(a.deps.db, 'root@ops.test'));

  admins.addServerAdmin(a.deps.db, 'zweit@ops.test', 'root@ops.test', a.clock.now());
  const zweit = await a.signIn('zweit@ops.test');
  assert.equal((await zweit.get('/admin/admins')).status, 200);
  const page = await (await root.get('/admin/admins')).text();
  assert.match(page, /data-testid="server-admin-remove-zweit@ops\.test"/);
  const ok = await root.submit('/admin/admins', '/admin/admins/server/remove', { email: 'zweit@ops.test' });
  assert.equal(ok.status, 303);
  assert.equal((await zweit.get('/admin/admins')).status, 403, 'read fresh on every request');
});

test('domain admins: add for a known domain (also a portal-only one), refuse an unknown one, remove', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin/admins')).text();
  assert.match(page, /<select[^>]*name="domain"[^>]*data-testid="domain-admin-domain"/);
  assert.match(page, /<option value="alpha\.test"\s*>/);
  const unknown = await root.submit('/admin/admins', '/admin/admins/domain', { email: 'eva@example.test', domain: 'nirgends.test' });
  assert.equal(unknown.status, 400);
  assert.match(await unknown.text(), /data-testid="admins-error-domain_unknown"/);
  const ok = await root.submit('/admin/admins', '/admin/admins/domain', { email: 'eva@example.test', domain: 'beta.test', invite: 'on' });
  assert.equal(ok.status, 303);
  assert.deepEqual(admins.domainsOf(a.deps.db, 'eva@example.test'), ['beta.test']);
  await a.deps.background.idle();
  assert.match(a.mailer.to('eva@example.test')[0]!.text, /beta\.test/);
  const eva = await a.signIn('eva@example.test');
  assert.equal((await eva.get('/admin/domains/beta.test/mailboxes')).status, 200);
  const list = await (await root.get('/admin/admins')).text();
  assert.match(list, /data-testid="domain-admin-row-beta\.test-eva@example\.test"/);
  const gone = await root.submit('/admin/admins', '/admin/admins/domain/remove', { email: 'eva@example.test', domain: 'beta.test' });
  assert.equal(gone.status, 303);
  assert.equal((await eva.get('/admin/domains/beta.test/mailboxes')).status, 403);
});

test('audit page: newest first, filters by action, actor, domain and time, paged, invalid filters named', async () => {
  const a = await app();
  const db = a.deps.db;
  const base = Date.parse('2026-11-20T10:00:00Z');
  for (let i = 0; i < 60; i++) {
    audit(db, new Date(base + i * 60_000), { actor: 'root@ops.test', role: 'server_admin', ip: '192.0.2.1', action: 'mailbox.create', target: `m${i}@alpha.test`, outcome: 'ok' });
  }
  audit(db, new Date('2026-11-18T10:00:00Z'), { actor: 'anna@alpha.test', role: 'domain_admin', ip: '192.0.2.2', action: 'alias.add_target', target: 'x@beta.test', outcome: 'refused' });
  const root = await a.signIn('root@ops.test');
  const first = await (await root.get('/admin/audit?action=mailbox.create')).text();
  const rows = first.match(/data-testid="audit-row-\d+"/g) ?? [];
  assert.equal(rows.length, 50);
  assert.ok(first.indexOf('m59@alpha.test') < first.indexOf('m58@alpha.test'), 'newest first');
  assert.match(first, /href="\/admin\/audit\?action=mailbox\.create&amp;page=2"[^>]*data-testid="pager-page-2"/);
  const second = await (await root.get('/admin/audit?action=mailbox.create&page=2')).text();
  assert.equal((second.match(/data-testid="audit-row-\d+"/g) ?? []).length, 10);

  const byActor = await (await root.get('/admin/audit?actor=Anna@Alpha.Test')).text();
  assert.match(byActor, /x@beta\.test/);
  assert.match(byActor, /data-testid="audit-outcome-refused"/);
  assert.doesNotMatch(byActor, /m1@alpha\.test/);
  const byDomain = await (await root.get('/admin/audit?domain=beta.test')).text();
  assert.match(byDomain, /x@beta\.test/);
  assert.doesNotMatch(byDomain, /m1@alpha\.test/);
  const byTime = await (await root.get('/admin/audit?from=2026-11-18&to=2026-11-19')).text();
  assert.match(byTime, /x@beta\.test/);
  assert.doesNotMatch(byTime, /m1@alpha\.test/);

  const bad = await root.get('/admin/audit?from=gestern&actor=%3Cx%3E');
  const badBody = await bad.text();
  assert.equal(bad.status, 400);
  assert.match(badBody, /data-testid="filter-error-from"/);
  assert.match(badBody, /data-testid="filter-error-actor"/);
  assert.ok(!badBody.includes('<x>'));
});
