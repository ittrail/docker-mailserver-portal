/**
 * The portal's public pages with the sign-in stack down (mailbox owners have no account in
 * the stack): the
 * self-service keeps working in every failure mode, and the admin sign-in never leads anywhere
 * but to the stack's own sign-in page or to the portal's "unavailable" page.
 *
 * Two cases for the admin sign-in, because the portal knows the stack in two ways:
 * - started while the stack was up (registered, the OIDC discovery document cached for an hour
 *   by vendor/saas-stack-oidc): `/admin/login` still sends the browser to the stack's
 *   authorization endpoint; the stack's outage shows there. Allowed: that, or "unavailable".
 * - started while the stack is down (registration fails and retries after 5 s, 15 s, 30 s …):
 *   `/admin/login` answers 503 `signin-unavailable` at once, and admin sign-in works again
 *   without a restart once the stack is back.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { passwordOf } from '../lib/fixtures.js';
import { newSession, signinControl, signInAs, type SigninMode } from '../lib/signin.js';
import { has, mailboxSignIn, PORTAL_ALT_CONTAINER, PORTAL_ALT_URL, restartPortal, signInWhenReady } from '../lib/portal.js';
import { ENV } from '../lib/env.js';

after(async () => {
  await signinControl.mode('up');
});

/** `/admin/login`, one step only (following it would hang in mode "hang"): where it sends the browser. */
async function adminLoginStep(base: string): Promise<{ status: number; location: string; body: string; ms: number }> {
  const t0 = Date.now();
  const r = await newSession(base).client.raw('GET', '/admin/login');
  return { status: r.status, location: r.headers.get('location') ?? '', body: r.body, ms: Date.now() - t0 };
}

for (const mode of ['down', 'error', 'hang'] as SigninMode[]) {
  test(`sign-in stack "${mode}": start page, forgot and mailbox sign-in work; the admin sign-in goes only to the stack or to "unavailable"; afterwards it works again`, async () => {
    await signinControl.mode(mode);
    try {
      const s = newSession();
      for (const p of ['/', '/forgot', '/mailbox/login']) {
        const r = await s.get(p);
        assert.equal(r.status, 200, `${p} while the stack is ${mode}`);
      }
      assert.ok(has((await s.post('/forgot', { address: 'dana@alpha.test' })).body, 'forgot-sent'));
      await mailboxSignIn('dana@alpha.test', passwordOf('dana@alpha.test'));

      const login = await adminLoginStep(ENV.portalUrl);
      const redirect = login.status >= 300 && login.status < 400;
      if (redirect) {
        assert.ok(login.location.startsWith(`${ENV.signinPublicUrl}/`), `/admin/login sent the browser to ${login.location.split('?')[0]}, not to the stack`);
      } else {
        assert.equal(login.status, 503, `/admin/login while ${mode}`);
        assert.ok(has(login.body, 'signin-unavailable'), `/admin/login while ${mode}: 503 without signin-unavailable`);
      }
      assert.ok(login.ms < 20_000, `the answer took ${login.ms} ms`);
    } finally {
      await signinControl.mode('up');
    }
    await signInAs('root@ops.test');
  });
}

test('portal started while the sign-in stack is down: /admin/login says "unavailable" at once (503, no redirect); once the stack is back, admin sign-in works without a restart', async () => {
  await signinControl.mode('down');
  try {
    await restartPortal(PORTAL_ALT_CONTAINER, PORTAL_ALT_URL);
    const login = await adminLoginStep(PORTAL_ALT_URL);
    assert.equal(login.status, 503, `/admin/login on a portal that could not register: ${login.status} ${login.location.split('?')[0]}`);
    assert.ok(has(login.body, 'signin-unavailable'), 'the page says the admin sign-in is unavailable');
    assert.ok(login.ms < 20_000, `the answer took ${login.ms} ms`);
    const s = newSession(PORTAL_ALT_URL);
    assert.equal((await s.get('/forgot')).status, 200, 'the public pages work meanwhile');
  } finally {
    await signinControl.mode('up');
  }
  // the registration retries (5 s, 15 s, 30 s after the start); signInWhenReady waits up to 60 s
  await signInWhenReady('root@ops.test', PORTAL_ALT_URL);
});
