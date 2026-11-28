import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp } from '../helpers.js';
import * as admins from '../../src/db/admins.js';
import { upsertDomain } from '../../src/db/domains.js';
import { operatorDomain, splitTxt } from '../fake-dns.js';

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

test('overview: a portal-only domain shows with zero counters; a domain admin sees only theirs and no add form', async () => {
  const a = await app();
  upsertDomain(a.deps.db, 'fresh.test', 'root@ops.test', a.clock.now());
  const root = await a.signIn('root@ops.test');
  const page = await (await root.get('/admin/domains')).text();
  assert.match(page, /data-testid="domain-row-fresh\.test"/);
  assert.match(page, /data-testid="domain-counts-fresh\.test"[^>]*>[^<]*0/);
  assert.match(page, /data-testid="domain-add-form"/);
  const anna = await a.signIn('anna@alpha.test');
  const own = await (await anna.get('/admin/domains')).text();
  assert.match(own, /data-testid="domain-row-alpha\.test"/);
  assert.doesNotMatch(own, /data-testid="domain-row-beta\.test"/);
  assert.doesNotMatch(own, /data-testid="domain-row-fresh\.test"/);
  assert.doesNotMatch(own, /data-testid="domain-add-form"/);
  assert.equal((await anna.get('/admin/domains/beta.test')).status, 403);
});

test('add domain as domain admin → 403; as server admin → the records to enter, with the pending key', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const csrf = await anna.csrf('/admin');
  const before = a.fake.calls.length;
  const refused = await anna.post('/admin/domains', { _csrf: csrf, name: 'neu.test' });
  assert.equal(refused.status, 403);
  assert.equal(a.fake.calls.length, before);

  const root = await a.signIn('root@ops.test');
  const added = await root.submit('/admin/domains', '/admin/domains', { name: 'Neu.Test' });
  assert.equal(added.status, 303);
  assert.equal(added.headers.get('location'), '/admin/domains/neu.test/dns');
  const dns = await (await root.get('/admin/domains/neu.test/dns')).text();
  const pending = a.fake.state.dkim['neu.test']!.pending!;
  assert.match(dns, /data-testid="flash-domain-added"/);
  assert.match(dns, /data-testid="record-mx"/);
  assert.match(dns, /data-testid="record-spf"/);
  assert.match(dns, /data-testid="record-dmarc"/);
  assert.match(dns, /data-testid="record-dkim"/);
  assert.ok(dns.includes(pending.dnsName));
  assert.ok(dns.includes(pending.publicKey.slice(0, 200)));
  assert.ok(dns.includes('_dmarc.neu.test'));
});

test('limit: server admin sets it, a domain admin may not', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const r = await root.submit('/admin/domains/alpha.test', '/admin/domains/alpha.test/limit', { limit: '20' });
  assert.equal(r.status, 303);
  const page = await (await root.get('/admin/domains/alpha.test')).text();
  assert.match(page, /data-testid="limit-form"/);
  assert.match(page, /name="limit"[^>]*value="20"/);
  const anna = await a.signIn('anna@alpha.test');
  const own = await (await anna.get('/admin/domains/alpha.test')).text();
  assert.doesNotMatch(own, /data-testid="limit-form"/);
  const csrf = await anna.csrf('/admin');
  assert.equal((await anna.post('/admin/domains/alpha.test/limit', { _csrf: csrf, limit: '99' })).status, 403);
});

test('DNS page: check now stores the result for both roles; the lights show who answered', async () => {
  const a = await app();
  operatorDomain(a.dns, 'alpha.test', a.fake.state.dkim['alpha.test']!.active!);
  const anna = await a.signIn('anna@alpha.test');
  const empty = await (await anna.get('/admin/domains/alpha.test/dns')).text();
  assert.match(empty, /data-testid="dns-unchecked"/);
  const run = await anna.submit('/admin/domains/alpha.test/dns', '/admin/domains/alpha.test/dns/check', {});
  assert.equal(run.status, 303);
  const page = await (await anna.get('/admin/domains/alpha.test/dns')).text();
  for (const c of ['mx', 'spf', 'dkim', 'dmarc']) assert.match(page, new RegExp(`data-testid="level-${c}-green"`), c);
  assert.match(page, /198\.51\.100\.1/);
  const overview = await (await anna.get('/admin/domains')).text();
  assert.match(overview, /data-testid="dns-light-alpha\.test-green"/);
});

test('DKIM: a domain admin sees key and DNS result but no button', async () => {
  const a = await app();
  const anna = await a.signIn('anna@alpha.test');
  const page = await (await anna.get('/admin/domains/alpha.test/dkim')).text();
  const key = a.fake.state.dkim['alpha.test']!.active!;
  assert.match(page, /data-testid="dkim-active"/);
  assert.ok(page.includes(key.dnsName));
  assert.match(page, /data-testid="dkim-split"/);
  assert.match(page, /<div class="check-result" data-testid="dkim-check-active">/, 'spaced from the disclosure above by the stylesheet');
  assert.doesNotMatch(page, /<form[^>]*action="\/admin\/domains\/alpha\.test\/dkim/);
  const csrf = await anna.csrf('/admin');
  const before = a.fake.calls.length;
  for (const action of ['create', 'discard', 'switch']) {
    assert.equal((await anna.post(`/admin/domains/alpha.test/dkim/${action}`, { _csrf: csrf })).status, 403, action);
  }
  assert.equal(a.fake.calls.length, before);
});

test('DKIM switch: red → no worker call and the reason; green → one call, then the retired key and its removal date', async () => {
  const a = await app();
  const root = await a.signIn('root@ops.test');
  const created = await root.submit('/admin/domains/alpha.test/dkim', '/admin/domains/alpha.test/dkim/create', {});
  assert.equal(created.status, 303);
  const pending = a.fake.state.dkim['alpha.test']!.pending!;

  const red = await root.submit('/admin/domains/alpha.test/dkim', '/admin/domains/alpha.test/dkim/switch', {});
  const redPage = await red.text();
  assert.equal(red.status, 409);
  assert.match(redPage, /data-testid="switch-refused"/);
  assert.match(redPage, /data-testid="dkim-check-pending"/);
  assert.equal(a.fake.callsOf('dkim.activatePending').length, 0);

  a.dns.setTxt(pending.dnsName, splitTxt(pending.dnsValue));
  a.fake.failNext('dkim.activatePending', { code: 'COMMAND_FAILED', message: 'self-check failed', details: { rolledBack: true, applied: 'no' } });
  const back = await root.submit('/admin/domains/alpha.test/dkim', '/admin/domains/alpha.test/dkim/switch', {});
  const backPage = await back.text();
  assert.equal(back.status, 502);
  assert.match(backPage, /data-testid="switch-rolled-back"/);
  assert.equal(a.fake.state.dkim['alpha.test']!.active!.selector, 'mail');

  const ok = await root.submit('/admin/domains/alpha.test/dkim', '/admin/domains/alpha.test/dkim/switch', {});
  assert.equal(ok.status, 303);
  assert.equal(a.fake.callsOf('dkim.activatePending').length, 2);
  const after = await (await root.get('/admin/domains/alpha.test/dkim')).text();
  assert.match(after, /data-testid="flash-switched"/);
  assert.match(after, /data-testid="dkim-retired-mail"/);
  const retiredAt = new Date(a.fake.state.dkim['alpha.test']!.retired[0]!.retiredAt);
  const removable = new Date(retiredAt.getTime() + 7 * 86400_000);
  const shown = new Intl.DateTimeFormat('de-AT', { timeZone: 'Europe/Vienna', day: '2-digit', month: '2-digit', year: 'numeric' }).format(removable);
  assert.match(after, new RegExp(`data-testid="dkim-removable-mail"[^>]*>[^<]*${shown.replace(/\./g, '\\.')}`));
});
