/**
 * v0.3: what happens when the operator switches a way off on an instance
 * that has data. Profile v03; needs the 0.3.0 portal image.
 *
 * - ADMIN_MAILBOX_SIGNIN turned off with releases stored: the admins
 *   page lists them with the sentence mailbox-signin-off and offers only "take back"; taking
 *   back works with the switch off; a stored release still blocks the recovery address until
 *   it is taken back; the mailbox password opens nothing.
 * - ADMIN_SIGNIN turned from stack to off: a session begun through the sign-in service
 *   ends at its next request; one begun with the mailbox password goes on. (The other case,
 *   a changed OIDC_ISSUER, would need a second realm in the stand-in; left to the
 *   portal's tests, as is the sign-out to an end-session endpoint on another origin.)
 *
 * How: portal-both (stack, switch on) is started afresh (tmpfs: an empty database) and gets the
 * data; its database is copied out, portal-both is
 * stopped, and the same 0.3.0 image starts in its place with the one setting changed
 * (lib/in-place.ts). Afterwards that container is removed and portal-both starts afresh (tmpfs).
 *
 * The main portal has the switch off too, but a release row gets into its database only by
 * writing it there directly; the second test checks there what needs no row.
 *
 * Not here: the states stale and no_role. Under 0.3.0 a role given to or taken from a released
 * address deletes its release (packages/portal/src/flows/admins.ts, dropRelease), and the way
 * back deletes them all, so neither state can be reached through the portal's pages; the
 * portal's unit tests cover them.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../lib/env.js';
import { inspect, logs, remove, start, stop } from '../lib/docker.js';
import { copyDatabase, healthy, inPlaceOf } from '../lib/in-place.js';
import { freshLocal } from '../lib/fixtures.js';
import { callWorker, ok, serverAdmin } from '../lib/worker.js';
import { ensureAdmins, has, signInWhenReady } from '../lib/portal.js';
import { recordSecret } from '../lib/secrets.js';
import { newSession, type Session } from '../lib/signin.js';
import { PH, RELEASE_ROUTE, isAdmin, passwordSignIn, release, releaseStateOf, revoke, serviceSignIn } from '../lib/v03.js';

const BOTH = ENV.portalBothContainer;
const BASE = ENV.portalBothUrl;
/** portal-both's database with ADMIN_MAILBOX_SIGNIN=off, and with ADMIN_SIGNIN=off. */
const OFF = 'mailadmin-test-switch-off';
const SERVICE_OFF = 'mailadmin-test-service-off';
const RECOVERY = 'recovery5@portal.test';

/** The one-off containers gone, portal-both running again (afresh: tmpfs). */
async function backToBoth(): Promise<void> {
  for (const n of [OFF, SERVICE_OFF]) await remove(n).catch(() => undefined);
  const info = await inspect(BOTH);
  if (info && !info.State.Running) await start(BOTH);
  await healthy(BASE);
}

after(async () => {
  await backToBoth().catch(() => undefined);
});

const enc = encodeURIComponent;
const detail = (address: string) => `/admin/domains/${address.split('@')[1]}/mailboxes/${enc(address)}`;

/** A fresh mailbox on the mailserver (the worker, as a server admin), its password noted as a secret. */
async function freshMailbox(domain: string, prefix: string): Promise<{ address: string; password: string }> {
  const local = freshLocal(prefix);
  const address = `${local}@${domain}`;
  const password = `Dummy-${local}-0001`;
  recordSecret(password);
  ok(await callWorker('mailbox.create', serverAdmin, { address, password }));
  return { address, password };
}

/** POST /admin/login with the mailbox password; with the switch off the page may carry no form, so the token may come from /forgot. */
async function mailboxPasswordLogin(base: string, address: string, password: string): Promise<{ session: Session; status: number }> {
  const s = newSession(base);
  let token: string;
  try {
    token = await s.csrf('/admin/login');
  } catch {
    token = await s.csrf('/forgot');
  }
  const r = await s.client.postForm('/admin/login', { ...PH.loginFields(address, password), _csrf: token }, { follow: false });
  return { session: s, status: r.status };
}

test('the switch turned off with releases stored: the admins page lists them with mailbox-signin-off and only "take back"; taking back works; until then the recovery address stays blocked', async () => {
  const both = await inspect(BOTH);
  assert.ok(both, 'portal-both runs (profile v03)');
  const image = both.Config.Image as string;

  /* ---- 0. portal-both afresh: an empty database (tmpfs), so its only releases are the two below ---- */
  // (security/87 and 88 leave releases on portal-both; with the switch off every stored one is
  // listed, so the section would stay after these two are taken back. Run B, 2026-11-28.)
  await stop(BOTH);
  await start(BOTH);
  await healthy(BASE);

  /* ---- 1. switch on: two domain admins released ---- */
  const root = await serviceSignIn('root@ops.test', newSession(BASE));
  const first = await freshMailbox('gamma.test', 'off1');
  const second = await freshMailbox('gamma.test', 'off2');
  for (const m of [first, second]) {
    const r = await root.post('/admin/admins/domain', { email: m.address, domain: 'gamma.test' }, { csrfPage: '/admin/admins' });
    assert.ok(has(r.body, `domain-admin-row-gamma.test-${m.address}`), `making ${m.address} admin of gamma.test: ${r.status}`);
    // a release must be newer than every role of the address
    await new Promise((r) => setTimeout(r, 1100));
    const g = await release(root, m.address, 'keep');
    assert.ok(g.status < 400, `releasing ${m.address}: ${g.status}`);
  }
  const on = (await root.get('/admin/admins')).body;
  for (const m of [first, second]) assert.equal(releaseStateOf(on, m.address), 'released', `switch on: ${m.address}`);
  const db = await copyDatabase(BOTH);
  await stop(BOTH);

  /* ---- 2. the same image and database, the switch off ---- */
  await inPlaceOf(BOTH, OFF, image, db, { env: { ADMIN_MAILBOX_SIGNIN: 'off' } });
  await start(OFF);
  await healthy(BASE);
  const root2 = await signInWhenReady('root@ops.test', BASE);
  const off = (await root2.get('/admin/admins')).body;
  assert.ok(has(off, 'mailbox-signin'), 'switch off with releases stored: no release section');
  assert.ok(has(off, PH.releaseSwitchOff), 'switch off: the section does not say that the sign-in is off');
  for (const m of [first, second]) {
    assert.equal(releaseStateOf(off, m.address), 'released', `switch off: the state of ${m.address}`);
    assert.equal(has(off, PH.releaseOpen(m.address)), false, `switch off: ${m.address} is offered for releasing`);
    assert.ok(has(off, PH.releaseRemove(m.address)), `switch off: no "take back" for ${m.address}`);
  }
  const dialog = await root2.client.raw('GET', `${RELEASE_ROUTE}?email=${enc(first.address)}`);
  assert.equal(dialog.status, 404, `switch off: the release dialog answered ${dialog.status}`);
  // a stored release is no key with the switch off
  const login = await mailboxPasswordLogin(BASE, first.address, first.password);
  assert.equal(await isAdmin(login.session), false, `switch off: ${first.address}'s stored release opened an admin session (status ${login.status})`);
  // but it still blocks the recovery address
  const blocked = await root2.post(`${detail(first.address)}/recovery`, { address: RECOVERY }, { csrfPage: detail(first.address) });
  assert.equal(has(blocked.body, 'flash-recovery-set'), false, `switch off: a recovery address was set for ${first.address} while its release is stored`);

  /* ---- 3. take back with the switch off, one after the other ---- */
  const r1 = await revoke(root2, first.address);
  assert.ok(r1.status < 400, `taking back ${first.address} with the switch off: ${r1.status}`);
  const one = (await root2.get('/admin/admins')).body;
  assert.equal(releaseStateOf(one, first.address), undefined, `switch off: ${first.address} still listed after taking it back`);
  assert.equal(releaseStateOf(one, second.address), 'released', `switch off: ${second.address} gone with the other one`);
  const set = await root2.post(`${detail(first.address)}/recovery`, { address: RECOVERY }, { csrfPage: detail(first.address) });
  assert.ok(has(set.body, 'flash-recovery-set'), `after taking back: the recovery address of ${first.address} still blocked (status ${set.status})`);
  const r2 = await revoke(root2, second.address);
  assert.ok(r2.status < 400, `taking back ${second.address} with the switch off: ${r2.status}`);
  const none = (await root2.get('/admin/admins')).body;
  const left = [...none.matchAll(/data-testid="mailbox-signin-row-([^"]+)"/g)].map((x) => x[1]);
  assert.equal(has(none, 'mailbox-signin'), false, `switch off and no release left: the release section is still there (rows: ${left.join(', ') || 'none'})`);
  const again = await revoke(root2, second.address);
  assert.equal(again.status, 404, `taking back once more: ${again.status}`);
  assert.ok(has(again.body, 'admins-error-not_found'), 'taking back once more: not the "nothing to take back" error');
});

test('the main portal (switch off, no release stored): no release section; "take back" answers 404 with admins-error-not_found, so the route works with the switch off', async () => {
  const root = await ensureAdmins();
  const page = (await root.get('/admin/admins')).body;
  assert.ok(has(page, 'server-admins'), `/admin/admins on the main portal (root)`);
  assert.equal(has(page, 'mailbox-signin'), false, 'the main portal shows a release section without a stored release');
  const r = await revoke(root, 'anna@alpha.test');
  assert.equal(r.status, 404, `take back on the main portal: ${r.status}`);
  assert.ok(has(r.body, 'admins-error-not_found'), 'take back on the main portal: the route is not there (a bare 404) instead of "nothing to take back"');
});

test('ADMIN_SIGNIN switched from stack to off: a session begun through the sign-in service ends at its next request, with one info line; a session begun with the mailbox password goes on', async () => {
  await backToBoth();
  const both = await inspect(BOTH);
  assert.ok(both, 'portal-both runs (profile v03)');
  const image = both.Config.Image as string;
  // ben (not a bootstrap address, whose sessions a start in mode off may end for its own reasons) through the service
  const root = await serviceSignIn('root@ops.test', newSession(BASE));
  const r = await root.post('/admin/admins/domain', { email: 'ben@gamma.test', domain: 'gamma.test' }, { csrfPage: '/admin/admins' });
  assert.ok(has(r.body, 'domain-admin-row-gamma.test-ben@gamma.test'), `making ben admin of gamma.test: ${r.status}`);
  const ben = await serviceSignIn('ben@gamma.test', newSession(BASE));
  assert.ok(await isAdmin(ben), 'ben through the service');
  // the control: a released domain admin with the mailbox password
  const m = await freshMailbox('gamma.test', 'off3');
  const add = await root.post('/admin/admins/domain', { email: m.address, domain: 'gamma.test' }, { csrfPage: '/admin/admins' });
  assert.ok(has(add.body, `domain-admin-row-gamma.test-${m.address}`), `making ${m.address} admin of gamma.test: ${add.status}`);
  await new Promise((res) => setTimeout(res, 1100));
  assert.ok((await release(root, m.address, 'keep')).status < 400, `releasing ${m.address}`);
  const mbx = await passwordSignIn(BASE, m.address, m.password);
  const db = await copyDatabase(BOTH);
  await stop(BOTH);

  await inPlaceOf(BOTH, SERVICE_OFF, image, db, { env: { ADMIN_SIGNIN: 'off' } });
  await start(SERVICE_OFF);
  await healthy(BASE);
  assert.equal(await isAdmin(ben), false, "ADMIN_SIGNIN off: ben's session begun through the service went on");
  assert.ok(await isAdmin(mbx), `ADMIN_SIGNIN off: ${m.address}'s session begun with the mailbox password ended too`);
  const ended = (await logs(SERVICE_OFF)).split('\n').filter((l) => l.includes('admin session begun through the sign-in service ended'));
  assert.equal(ended.length, 1, `the info line on ending ben's session: ${ended.length} lines`);
});
