/**
 * Walk the whole route manifest and, for each route and each role
 * below the route's minimum, assert that the route's content is not served and that
 * nothing reaches the worker. POSTs carry a valid CSRF token of the caller's own session,
 * so the role check is what refuses them, not the CSRF check.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, samplePath, manifest, type Client, type TestApp } from '../helpers.js';
import { seedPassword } from '../fake-worker.js';
import * as admins from '../../src/db/admins.js';
import type { ManifestEntry } from '../../src/http/routes.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

type Caller = { name: string; client: Client; csrf: string | null; rank: number };

const RANK: Record<ManifestEntry['role'], number> = { public: 0, mailbox: 1, domain_admin: 2, server_admin: 3 };

/** What a refused caller may see: a sign-in redirect, or a 401/403/404 page. */
function refused(res: Response, body: string, entry: ManifestEntry): string | null {
  if (res.status === 303) {
    const to = (res.headers.get('location') ?? '').split('?')[0];
    return to === '/mailbox/login' || to === '/admin/login' ? null : `redirect to ${to}`;
  }
  if (![401, 403, 404].includes(res.status)) return `status ${res.status}`;
  if (!/data-testid="(error-40[134]|no-access)"/.test(body)) return 'no refusal page';
  if (entry.role === 'server_admin' && /data-testid="(server-admins|audit-list|ban-filter-form|domain-admin-add-form)"/.test(body)) return 'content shown';
  return null;
}

test('every route refuses every lower role, and no refused request reaches the worker', async () => {
  const a = await startApp();
  apps.push(a);
  const now = a.clock.now();
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', now);
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', now);

  const anon = a.client();
  const mailbox = a.client();
  const login = await mailbox.submit('/mailbox/login', '/mailbox/login', { address: 'carl@alpha.test', password: seedPassword('carl@alpha.test') });
  assert.equal(login.status, 303, 'mailbox signed in');
  const nobody = await a.signIn('nobody@example.test');
  const anna = await a.signIn('anna@alpha.test');

  const callers: Caller[] = [
    { name: 'no session', client: a.client(), csrf: null, rank: 0 },
    { name: 'anonymous with session', client: anon, csrf: await anon.csrf('/forgot'), rank: 0 },
    { name: 'mailbox', client: mailbox, csrf: await mailbox.csrf('/mailbox'), rank: 1 },
    { name: 'signed in without a role', client: nobody, csrf: await nobody.csrf('/admin'), rank: 1 },
    { name: 'domain admin', client: anna, csrf: await anna.csrf('/admin'), rank: 2 },
  ];

  const entries = manifest().filter((e) => e.role !== 'public');
  assert.ok(entries.length > 40, `${entries.length} protected routes`);
  const before = a.fake.calls.length;
  let checked = 0;
  const problems: string[] = [];
  for (const entry of entries) {
    for (const c of callers) {
      if (c.rank >= RANK[entry.role]) continue;
      // a signed-in person without a role is below every admin route but not a mailbox
      if (c.name === 'signed in without a role' && entry.role === 'mailbox') continue;
      const path = samplePath(entry);
      const res =
        entry.method === 'GET'
          ? await c.client.get(path)
          : await c.client.post(path, { ...(c.csrf ? { _csrf: c.csrf } : {}), address: 'carl@alpha.test', email: 'x@example.test', domain: 'alpha.test', password: 'whatever long enough 2026' });
      const body = await res.text();
      // without any session a POST is refused by the CSRF check first, which also serves nothing
      const csrfFirst = c.csrf === null && entry.method === 'POST' && res.status === 403 && /data-testid="error-csrf"/.test(body);
      const why = csrfFirst ? null : refused(res, body, entry);
      if (why) problems.push(`${entry.method} ${entry.path} as ${c.name}: ${why}`);
      checked += 1;
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(checked > 100, `${checked} checks`);
  assert.equal(a.fake.calls.length, before, 'no refused request reached the worker');
});

test('a domain admin is refused on another domain\'s routes, with no worker call', async () => {
  const a = await startApp();
  apps.push(a);
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', a.clock.now());
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', a.clock.now());
  const anna = await a.signIn('anna@alpha.test');
  const csrf = await anna.csrf('/admin');
  const scoped = manifest().filter((e) => e.role === 'domain_admin' && e.params.includes('domain'));
  assert.ok(scoped.length > 10, `${scoped.length} domain routes`);
  const before = a.fake.calls.length;
  const problems: string[] = [];
  for (const entry of scoped) {
    const path = samplePath(entry, { domain: 'beta.test', address: 'bert@beta.test', alias: 'info@beta.test' });
    const res = entry.method === 'GET' ? await anna.get(path) : await anna.post(path, { _csrf: csrf, target: 'x@example.test', local: 'neu' });
    const body = await res.text();
    if (res.status !== 403 || !/data-testid="error-403"/.test(body)) problems.push(`${entry.method} ${entry.path}: ${res.status}`);
  }
  assert.deepEqual(problems, []);
  assert.equal(a.fake.calls.length, before);
});
