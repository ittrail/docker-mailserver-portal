/**
 * Links: used, expired, tampered, the same link posted twice
 * at once, and a mail scanner's GET on every mailed link. Proof at the mailserver (IMAP).
 * Expiry runs on portal-alt (12-second lifetimes); everything else on the main portal.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshLocal } from '../lib/fixtures.js';
import { imapLogin } from '../lib/probes.js';
import { applied, callWorker, ok, serverAdmin } from '../lib/worker.js';
import { newSession, type Session } from '../lib/signin.js';
import { ALT_TTL_SECONDS, ensureAdmins, has, mailboxSignIn, mailKeys, newMails, portalLinks, PORTAL_ALT_CONTAINER, PORTAL_ALT_URL, restartPortal, section, senderOf, SENDERS, signInWhenReady, text } from '../lib/portal.js';
import { recordSecret, tokenOf } from '../lib/secrets.js';
import { ENV } from '../lib/env.js';

let root: Session;

before(async () => {
  root = await ensureAdmins();
});

async function freshMailbox(domain = 'gamma.test'): Promise<{ address: string; password: string }> {
  const local = freshLocal('lnk');
  const address = `${local}@${domain}`;
  const password = `Dummy-${local}-0001`;
  recordSecret(password);
  ok(await callWorker('mailbox.create', serverAdmin, { address, password }));
  await applied();
  return { address, password };
}

function detailPath(address: string): string {
  return `/admin/domains/${address.split('@')[1]}/mailboxes/${encodeURIComponent(address)}`;
}

async function setRecovery(admin: Session, address: string, recovery: string): Promise<void> {
  const r = await admin.post(`${detailPath(address)}/recovery`, { address: recovery }, { csrfPage: detailPath(address) });
  assert.ok(has(r.body, 'flash-recovery-set'), `recovery for ${address}: ${r.status}`);
}

/** The one-time link an admin creates (shown once on the page). */
async function adminLink(admin: Session, address: string, base = ENV.portalUrl): Promise<string> {
  const r = await admin.post(`${detailPath(address)}/link`, {}, { csrfPage: detailPath(address) });
  const panel = section(r.body, 'admin-link') ?? '';
  const link = portalLinks(panel, base)[0] ?? portalLinks(text(panel), base)[0];
  assert.ok(link, `no link on the page after "create link" (status ${r.status})`);
  recordSecret(tokenOf(link));
  return link;
}

/** /forgot → the reset mail at the recovery address → its link. */
async function forgotLink(address: string, recovery: string, base = ENV.portalUrl): Promise<string> {
  const known = await mailKeys(recovery);
  const s = newSession(base);
  assert.ok(has((await s.post('/forgot', { address })).body, 'forgot-sent'));
  const [mail] = await newMails(recovery, known, (m) => m.body.includes(`${base}/reset/`));
  assert.ok(mail, `no reset mail for ${address} at ${recovery}`);
  // v0.2: each instance sends as its own SMTP_FROM (the operator's name on `portal` only)
  assert.deepEqual(senderOf(mail.headers), SENDERS[base], `From of the reset mail from ${base}`);
  const link = portalLinks(mail.body, base).find((l) => l.includes('/reset/'))!;
  recordSecret(tokenOf(link));
  return link;
}

async function useLink(link: string, password: string): Promise<{ status: number; body: string }> {
  recordSecret(password);
  const s = newSession(new URL(link).origin);
  const path = new URL(link).pathname;
  const page = await s.get(path);
  if (!has(page.body, 'reset-form')) return { status: page.status, body: page.body };
  const r = await s.post(path, { password, password2: password }, { csrfPage: path });
  return { status: r.status, body: r.body };
}

test('a used link: the password is set (IMAP), the same link then answers "invalid"; other links and sessions of that mailbox end; both notices arrive', async () => {
  const mb = await freshMailbox();
  await setRecovery(root, mb.address, 'recovery3@portal.test');
  const otherLink = await adminLink(root, mb.address);
  const session = await mailboxSignIn(mb.address, mb.password);
  const link = await forgotLink(mb.address, 'recovery3@portal.test');
  const noticesMailbox = await mailKeys(mb.address);
  const noticesRecovery = await mailKeys('recovery3@portal.test');

  const newPw = `New-${freshLocal('pw')}-01`;
  const r = await useLink(link, newPw);
  assert.ok(has(r.body, 'reset-done'), `reset: status ${r.status}`);
  assert.equal(await imapLogin(mb.address, newPw), true, 'the new password works');
  assert.equal(await imapLogin(mb.address, mb.password), false, 'the old one does not');

  const again = await useLink(link, `Other-${freshLocal('pw')}-01`);
  assert.ok(has(again.body, 'link-invalid'), 'the used link is invalid');
  assert.equal(again.status, 410);
  assert.ok(has((await useLink(otherLink, `Third-${freshLocal('pw')}-01`)).body, 'link-invalid'), 'every other open link of the mailbox is invalid now');
  const home = await session.client.raw('GET', '/mailbox');
  assert.equal(home.status, 303, 'the mailbox session of before is ended');
  assert.match(home.headers.get('location') ?? '', /\/mailbox\/login/);
  assert.equal(await imapLogin(mb.address, newPw), true, 'still the password of the first use');

  const toMailbox = await newMails(mb.address, noticesMailbox);
  const toRecovery = await newMails('recovery3@portal.test', noticesRecovery, (m) => !m.body.includes('/reset/'));
  assert.equal(toMailbox.length >= 1, true, 'notice to the mailbox');
  assert.equal(toRecovery.length >= 1, true, 'notice to the recovery address');
  for (const m of [...toMailbox, ...toRecovery]) assert.equal(m.body.includes(newPw), false, 'no password in a notice');
});

test('a tampered link (one character changed, cut short, longer) shows "invalid" and changes nothing', async () => {
  const mb = await freshMailbox();
  const link = await adminLink(root, mb.address);
  const token = tokenOf(link);
  const flip = (c: string) => (c === 'A' ? 'B' : 'A');
  const variants = [token.slice(0, -1) + flip(token.slice(-1)), flip(token[0]!) + token.slice(1), token.slice(0, -2), `${token}A`];
  for (const v of variants) {
    const r = await useLink(`${ENV.portalUrl}/reset/${v}`, `Tamper-${freshLocal('pw')}-01`);
    assert.ok(has(r.body, 'link-invalid'), `variant ${v.length} chars: not invalid (status ${r.status})`);
  }
  // a POST straight at a tampered link (no page first) is refused too
  const s = newSession();
  const forged = await s.post(`/reset/${variants[0]}`, { password: 'Forged-pass-000001', password2: 'Forged-pass-000001' }, { csrfPage: '/forgot' });
  assert.ok(has(forged.body, 'link-invalid'));
  assert.equal(await imapLogin(mb.address, mb.password), true, 'the password is unchanged');
  assert.equal(await imapLogin(mb.address, 'Forged-pass-000001'), false);
  // the real link still works
  assert.ok(has((await useLink(link, `Real-${freshLocal('pw')}-01`)).body, 'reset-done'));
});

test('the same link posted twice at once: exactly one password wins, the other request is told the link is invalid', async () => {
  const mb = await freshMailbox();
  const link = await adminLink(root, mb.address);
  const path = new URL(link).pathname;
  const a = newSession();
  const b = newSession();
  const [ta, tb] = [await a.csrf(path), await b.csrf(path)];
  const pa = `Race-a-${freshLocal('pw')}-01`;
  const pb = `Race-b-${freshLocal('pw')}-01`;
  recordSecret(pa, pb);
  const [ra, rb] = await Promise.all([
    a.client.postForm(path, { password: pa, password2: pa, _csrf: ta }),
    b.client.postForm(path, { password: pb, password2: pb, _csrf: tb }),
  ]);
  const done = [has(ra.body, 'reset-done'), has(rb.body, 'reset-done')];
  assert.equal(done.filter(Boolean).length, 1, `reset-done on ${done.filter(Boolean).length} of 2 (statuses ${ra.status}, ${rb.status})`);
  const loser = done[0] ? rb : ra;
  assert.ok(has(loser.body, 'link-invalid'), `the other one: status ${loser.status}`);
  const [la, lb] = [await imapLogin(mb.address, pa), await imapLogin(mb.address, pb)];
  assert.equal(la !== lb, true, `IMAP: a=${la}, b=${lb}`);
  assert.equal(done[0] ? la : lb, true, 'the winning password is the one that works');
});

test('a mail scanner\'s GET on every mailed link changes nothing: reset link, admin link sent to the recovery address, recovery confirmation, invitation', async () => {
  // reset link from /forgot
  const mb = await freshMailbox();
  await setRecovery(root, mb.address, 'recovery4@portal.test');
  const link = await forgotLink(mb.address, 'recovery4@portal.test');
  for (let i = 0; i < 3; i++) {
    const scan = await fetch(link, { redirect: 'manual' });
    assert.ok(scan.status < 500);
    await fetch(link, { method: 'HEAD', redirect: 'manual' });
  }
  assert.equal(await imapLogin(mb.address, mb.password), true, 'GETs did not change the password');
  assert.ok(has((await useLink(link, `Scan-${freshLocal('pw')}-01`)).body, 'reset-done'), 'the link still works after the scanner');

  // admin link mailed to the recovery address
  const mb2 = await freshMailbox();
  await setRecovery(root, mb2.address, 'recovery4@portal.test');
  const known = await mailKeys('recovery4@portal.test');
  const sent = await root.post(`${detailPath(mb2.address)}/link`, { send: 'on' }, { csrfPage: detailPath(mb2.address) });
  assert.ok(has(sent.body, 'admin-link-sent') || has(sent.body, 'admin-link'), `admin link: ${sent.status}`);
  const [mailed] = await newMails('recovery4@portal.test', known, (m) => m.body.includes(`${ENV.portalUrl}/reset/`));
  assert.ok(mailed, 'the admin link arrives at the recovery address');
  const mailedLink = portalLinks(mailed.body).find((l) => l.includes('/reset/'))!;
  recordSecret(tokenOf(mailedLink));
  for (let i = 0; i < 3; i++) await fetch(mailedLink, { redirect: 'manual' });
  assert.equal(await imapLogin(mb2.address, mb2.password), true);
  assert.ok(has((await useLink(mailedLink, `Scan2-${freshLocal('pw')}-01`)).body, 'reset-done'));

  // recovery confirmation link: the owner proposes an address, the scanner opens the mail
  const mb3 = await freshMailbox();
  const owner = await mailboxSignIn(mb3.address, mb3.password);
  const before3 = await mailKeys('recovery5@portal.test');
  const proposed = await owner.post('/mailbox/recovery', { address: 'recovery5@portal.test' }, { csrfPage: '/mailbox' });
  assert.ok(has(proposed.body, 'flash-recovery-pending') || has(proposed.body, 'recovery-pending'), `propose: ${proposed.status}`);
  const [confirmMail] = await newMails('recovery5@portal.test', before3, (m) => m.body.includes('/recovery/confirm/'));
  assert.ok(confirmMail, 'the confirmation mail arrives at the proposed address');
  const confirm = portalLinks(confirmMail.body).find((l) => l.includes('/recovery/confirm/'))!;
  recordSecret(tokenOf(confirm));
  for (let i = 0; i < 3; i++) await fetch(confirm, { redirect: 'manual' });
  const still = await owner.get('/mailbox');
  assert.ok(has(still.body, 'recovery-pending'), 'after the scanner\'s GETs the address is still only pending');
  const c = newSession();
  const done = await c.post(new URL(confirm).pathname, {}, { csrfPage: new URL(confirm).pathname });
  assert.ok(has(done.body, 'recovery-confirmed'), `confirm: ${done.status}`);
  const after3 = await owner.get('/mailbox');
  assert.equal(has(after3.body, 'recovery-pending'), false);

  // invitation: a link to the portal's start, a GET of it is a read
  const knownInv = await mailKeys('recovery1@portal.test');
  const inv = await root.post('/admin/admins/domain', { email: 'recovery1@portal.test', domain: 'gamma.test', invite: 'on' }, { csrfPage: '/admin/admins' });
  assert.ok(has(inv.body, 'flash-admin-added'), `invite: ${inv.status}`);
  const [invitation] = await newMails('recovery1@portal.test', knownInv, (m) => m.body.includes(ENV.portalUrl));
  assert.ok(invitation, 'the invitation arrives');
  for (const l of portalLinks(invitation.body)) assert.ok((await fetch(l, { redirect: 'manual' })).status < 500);
  const admins = await root.get('/admin/admins');
  assert.ok(has(admins.body, 'domain-admin-row-gamma.test-recovery1@portal.test'), 'the GET changed nothing');
  await root.post('/admin/admins/domain/remove', { email: 'recovery1@portal.test', domain: 'gamma.test' }, { csrfPage: '/admin/admins' });
});

test('expired (portal-alt, 12 s): an admin link, a reset link from /forgot, a recovery confirmation and a mailbox session', async () => {
  const ALT = PORTAL_ALT_URL;
  // portal-alt runs the default rate limits and 20-ratelimits used them up for this IP; its
  // counters live in a tmpfs, so a restart starts them fresh
  await restartPortal(PORTAL_ALT_CONTAINER, ALT);
  const altRoot = await signInWhenReady('root@ops.test', ALT);
  const wait = () => new Promise((r) => setTimeout(r, (ALT_TTL_SECONDS + 2) * 1000));

  const a = await freshMailbox();
  const link = await adminLink(altRoot, a.address, ALT);
  assert.ok(has((await newSession(ALT).get(new URL(link).pathname)).body, 'reset-form'), 'valid at first');
  await setRecovery(altRoot, a.address, 'recovery2@portal.test');
  const reset = await forgotLink(a.address, 'recovery2@portal.test', ALT);
  const session = await mailboxSignIn(a.address, a.password, ALT);
  const known = await mailKeys('recovery3@portal.test');
  assert.ok(has((await session.post('/mailbox/recovery', { address: 'recovery3@portal.test' }, { csrfPage: '/mailbox' })).body, 'recovery-pending'));
  const [cm] = await newMails('recovery3@portal.test', known, (m) => m.body.includes(`${ALT}/recovery/confirm/`));
  assert.ok(cm, 'confirmation mail from portal-alt');
  const confirm = portalLinks(cm.body, ALT).find((l) => l.includes('/recovery/confirm/'))!;
  recordSecret(tokenOf(confirm));

  await wait();
  for (const l of [link, reset]) {
    const r = await useLink(l, `Late-${freshLocal('pw')}-01`);
    assert.ok(has(r.body, 'link-invalid'), `${new URL(l).pathname.split('/')[1]} link after ${ALT_TTL_SECONDS} s: status ${r.status}`);
  }
  const s = newSession(ALT);
  const late = await s.post(new URL(confirm).pathname, {}, { csrfPage: '/forgot' });
  assert.ok(has(late.body, 'link-invalid'), `confirmation after ${ALT_TTL_SECONDS} s: status ${late.status}`);
  const home = await session.client.raw('GET', '/mailbox');
  assert.equal(home.status, 303, 'the mailbox session expired');
  assert.equal(await imapLogin(a.address, a.password), true, 'the password is unchanged');
  const detail = await altRoot.get(detailPath(a.address));
  assert.equal(text(section(detail.body, 'mailbox-recovery') ?? '').includes('recovery3'), false, 'the expired proposal did not become the recovery address');
});
