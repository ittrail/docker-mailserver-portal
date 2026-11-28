/**
 * The same answer and the same time for every failure, shared counters, CSRF:
 * POST /admin/login with the mailbox password.
 * Profile v03; needs the 0.3.0 portal image.
 *
 * - Uniform answers on portal-both (raised limits, so only the answer is measured): a wrong
 *   password, an unknown address, a deactivated mailbox with its right password and not an
 *   address answer alike in status, body and time (30 each, interleaved; medians within 100 ms,
 *   none below the 500 ms floor), as security/10-uniform for /mailbox/login.
 * - A closed limit answers like a wrong password, and the counters are those of /mailbox/login,
 *   on portal-pw (default limits: 5 per address, 20 per IP in 15 minutes; restarted first, its
 *   data and counters live in memory).
 * - CSRF on the new POSTs, the headers on the new pages, and no new session cookie on a failed
 *   sign-in.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../lib/env.js';
import { freshLocal, passwordOf } from '../lib/fixtures.js';
import { callWorker, ok, serverAdmin } from '../lib/worker.js';
import { has, restartPortal } from '../lib/portal.js';
import { recordSecret } from '../lib/secrets.js';
import { newSession, type Session } from '../lib/signin.js';
import { PH, headerProblems, isAdmin, median, passwordLogin, passwordSignIn, release, serviceSignIn, sessionCookie, timedPost, type Sample } from '../lib/v03.js';

const N = 30;
const FLOOR_MS = 500;
const WRONG = 'Wrong-admin-login-0001';
let deactivated = { address: '', password: '' };
let releasedAdmin = { address: '', password: '' };
let root: Session;

before(async () => {
  const local = freshLocal('alu');
  deactivated = { address: `${local}@gamma.test`, password: `Dummy-${local}-0001` };
  recordSecret(deactivated.password);
  ok(await callWorker('mailbox.create', serverAdmin, deactivated));
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: deactivated.address }));
  // a released domain admin on portal-both, for the CSRF cases with a right password
  const l2 = freshLocal('alr');
  releasedAdmin = { address: `${l2}@gamma.test`, password: `Dummy-${l2}-0001` };
  recordSecret(releasedAdmin.password);
  ok(await callWorker('mailbox.create', serverAdmin, releasedAdmin));
  root = await serviceSignIn('root@ops.test', newSession(ENV.portalBothUrl));
  const r = await root.post('/admin/admins/domain', { email: releasedAdmin.address, domain: 'gamma.test' }, { csrfPage: '/admin/admins' });
  assert.ok(has(r.body, `domain-admin-row-gamma.test-${releasedAdmin.address}`));
  await new Promise((r2) => setTimeout(r2, 1100));
  assert.ok((await release(root, releasedAdmin.address, 'keep')).status < 400);
});

function judge(t: { diagnostic(m: string): void }, label: string, samples: Map<string, Sample[]>): void {
  const statuses = new Set<number>();
  const hashes = new Set<string>();
  const medians: number[] = [];
  const rows: string[] = [];
  for (const [name, list] of samples) {
    for (const x of list) {
      statuses.add(x.status);
      hashes.add(x.hash);
    }
    const ms = list.map((x) => x.ms);
    medians.push(median(ms));
    rows.push(`${name}: median ${median(ms).toFixed(0)} ms, min ${Math.min(...ms).toFixed(0)}, max ${Math.max(...ms).toFixed(0)} (${list.length})`);
    assert.ok(Math.min(...ms) >= FLOOR_MS - 5, `${label} ${name}: an answer after ${Math.min(...ms).toFixed(0)} ms, below the ${FLOOR_MS} ms floor`);
  }
  t.diagnostic(`${label}: ${rows.join(' · ')}`);
  assert.equal(statuses.size, 1, `${label}: different status codes ${[...statuses].join(', ')}`);
  assert.equal(hashes.size, 1, `${label}: ${hashes.size} different bodies`);
  const spread = Math.max(...medians) - Math.min(...medians);
  assert.ok(spread < 100, `${label}: the medians differ by ${spread.toFixed(0)} ms (limit 100)`);
}

test('portal-both, /admin/login: one answer in status, body and time — wrong password, unknown address, deactivated mailbox with its right password, not an address; no session cookie changes', async (t) => {
  const s = newSession(ENV.portalBothUrl);
  const token = await s.csrf('/admin/login');
  const cookieBefore = sessionCookie(s);
  const cases: Record<string, Record<string, string>> = {
    'wrong password': PH.loginFields(releasedAdmin.address, WRONG),
    unknown: PH.loginFields(`nobody-${freshLocal()}@gamma.test`, WRONG),
    deactivated: PH.loginFields(deactivated.address, deactivated.password),
    'not an address': PH.loginFields('not an address', WRONG),
  };
  const samples = new Map<string, Sample[]>(Object.keys(cases).map((k) => [k, []]));
  for (let i = 0; i < N; i++) for (const [name, form] of Object.entries(cases)) samples.get(name)!.push(await timedPost(s, '/admin/login', form, token));
  judge(t, 'portal-both /admin/login', samples);
  const cookies = new Set([...samples.values()].flat().map((x) => x.cookie));
  assert.deepEqual([...cookies], [cookieBefore], 'a failed sign-in changed the session cookie');
  assert.equal(await isAdmin(s), false);
  // the right password of the released admin still works on this instance (no lock-out)
  assert.ok(await isAdmin(await passwordSignIn(ENV.portalBothUrl, releasedAdmin.address, releasedAdmin.password)));
});

test('portal-pw: after 5 wrong passwords for an address, the right one gets the same answer in the same time (a closed limit is not told apart)', async (t) => {
  await restartPortal(ENV.portalPwContainer, ENV.portalPwUrl);
  const s = newSession(ENV.portalPwUrl);
  const token = await s.csrf('/admin/login');
  const a = 'root@ops.test';
  const wrong: Sample[] = [];
  const closed: Sample[] = [];
  for (let i = 0; i < 5; i++) wrong.push(await timedPost(s, '/admin/login', PH.loginFields(a, WRONG), token));
  for (let i = 0; i < 10; i++) closed.push(await timedPost(s, '/admin/login', PH.loginFields(a, passwordOf(a)), token));
  judge(t, 'portal-pw closed limit', new Map([['wrong', wrong], ['closed, right password', closed]]));
  assert.equal(await isAdmin(s), false, 'the right password got through a closed limit');
});

test('portal-pw: 5 wrong passwords at /mailbox/login close /admin/login for the address, and the other way round (one counter per address)', async () => {
  await restartPortal(ENV.portalPwContainer, ENV.portalPwUrl);
  const a = 'root@ops.test';
  for (let i = 0; i < 5; i++) await newSession(ENV.portalPwUrl).post('/mailbox/login', { address: a, password: WRONG });
  const viaAdmin = await passwordLogin(ENV.portalPwUrl, a, passwordOf(a));
  assert.equal(await isAdmin(viaAdmin.session), false, '/admin/login was still open after 5 wrong at /mailbox/login');

  await restartPortal(ENV.portalPwContainer, ENV.portalPwUrl);
  const b = 'dana@alpha.test';
  for (let i = 0; i < 5; i++) await passwordLogin(ENV.portalPwUrl, b, WRONG);
  const box = newSession(ENV.portalPwUrl);
  const r = await box.post('/mailbox/login', { address: b, password: passwordOf(b) });
  assert.equal(has(r.body, 'mailbox-signed-in'), false, '/mailbox/login was still open after 5 wrong at /admin/login');
  // and the bootstrap admin was not touched by dana's count
  assert.ok(await isAdmin(await passwordSignIn(ENV.portalPwUrl, a, passwordOf(a))));
});

test('portal-pw: wrong passwords at both forms count toward the one limit per IP (20)', async () => {
  await restartPortal(ENV.portalPwContainer, ENV.portalPwUrl);
  const spread: Array<[string, '/mailbox/login' | '/admin/login', number]> = [
    ['dana@alpha.test', '/mailbox/login', 4],
    ['gina@gamma.test', '/mailbox/login', 3],
    ['jan@beta.test', '/mailbox/login', 3],
    ['lea@beta.test', '/admin/login', 4],
    ['max@mu.test', '/admin/login', 3],
    ['mia@mu.test', '/admin/login', 3],
  ];
  for (const [address, path, n] of spread) {
    for (let i = 0; i < n; i++) {
      if (path === '/admin/login') await passwordLogin(ENV.portalPwUrl, address, WRONG);
      else await newSession(ENV.portalPwUrl).post(path, { address, password: WRONG });
    }
  }
  const r = await passwordLogin(ENV.portalPwUrl, 'root@ops.test', passwordOf('root@ops.test'));
  assert.equal(await isAdmin(r.session), false, 'the 21st attempt from this IP got in: the two forms count apart');
  await restartPortal(ENV.portalPwContainer, ENV.portalPwUrl);
});

test('CSRF: POST /admin/login with the right password but no token, a wrong token, another session\'s token or a foreign Origin → 403, no session (portal-both and portal-pw)', async () => {
  const cases: Array<[string, string, string]> = [
    [ENV.portalBothUrl, releasedAdmin.address, releasedAdmin.password],
    [ENV.portalPwUrl, 'root@ops.test', passwordOf('root@ops.test')],
  ];
  for (const [base, address, password] of cases) {
    const other = newSession(base);
    const foreignToken = await other.csrf('/admin/login');
    const variants: Array<[string, Record<string, string>, Record<string, string>]> = [
      ['no token', {}, {}],
      ['wrong token', { _csrf: 'A'.repeat(43) }, {}],
      ["another session's token", { _csrf: foreignToken }, {}],
    ];
    for (const [name, extra, headers] of variants) {
      const s = newSession(base);
      await s.get('/admin/login');
      const r = await s.client.postForm('/admin/login', { ...PH.loginFields(address, password), ...extra }, { follow: false, headers });
      assert.equal(r.status, 403, `${base} ${name}: ${r.status}`);
      assert.ok(has(r.body, 'error-csrf'), `${base} ${name}: not the CSRF page`);
      assert.equal(await isAdmin(s), false, `${base} ${name}: a session`);
    }
    const s = newSession(base);
    const token = await s.csrf('/admin/login');
    const r = await s.client.postForm('/admin/login', { ...PH.loginFields(address, password), _csrf: token }, { follow: false, headers: { origin: 'https://evil.test' } });
    assert.equal(r.status, 403, `${base} foreign Origin: ${r.status}`);
    assert.equal(await isAdmin(s), false);
  }
});

test('CSRF: releasing and revoking on portal-both without a token → 403; the release state does not change', async () => {
  const local = freshLocal('alc');
  const x = { address: `${local}@gamma.test`, password: `Dummy-${local}-0001` };
  recordSecret(x.password);
  ok(await callWorker('mailbox.create', serverAdmin, x));
  const add = await root.post('/admin/admins/domain', { email: x.address, domain: 'gamma.test' }, { csrfPage: '/admin/admins' });
  assert.ok(has(add.body, `domain-admin-row-gamma.test-${x.address}`));
  const noToken = await root.client.postForm('/admin/admins/mailbox-signin', PH.releaseFields(x.address, 'keep'), { follow: false });
  assert.equal(noToken.status, 403);
  assert.ok(has(noToken.body, 'error-csrf'));
  assert.equal(await isAdmin((await passwordLogin(ENV.portalBothUrl, x.address, x.password)).session), false, 'released without a token');
  const noToken2 = await root.client.postForm('/admin/admins/mailbox-signin/remove', PH.revokeFields(releasedAdmin.address), { follow: false });
  assert.equal(noToken2.status, 403);
  assert.ok(await isAdmin(await passwordSignIn(ENV.portalBothUrl, releasedAdmin.address, releasedAdmin.password)), 'revoked without a token');
});

test('a successful password sign-in gets a new session id; the headers of the new pages are those of every page', async () => {
  const s = newSession(ENV.portalPwUrl);
  await s.get('/admin/login');
  const before = sessionCookie(s);
  await passwordLogin(ENV.portalPwUrl, 'root@ops.test', passwordOf('root@ops.test'), s);
  assert.ok(await isAdmin(s));
  assert.notEqual(sessionCookie(s), before, 'the session id did not change at sign-in');

  const wrong: string[] = [];
  wrong.push(...headerProblems('portal-both /admin/login', await newSession(ENV.portalBothUrl).client.raw('GET', '/admin/login')));
  wrong.push(...headerProblems('portal-pw /admin/login', await newSession(ENV.portalPwUrl).client.raw('GET', '/admin/login')));
  wrong.push(...headerProblems('portal-both release dialog', await root.client.raw('GET', `/admin/admins/mailbox-signin?email=${encodeURIComponent(releasedAdmin.address)}`)));
  wrong.push(...headerProblems('portal-both /admin/admins', await root.client.raw('GET', '/admin/admins')));
  wrong.push(...headerProblems('portal-oidc /', await newSession(ENV.portalOidcUrl).client.raw('GET', '/')));
  assert.deepEqual(wrong, []);
  const page = (await newSession(ENV.portalBothUrl).get('/admin/login')).body;
  for (const id of [PH.loginService, PH.loginOr, PH.loginForm]) assert.ok(has(page, id), `the page with both ways lacks ${id}`);
});
