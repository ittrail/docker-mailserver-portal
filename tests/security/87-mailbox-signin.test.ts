/**
 * The mailbox password, every protection rule as an attack:
 * the admin sign-in with the mailbox password, end to end, on portal-both (ADMIN_SIGNIN=stack,
 * ADMIN_MAILBOX_SIGNIN=on, raised limits) and portal-pw (ADMIN_SIGNIN=off, the mailbox password
 * only, root@ops.test the bootstrap server admin). Profile v03; needs the 0.3.0 portal image.
 *
 * Every test is an attack and names the rule it pins ("Pins:"): without that rule the attack
 * gets through and the test fails. The way back to 0.2.0 and forward again is
 * security/84-db-way-back; releases stored while the switch is off are security/89-switch-off;
 * uniform answers, timing, shared counters and CSRF are security/88-admin-login.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../lib/env.js';
import { freshLocal, passwordOf } from '../lib/fixtures.js';
import { callWorker, ok, serverAdmin } from '../lib/worker.js';
import { imapLogin } from '../lib/probes.js';
import { has, mailboxSignIn, mailKeys, newMails, portalLinks, section, text } from '../lib/portal.js';
import { mailserverState } from '../lib/routes.js';
import { recordSecret, tokenOf } from '../lib/secrets.js';
import { newSession, signinControl, type Session } from '../lib/signin.js';
import { PH, isAdmin, passwordLogin, passwordSignIn, release, releaseStateOf, revoke, serviceSignIn } from '../lib/v03.js';

const BOTH = ENV.portalBothUrl;
let root: Session;

/** A fresh mailbox on the mailserver (the worker, as a server admin), its password noted as a secret. */
async function freshMailbox(domain: string, prefix: string): Promise<{ address: string; password: string }> {
  const local = freshLocal(prefix);
  const address = `${local}@${domain}`;
  const password = `Dummy-${local}-0001`;
  recordSecret(password);
  ok(await callWorker('mailbox.create', serverAdmin, { address, password }));
  return { address, password };
}

const enc = encodeURIComponent;
const detail = (address: string) => `/admin/domains/${address.split('@')[1]}/mailboxes/${enc(address)}`;

async function makeServerAdmin(s: Session, email: string): Promise<void> {
  const r = await s.post('/admin/admins/server', { email }, { csrfPage: '/admin/admins' });
  assert.ok(has(r.body, `server-admin-row-${email}`), `making ${email} a server admin: ${r.status}`);
}

async function makeDomainAdmin(s: Session, email: string, domain: string): Promise<void> {
  const r = await s.post('/admin/admins/domain', { email, domain }, { csrfPage: '/admin/admins' });
  assert.ok(has(r.body, `domain-admin-row-${domain}-${email}`), `making ${email} admin of ${domain}: ${r.status}`);
}

/** Released and signed in with the mailbox password must work; a release must be newer than the role. */
async function released(email: string, mode: 'new' | 'keep', password = ''): Promise<void> {
  await new Promise((r) => setTimeout(r, 1100));
  const g = await release(root, email, mode, password);
  assert.ok(g.status < 400, `releasing ${email}: ${g.status}`);
}

/** The answer to a right password without a valid release: the no-access page that says why, no session. */
async function refusedForRelease(base: string, address: string, password: string): Promise<void> {
  const { session, res } = await passwordLogin(base, address, password);
  const page = res.status >= 300 && res.status < 400 ? await session.get(res.headers.get('location') ?? '/admin') : res;
  assert.equal(await isAdmin(session), false, `${address} got an admin session`);
  assert.ok(has(page.body, PH.noAccess), `${address}: the no-access page expected (status ${page.status})`);
  assert.ok(has(page.body, PH.noAccessRelease), `${address}: the page does not say that a server admin has to release this way`);
}

before(async () => {
  root = await serviceSignIn('root@ops.test', newSession(BOTH));
  await makeDomainAdmin(root, 'ben@gamma.test', 'gamma.test');
  await makeDomainAdmin(root, 'anna@alpha.test', 'alpha.test');
});

test('a domain admin sets a password, the address becomes server admin → without a release, no rights. Pins: a release per address; the switch alone gives nothing', async () => {
  const x = await freshMailbox('gamma.test', 'pw1');
  const ben = await serviceSignIn('ben@gamma.test', newSession(BOTH));
  const known = 'Ben-Chose-This-0001';
  recordSecret(known);
  const r = await ben.post(`${detail(x.address)}/password`, { password: known, password2: known }, { csrfPage: detail(x.address) });
  assert.ok(r.status < 400, `ben setting the password: ${r.status}`);
  assert.equal(await imapLogin(x.address, known), true, "ben's password is in force");
  await makeServerAdmin(root, x.address);
  await refusedForRelease(BOTH, x.address, known);
});

test('the recovery address of a released server admin lies in a domain admin\'s domain, who sets its password → "forgot" sends nothing; the recovery address is gone since the release. Pins: no reset link while released (recoveryBlocked); the release removes the recovery address', async () => {
  const s = await freshMailbox('alpha.test', 'pw2');
  const r = await freshMailbox('gamma.test', 'rec');
  const control = await freshMailbox('gamma.test', 'ctl');
  for (const [box, rec] of [[s.address, r.address], [control.address, r.address]] as const) {
    const set = await root.post(`${detail(box)}/recovery`, { address: rec }, { csrfPage: detail(box) });
    assert.ok(has(set.body, 'flash-recovery-set'), `recovery of ${box}: ${set.status}`);
  }
  await makeServerAdmin(root, s.address);
  await released(s.address, 'keep');
  // while released: nobody may set a recovery address for it, root included
  const again = await root.post(`${detail(s.address)}/recovery`, { address: r.address }, { csrfPage: detail(s.address) });
  assert.equal(has(again.body, 'flash-recovery-set'), false, 'a recovery address was set for a released admin');
  // ben owns the recovery mailbox's domain and sets its password: he can read what arrives there
  const ben = await serviceSignIn('ben@gamma.test', newSession(BOTH));
  const benPw = 'Ben-Reads-Recovery-01';
  recordSecret(benPw);
  assert.ok((await ben.post(`${detail(r.address)}/password`, { password: benPw, password2: benPw }, { csrfPage: detail(r.address) })).status < 400);

  const known = await mailKeys(r.address);
  const anon = newSession(BOTH);
  await anon.post('/forgot', { address: s.address });
  await anon.post('/forgot', { address: control.address }); // the positive control: this one is sent
  const got = await newMails(r.address, known, (m) => m.body.includes(`${BOTH}/reset/`), { count: 2, timeoutMs: 30_000 });
  assert.equal(got.length, 1, `reset mails at the recovery mailbox: ${got.length} (1 expected: the control's)`);
  assert.equal(got.some((m) => m.body.includes(s.address)), false, "a reset mail for the released admin's address");

  // the release taken back: still nothing, because the release removed the recovery address
  assert.ok((await revoke(root, s.address)).status < 400);
  const known2 = await mailKeys(r.address);
  await anon.post('/forgot', { address: s.address });
  await anon.post('/forgot', { address: control.address });
  const got2 = await newMails(r.address, known2, (m) => m.body.includes(`${BOTH}/reset/`), { count: 2, timeoutMs: 30_000 });
  assert.equal(got2.length, 1, `after the revocation: ${got2.length} reset mails (only the control's expected)`);
});

test('a reset link and an admin link, both made before the release, set no password after it and stay used up once it is taken back; while released no admin link is made (409). Pins: no link sets the password of a released mailbox', async () => {
  // the attack: whoever holds a link from before (the recovery mailbox's reader, or an admin
  // who made one) waits for the release and then sets the password the admin sign-in takes.
  // Two rules stop it: the release lets the open links lapse, and a
  // link is refused while the mailbox is released (resetWithLink). End to end the second one
  // cannot be reached on its own, since no link can be made while released; the portal's own
  // tests isolate it. This pins the result: no link from before sets the password.
  const m = await freshMailbox('gamma.test', 'pw8');
  const rec = await freshMailbox('gamma.test', 'rc8');
  const set = await root.post(`${detail(m.address)}/recovery`, { address: rec.address }, { csrfPage: detail(m.address) });
  assert.ok(has(set.body, 'flash-recovery-set'), `recovery of ${m.address}: ${set.status}`);
  await makeDomainAdmin(root, m.address, 'gamma.test');

  // before the release: an admin's set-password link (shown once) and a reset link (mailed to the recovery address)
  const made = await root.post(`${detail(m.address)}/link`, {}, { csrfPage: detail(m.address) });
  const panel = section(made.body, 'admin-link') ?? '';
  const adminLink = portalLinks(panel, BOTH)[0] ?? portalLinks(text(panel), BOTH)[0];
  assert.ok(adminLink, `no admin link before the release (status ${made.status})`);
  recordSecret(tokenOf(adminLink));
  const known = await mailKeys(rec.address);
  assert.ok(has((await newSession(BOTH).post('/forgot', { address: m.address })).body, 'forgot-sent'), '/forgot before the release');
  const [mail] = await newMails(rec.address, known, (x) => x.body.includes(`${BOTH}/reset/`), { timeoutMs: 30_000 });
  assert.ok(mail, `no reset mail for ${m.address} before the release`);
  const resetLink = portalLinks(mail.body, BOTH).find((l) => l.includes('/reset/'))!;
  recordSecret(tokenOf(resetLink));
  const links = [['reset link', resetLink], ['admin link', adminLink]] as const;

  await released(m.address, 'keep');
  for (const [kind, link] of links) {
    const path = new URL(link).pathname;
    const pw = `After-Release-${freshLocal()}-01`;
    recordSecret(pw);
    const s = newSession(BOTH);
    // the page of a link that is no longer valid, on GET and on POST
    const page = await s.get(path);
    assert.equal(page.status, 410, `${kind}, GET while released`);
    assert.ok(has(page.body, 'link-invalid') && !has(page.body, 'reset-form'), `${kind}, GET while released: a form to set the password`);
    const r = await s.post(path, { password: pw, password2: pw }, { csrfPage: '/forgot' });
    assert.equal(r.status, 410, `${kind}, POST while released`);
    assert.ok(has(r.body, 'link-invalid'), `${kind}, POST while released: not the page of an invalid link`);
    assert.equal(await imapLogin(m.address, pw), false, `${kind}: the password from the link is in force`);
  }
  assert.equal(await imapLogin(m.address, m.password), true, 'the password of the released mailbox changed');

  // no new admin link while released: 409, and the page says why
  const refused = await root.post(`${detail(m.address)}/link`, {}, { csrfPage: detail(m.address) });
  assert.equal(refused.status, 409, `an admin link while released: ${refused.status}`);
  assert.ok(has(refused.body, 'link-error-blocked'), 'an admin link while released: no link-error-blocked');
  assert.ok(has(refused.body, 'admin-link-blocked'), 'an admin link while released: no admin-link-blocked');
  assert.equal(has(refused.body, 'admin-link'), false, 'a link was shown for a released mailbox');
  const mailboxPage = (await root.get(detail(m.address))).body;
  assert.ok(has(mailboxPage, 'admin-link-blocked') && !has(mailboxPage, 'admin-link-form'), 'the mailbox page offers a link while released');
  assert.ok(has(mailboxPage, 'admin-password-form'), 'a server admin can no longer set the password directly');

  // taken back: both links stay used up
  assert.ok((await revoke(root, m.address)).status < 400);
  for (const [kind, link] of links) {
    const page = await newSession(BOTH).get(new URL(link).pathname);
    assert.ok(has(page.body, 'link-invalid') && !has(page.body, 'reset-form'), `${kind} after the release was taken back: usable again (status ${page.status})`);
  }
  assert.equal(await imapLogin(m.address, m.password), true, 'the password changed');
});

test('a released domain admin becomes server admin → the old release no longer counts; the running session ends. Pins: every role older than the release; each request checks again', async () => {
  const d = await freshMailbox('gamma.test', 'pw3');
  await makeDomainAdmin(root, d.address, 'gamma.test');
  await released(d.address, 'keep');
  const s = await passwordSignIn(BOTH, d.address, d.password);
  assert.ok(has((await s.get('/admin')).body, 'domain-link-gamma.test'), 'the released domain admin sees her domain');
  await makeServerAdmin(root, d.address);
  assert.equal(await isAdmin(s), false, 'the session begun with the mailbox password went on after a new role');
  await refusedForRelease(BOTH, d.address, d.password);
});

test('a bootstrap address removed from the server admins → a domain admin of its domain still cannot touch it. Pins: BOOTSTRAP_SERVER_ADMINS are always protected', async (t) => {
  await makeServerAdmin(root, 'boss@alpha.test');
  // boss is not one of the stand-in's default people (mocks/signin DEFAULT_PEOPLE); run B, 2026-11-28
  await signinControl.addPerson({ email: 'boss@alpha.test', emailVerified: true });
  const boss = await serviceSignIn('boss@alpha.test', newSession(BOTH));
  const target = 'root@ops.test';
  const rm = await boss.post('/admin/admins/server/remove', { email: target }, { csrfPage: '/admin/admins' });
  if (has(rm.body, `server-admin-row-${target}`)) t.diagnostic('the portal kept root@ops.test in the list (a bootstrap address); the protection is checked all the same');
  // root back in the list even if a check fails, so the tests after this one keep their server admin
  try {
    await makeDomainAdmin(boss, 'anna@alpha.test', 'ops.test');
    const anna = await serviceSignIn('anna@alpha.test', newSession(BOTH));
    const before = await mailserverState();
    const refusedPw = 'Anna-Takes-Root-0001';
    const attempts: Array<[string, Record<string, string>]> = [
      ['password', { password: refusedPw, password2: refusedPw }],
      ['link', { send: 'on' }],
      ['recovery', { address: 'recovery5@portal.test' }],
      ['deactivate', {}],
      ['delete', { confirm: target }],
      ['quota', PH.quotaFields('1', 'GB')],
      ['receive', { back: 'list' }],
    ];
    const wrong: string[] = [];
    for (const [action, form] of attempts) {
      const r = await anna.post(`${detail(target)}/${action}`, form, { csrfPage: '/forgot', follow: false });
      if (r.status !== 403) wrong.push(`${action}: ${r.status}`);
    }
    // the protected address as the alias's name (its mail copied to anna), as matrix/protected
    // does for boss. An alias whose forwarding TARGET is root is no attack on root and allowed:
    // "A forwarding target is not a target in this sense" (packages/contract/src/scope.ts).
    const alias = await anna.post('/admin/domains/ops.test/aliases/add', { local: 'root', target: 'anna@alpha.test' }, { csrfPage: '/forgot', follow: false });
    if (alias.status !== 403) wrong.push(`alias named root@ops.test: ${alias.status}`);
    assert.deepEqual(wrong, [], 'a domain admin reached the bootstrap address');
    assert.equal(await mailserverState(), before, 'the mailserver changed');
    assert.equal(await imapLogin(target, passwordOf(target)), true, "root's password changed");
  } finally {
    await makeServerAdmin(boss, target);
  }
});

test('an alias login name with its target\'s password gets no admin session. Pins: only real mailboxes (the worker checks the mailbox line, F11)', async () => {
  const m = await freshMailbox('gamma.test', 'pw6');
  await makeDomainAdmin(root, m.address, 'gamma.test');
  await released(m.address, 'keep');
  const alias = `${freshLocal('al')}@gamma.test`;
  ok(await callWorker('alias.addTarget', serverAdmin, { alias, target: m.address }));
  assert.equal(await imapLogin(alias, m.password), true, 'precondition (F11): the alias logs in at IMAP with the target\'s password');
  const viaAlias = await passwordLogin(BOTH, alias, m.password);
  const wrong = await passwordLogin(BOTH, m.address, 'Wrong-alias-test-0001');
  assert.equal(await isAdmin(viaAlias.session), false, 'the alias name got an admin session');
  assert.equal(viaAlias.res.status, wrong.res.status, 'the alias name is answered unlike a wrong password');
  assert.ok(await isAdmin(await passwordSignIn(BOTH, m.address, m.password)), 'the mailbox itself signs in');
  ok(await callWorker('alias.removeTarget', serverAdmin, { alias, target: m.address }));
});

test('the admin session of a mailbox password ends when the password is set by an admin, changed by the owner, the mailbox deactivated, or the release revoked. Pins: these sessions are mailbox sessions too', async () => {
  const m = await freshMailbox('gamma.test', 'pw7');
  await makeDomainAdmin(root, m.address, 'gamma.test');
  // mode new: the dialog sets the password (the order: policy, then mailbox.setPassword)
  const p1 = `Released-${freshLocal()}-01`;
  recordSecret(p1);
  await released(m.address, 'new', p1);
  assert.equal(await imapLogin(m.address, p1), true, 'release mode new did not set the password');
  assert.equal(await imapLogin(m.address, m.password), false, 'the old password still works');

  let s = await passwordSignIn(BOTH, m.address, p1);
  const p2 = `Set-By-Root-${freshLocal()}-01`;
  recordSecret(p2);
  assert.ok((await root.post(`${detail(m.address)}/password`, { password: p2, password2: p2 }, { csrfPage: detail(m.address) })).status < 400);
  assert.equal(await isAdmin(s), false, 'set by an admin: the session went on');

  s = await passwordSignIn(BOTH, m.address, p2);
  const own = await mailboxSignIn(m.address, p2, BOTH);
  const p3 = `Set-By-Owner-${freshLocal()}-01`;
  recordSecret(p3);
  assert.ok((await own.post('/mailbox/password', { password: p3, password2: p3 }, { csrfPage: '/mailbox' })).status < 400);
  assert.equal(await isAdmin(s), false, 'changed by the owner: the session went on');

  s = await passwordSignIn(BOTH, m.address, p3);
  const owner = await mailboxSignIn(m.address, p3, BOTH);
  assert.ok((await revoke(root, m.address)).status < 400);
  assert.equal(await isAdmin(s), false, 'release revoked: the session went on');
  // portal report: taking a release back ends only the admin sessions begun with the mailbox password
  assert.ok(has((await owner.get('/mailbox')).body, 'mailbox-signed-in'), 'release revoked: the owner\'s mailbox session ended too');

  await released(m.address, 'keep');
  s = await passwordSignIn(BOTH, m.address, p3);
  const d = await root.post(`${detail(m.address)}/deactivate`, {}, { csrfPage: `${detail(m.address)}/deactivate` });
  assert.ok(d.status < 400, `deactivating: ${d.status}`);
  assert.equal(ok(await callWorker('mailbox.get', serverAdmin, { address: m.address })).status, 'deactivated');
  assert.equal(await isAdmin(s), false, 'deactivated: the session went on');
  ok(await callWorker('mailbox.reactivate', serverAdmin, { address: m.address }));
});

test('a domain admin cannot release, neither herself nor another. Pins: releasing is a server admin\'s', async () => {
  const anna = await serviceSignIn('anna@alpha.test', newSession(BOTH));
  for (const email of ['anna@alpha.test', 'ben@gamma.test']) {
    const r = await anna.client.postForm('/admin/admins/mailbox-signin', { ...PH.releaseFields(email, 'keep'), _csrf: await anna.csrf('/admin') }, { follow: false });
    assert.equal(r.status, 403, `anna releasing ${email}: ${r.status}`);
  }
  await refusedForRelease(BOTH, 'anna@alpha.test', passwordOf('anna@alpha.test'));
});

test('an address with a role but no mailbox on this server cannot be released. Pins: "Es geht nur für Adressen, die auf diesem Server ein Postfach sind"', async () => {
  const outside = `${freshLocal('ext')}@ext.test`;
  await makeServerAdmin(root, outside);
  const r = await release(root, outside, 'keep');
  assert.ok(r.status >= 400, `released ${outside}: ${r.status}`);
  const states = (await root.get('/admin/admins')).body;
  assert.equal(releaseStateOf(states, outside), 'no_mailbox', 'the list does not show "no mailbox" for it');
});

test('portal-pw (no sign-in service): the bootstrap address signs in with its mailbox password, without a stored release; on portal-both (service on) the same password gets no access. Pins: the bootstrap release holds only while no service is on', async () => {
  const pw = await passwordSignIn(ENV.portalPwUrl, 'root@ops.test', passwordOf('root@ops.test'));
  assert.ok(has((await pw.get('/admin')).body, 'server-status'), 'root on portal-pw is a server admin');
  // portal report: in mode off a bootstrap address counts as released; releasing it again is refused (409 bootstrap)
  assert.equal(releaseStateOf((await pw.get('/admin/admins')).body, 'root@ops.test'), 'bootstrap');
  const again = await release(pw, 'root@ops.test', 'keep');
  assert.equal(again.status, 409, `releasing the bootstrap address on portal-pw: ${again.status}`);
  assert.ok(has(again.body, 'mailbox-signin-error-bootstrap'), 'no bootstrap refusal on the dialog');
  await refusedForRelease(BOTH, 'root@ops.test', passwordOf('root@ops.test'));
});

test('portal-pw: a bootstrap address released by default has no recovery address and gets no reset link. Pins: recoveryBlocked for the bootstrap release', async () => {
  const pw = await passwordSignIn(ENV.portalPwUrl, 'root@ops.test', passwordOf('root@ops.test'));
  const r = await pw.post(`${detail('root@ops.test')}/recovery`, { address: 'recovery4@portal.test' }, { csrfPage: detail('root@ops.test') });
  assert.equal(has(r.body, 'flash-recovery-set'), false, 'a recovery address was set for the bootstrap address');
  const known = await mailKeys('recovery4@portal.test');
  await newSession(ENV.portalPwUrl).post('/forgot', { address: 'root@ops.test' });
  assert.deepEqual(await newMails('recovery4@portal.test', known, (m) => m.body.includes('/reset/'), { timeoutMs: 15_000 }), []);
});

test('the main portal (switch off): the right mailbox password at /admin/login opens no admin session. Pins: the switch', async () => {
  const { session, res } = await passwordLogin(ENV.portalUrl, 'root@ops.test', passwordOf('root@ops.test')).catch(async () => {
    // with the switch off the page may carry no form at all; post with the token of /forgot
    const s = newSession(ENV.portalUrl);
    const token = await s.csrf('/forgot');
    return { session: s, res: await s.client.postForm('/admin/login', { ...PH.loginFields('root@ops.test', passwordOf('root@ops.test')), _csrf: token }, { follow: false }) };
  });
  assert.equal(await isAdmin(session), false, `an admin session on the main portal (status ${res.status})`);
  // portal report: POST /admin/login answers 404 while ADMIN_MAILBOX_SIGNIN is off (after the CSRF check)
  assert.equal(res.status, 404, 'POST /admin/login with the switch off');
});
