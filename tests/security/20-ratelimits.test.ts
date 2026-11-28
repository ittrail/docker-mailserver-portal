/**
 * Rate limits at their exact numbers, on
 * portal-alt, which runs with the defaults: at most 5 wrong passwords per address and 20 per
 * IP in 15 minutes; at most 3 link requests per address and 10 per IP per hour. Over the
 * limit the same neutral answer comes. portal-alt keeps its database on a tmpfs, so a
 * restart before each case starts the counters at zero (the runner is one client address).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { passwordOf } from '../lib/fixtures.js';
import { newSession } from '../lib/signin.js';
import { has, mailKeys, newMails, PORTAL_ALT_CONTAINER, PORTAL_ALT_URL, restartPortal, signInWhenReady } from '../lib/portal.js';

const ALT = PORTAL_ALT_URL;
const WRONG = 'Wrong-ratelimit-pass-01';

function neutral(body: string): string {
  return body.replace(/(name="_csrf"\s+value=")[^"]*"/g, '$1"').replace(/nonce="[^"]*"/g, '');
}

async function login(address: string, password: string): Promise<{ ok: boolean; status: number; body: string }> {
  const s = newSession(ALT);
  const r = await s.post('/mailbox/login', { address, password });
  return { ok: has(r.body, 'mailbox-signed-in'), status: r.status, body: neutral(r.body) };
}

test('wrong passwords per address: 5 are answered, then even the right password gets the same neutral refusal; another address still signs in', async () => {
  await restartPortal(PORTAL_ALT_CONTAINER, ALT);
  const a = 'dana@alpha.test';
  const first = await login(a, WRONG);
  assert.equal(first.ok, false);
  assert.equal(first.status, 401);
  for (let i = 2; i <= 5; i++) assert.equal((await login(a, WRONG)).ok, false, `wrong #${i}`);
  const sixth = await login(a, passwordOf(a));
  assert.equal(sixth.ok, false, 'the 6th attempt within 15 minutes is refused even with the right password');
  assert.equal(sixth.status, first.status, 'same status as a wrong password');
  assert.equal(sixth.body, first.body, 'same body as a wrong password');
  assert.equal((await login('carl@alpha.test', passwordOf('carl@alpha.test'))).ok, true, 'the limit is per address (6 of 20 per IP used)');
});

test('wrong passwords per IP: after 20 within 15 minutes, a right password for a fresh address is refused; at 19 it still works', async () => {
  await restartPortal(PORTAL_ALT_CONTAINER, ALT);
  const spread: Array<[string, number]> = [
    ['dana@alpha.test', 4],
    ['gina@gamma.test', 4],
    ['jan@beta.test', 4],
    ['lea@beta.test', 4],
    ['max@mu.test', 3],
  ];
  for (const [address, n] of spread) for (let i = 0; i < n; i++) assert.equal((await login(address, WRONG)).ok, false);
  assert.equal((await login('carl@alpha.test', passwordOf('carl@alpha.test'))).ok, true, '19 wrong from this IP: still allowed');
  assert.equal((await login('max@mu.test', WRONG)).ok, false, 'wrong #20');
  const refused = await login('mia@mu.test', passwordOf('mia@mu.test'));
  assert.equal(refused.ok, false, 'the 21st attempt from this IP is refused, although mia has no wrong attempt and the password is right');
  assert.equal(refused.status, 401);
});

/** portal-alt starts with an empty database: root gives the mailboxes their recovery addresses again. */
async function withRecovery(pairs: Array<[string, string]>): Promise<void> {
  const root = await signInWhenReady('root@ops.test', ALT);
  for (const [mailbox, recovery] of pairs) {
    const domain = mailbox.split('@')[1]!;
    const page = `/admin/domains/${domain}/mailboxes/${encodeURIComponent(mailbox)}`;
    const r = await root.post(`${page}/recovery`, { address: recovery }, { csrfPage: page });
    assert.ok(has(r.body, 'flash-recovery-set'), `recovery for ${mailbox}: status ${r.status}`);
  }
}

const isAltReset = (m: { body: string }) => m.body.includes(`${ALT}/reset/`);

test('link requests per address: 3 per hour send a mail, the 4th answers the same and sends none', async () => {
  await restartPortal(PORTAL_ALT_CONTAINER, ALT);
  await withRecovery([['gina@gamma.test', 'recovery2@portal.test']]);
  const known = await mailKeys('recovery2@portal.test');
  const s = newSession(ALT);
  const answers: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const r = await s.post('/forgot', { address: 'gina@gamma.test' });
    assert.equal(r.status, 200);
    assert.ok(has(r.body, 'forgot-sent'));
    answers.push(neutral(r.body));
  }
  assert.equal(new Set(answers).size, 1, 'the 4th request gets the same answer');
  const three = await newMails('recovery2@portal.test', known, isAltReset, { count: 3, timeoutMs: 60_000 });
  assert.equal(three.length, 3, 'three reset mails');
  await new Promise((r) => setTimeout(r, 12_000));
  assert.equal((await newMails('recovery2@portal.test', known, isAltReset, { count: 99, timeoutMs: 0 })).length, 3, 'no 4th mail');
});

test('link requests per IP: 10 per hour send mail, the 11th (a fresh address) sends none', async () => {
  await restartPortal(PORTAL_ALT_CONTAINER, ALT);
  const pairs: Array<[string, string]> = [
    ['dana@alpha.test', 'recovery1@portal.test'],
    ['gina@gamma.test', 'recovery2@portal.test'],
    ['jan@beta.test', 'recovery3@portal.test'],
    ['lea@beta.test', 'recovery4@portal.test'],
    ['max@mu.test', 'recovery5@portal.test'],
  ];
  await withRecovery(pairs);
  const known = new Map<string, Set<string>>();
  for (const [, r] of pairs) known.set(r, await mailKeys(r));
  const s = newSession(ALT);
  const plan: Array<[string, number]> = [
    ['dana@alpha.test', 3],
    ['gina@gamma.test', 3],
    ['jan@beta.test', 3],
    ['lea@beta.test', 1],
    ['max@mu.test', 1], // the 11th
  ];
  for (const [address, n] of plan) for (let i = 0; i < n; i++) assert.ok(has((await s.post('/forgot', { address })).body, 'forgot-sent'));
  const expectCount: Record<string, number> = { 'recovery1@portal.test': 3, 'recovery2@portal.test': 3, 'recovery3@portal.test': 3, 'recovery4@portal.test': 1, 'recovery5@portal.test': 0 };
  for (const [recovery, n] of Object.entries(expectCount)) {
    if (n > 0) await newMails(recovery, known.get(recovery)!, isAltReset, { count: n, timeoutMs: 60_000 });
  }
  await new Promise((r) => setTimeout(r, 12_000));
  for (const [recovery, n] of Object.entries(expectCount)) {
    const got = await newMails(recovery, known.get(recovery)!, isAltReset, { count: 99, timeoutMs: 0 });
    assert.equal(got.length, n, `${recovery}: ${got.length} reset mails, expected ${n}`);
  }
});
