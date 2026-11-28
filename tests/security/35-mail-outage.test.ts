/**
 * Portal mails and a submission outage: up to three retries
 * after the first attempt (`MAIL_RETRY_DELAYS_SECONDS`, default 5,15,45), retry on connection
 * errors, after the last attempt one audit entry `mail.failed` without link, token or password.
 *
 * Against the real pair and the real mailserver. The outage is an nftables reject of the
 * portal's connections to 587 inside the mailserver (`submissionOutage`), so its length is
 * set here and not by any Postfix setting; it also counts the refused attempts.
 *
 * 1. Main portal (default delays), outage 14 s: an admin link to the recovery address and the
 *    two password notices of a reset, all started during the outage. None arrives during it,
 *    each arrives exactly once after it, and no `mail.failed` entry is written.
 * 2. portal-alt (delays 1,2,3 s, set in compose), outage 20 s, longer than its whole retry
 *    window: an admin link that can never be sent. Exactly four refused attempts, one
 *    `mail.failed` entry on the Protokoll page with the masked recipient, the link never
 *    arrives, and the token is on no page and in no container log.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshLocal } from '../lib/fixtures.js';
import { imapLogin } from '../lib/probes.js';
import { applied, callWorker, ok, serverAdmin } from '../lib/worker.js';
import { newSession, type Session } from '../lib/signin.js';
import { ensureAdmins, has, mailKeys, newMails, portalLinks, PORTAL_ALT_CONTAINER, PORTAL_ALT_URL, restartPortal, section, signInWhenReady, testids, text } from '../lib/portal.js';
import { submissionOutage } from '../lib/mailserver.js';
import { logs, projectContainers } from '../lib/docker.js';
import { recordSecret, tokenOf } from '../lib/secrets.js';
import { ENV } from '../lib/env.js';

/** Fixed addresses of tests/stack/compose.yaml (network `default`). */
const PORTAL_IP = '10.231.77.20';
const PORTAL_ALT_IP = '10.231.77.26';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let root: Session;

before(async () => {
  root = await ensureAdmins();
});

async function freshMailbox(domain = 'gamma.test'): Promise<{ address: string; password: string }> {
  const local = freshLocal('out');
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

/** Admin sets the recovery address (in force at once); waits for the notice it sends to the mailbox, so it is not caught by an outage later. */
async function setRecovery(admin: Session, address: string, recovery: string): Promise<void> {
  const known = await mailKeys(address);
  const r = await admin.post(`${detailPath(address)}/recovery`, { address: recovery }, { csrfPage: detailPath(address) });
  assert.ok(has(r.body, 'flash-recovery-set'), `recovery for ${address}: ${r.status}`);
  const notice = await newMails(address, known, (m) => m.subject.includes(address));
  assert.equal(notice.length, 1, `the recovery notice to ${address} arrived before the outage`);
}

/** Create a link for `address` and have it sent to the recovery address; returns the link shown on the page. */
async function sendAdminLink(admin: Session, address: string, base: string): Promise<{ link: string; masked: string }> {
  const r = await admin.post(`${detailPath(address)}/link`, { send: 'on' }, { csrfPage: detailPath(address) });
  assert.ok(has(r.body, 'admin-link-sent'), `admin link with send: status ${r.status}`);
  const panel = section(r.body, 'admin-link') ?? '';
  const link = portalLinks(panel, base)[0] ?? portalLinks(text(panel), base)[0];
  assert.ok(link, 'the link is shown on the page');
  recordSecret(tokenOf(link));
  const masked = /\S+@\S+[^.\s]/.exec(text(section(r.body, 'admin-link-sent') ?? ''))?.[0] ?? '';
  return { link, masked };
}

async function forgotLink(address: string, recovery: string): Promise<string> {
  const known = await mailKeys(recovery);
  assert.ok(has((await newSession().post('/forgot', { address })).body, 'forgot-sent'));
  const [mail] = await newMails(recovery, known, (m) => m.body.includes(`${ENV.portalUrl}/reset/`) && m.subject.includes(address));
  assert.ok(mail, `the reset mail for ${address} at ${recovery}`);
  const link = portalLinks(mail.body).find((l) => l.includes('/reset/'))!;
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

/** The `mail.failed` rows of the Protokoll page (as text), newest first. */
async function mailFailedRows(admin: Session): Promise<string[]> {
  const r = await admin.get('/admin/audit?action=mail.failed');
  assert.equal(r.status, 200, `the Protokoll page: ${r.status}`);
  return [...testids(r.body)]
    .filter((id) => /^audit-row-\d+$/.test(id))
    .map((id) => text(section(r.body, id) ?? ''))
    .filter((row) => row.includes('mail.failed'));
}

const adminLinkFor = (mailbox: string) => (m: { subject: string; body: string }) => m.subject.includes(mailbox) && m.body.includes('/reset/');
const noticeFor = (mailbox: string) => (m: { subject: string; body: string }) =>
  m.subject.includes(mailbox) && /Passwort von .* geändert|Password of .* changed/.test(m.subject);

test('a 14 s submission outage: an admin link and both password notices started during it arrive exactly once, after it; no mail.failed entry', async (t) => {
  const failedBefore = (await mailFailedRows(root)).length;
  const a = await freshMailbox();
  const b = await freshMailbox();
  const recA = 'recovery1@portal.test';
  const recB = 'recovery2@portal.test';
  await setRecovery(root, a.address, recA);
  await setRecovery(root, b.address, recB);
  const reset = await forgotLink(b.address, recB);
  const known = { recA: await mailKeys(recA), b: await mailKeys(b.address), recB: await mailKeys(recB) };
  const newPw = `Out-${freshLocal('pw')}-01`;

  const started = Date.now();
  const outage = await submissionOutage([PORTAL_IP]);
  try {
    await sendAdminLink(root, a.address, ENV.portalUrl);
    const r = await useLink(reset, newPw);
    assert.ok(has(r.body, 'reset-done'), `reset during the outage: status ${r.status}`);
    await sleep(Math.max(0, 14_000 - (Date.now() - started)));
    const refused = await outage.refused();
    t.diagnostic(`refused during the outage: ${refused}`);
    assert.ok(refused >= 3, `each of the three mails was tried and refused during the outage (refused: ${refused})`);
    assert.equal((await newMails(recA, known.recA, adminLinkFor(a.address), { timeoutMs: 0 })).length, 0, 'no admin link during the outage');
    assert.equal((await newMails(b.address, known.b, noticeFor(b.address), { timeoutMs: 0 })).length, 0, 'no notice to the mailbox during the outage');
    assert.equal((await newMails(recB, known.recB, noticeFor(b.address), { timeoutMs: 0 })).length, 0, 'no notice to the recovery address during the outage');
  } finally {
    await outage.end();
  }

  // the next attempts (5 s, then 15 s after the previous failure) go through
  assert.equal((await newMails(recA, known.recA, adminLinkFor(a.address), { timeoutMs: 90_000 })).length, 1, 'the admin link arrives after the outage');
  assert.equal((await newMails(b.address, known.b, noticeFor(b.address), { timeoutMs: 90_000 })).length, 1, 'the notice to the mailbox arrives after the outage');
  assert.equal((await newMails(recB, known.recB, noticeFor(b.address), { timeoutMs: 90_000 })).length, 1, 'the notice to the recovery address arrives after the outage');
  t.diagnostic(`all three arrived ${((Date.now() - started) / 1000).toFixed(0)} s after the outage began`);

  // exactly once: no later attempt sends any of them again (the last delay is 45 s)
  await sleep(50_000);
  assert.equal((await newMails(recA, known.recA, adminLinkFor(a.address), { timeoutMs: 0 })).length, 1, 'the admin link arrived exactly once');
  assert.equal((await newMails(b.address, known.b, noticeFor(b.address), { timeoutMs: 0 })).length, 1, 'the notice to the mailbox arrived exactly once');
  assert.equal((await newMails(recB, known.recB, noticeFor(b.address), { timeoutMs: 0 })).length, 1, 'the notice to the recovery address arrived exactly once');
  assert.equal(await imapLogin(b.address, newPw), true, 'the reset during the outage set the password');
  assert.equal((await mailFailedRows(root)).length, failedBefore, 'a mail that got through on a retry writes no mail.failed entry');
});

test('a mail that cannot be sent (portal-alt, delays 1,2,3 s, outage 20 s): four refused attempts, one mail.failed entry with the masked recipient, no link or token on the page or in any log', async (t) => {
  // a fresh portal-alt: its database is a tmpfs, so its Protokoll starts empty, and the rate limits are fresh too
  await restartPortal(PORTAL_ALT_CONTAINER, PORTAL_ALT_URL);
  const alt = await signInWhenReady('root@ops.test', PORTAL_ALT_URL);
  const since = Math.floor(Date.now() / 1000) - 1;
  const c = await freshMailbox();
  const rec = 'recovery5@portal.test';
  await setRecovery(alt, c.address, rec);
  assert.deepEqual(await mailFailedRows(alt), [], 'no mail.failed entry before');
  const knownRec = await mailKeys(rec);

  let token = '';
  let masked = '';
  let rows: string[] = [];
  const started = Date.now();
  const outage = await submissionOutage([PORTAL_ALT_IP]);
  try {
    const sent = await sendAdminLink(alt, c.address, PORTAL_ALT_URL);
    token = tokenOf(sent.link);
    masked = sent.masked;
    // the whole retry window (four refused connections, 1 + 2 + 3 s between them) ends well inside the outage
    while (rows.length === 0 && Date.now() - started < 18_000) {
      await sleep(1000);
      rows = await mailFailedRows(alt);
    }
    assert.equal(rows.length, 1, 'the mail.failed entry is written while submission is still refused');
    assert.equal(await outage.refused(), 4, 'the first attempt and three retries, each refused');
    await sleep(Math.max(0, 20_000 - (Date.now() - started)));
  } finally {
    await outage.end();
  }

  // submission is back: no further attempt, the link never arrives, still one entry
  await sleep(8000);
  assert.equal((await newMails(rec, knownRec, adminLinkFor(c.address), { timeoutMs: 0 })).length, 0, 'the link was not sent later');
  rows = await mailFailedRows(alt);
  assert.equal(rows.length, 1, 'exactly one mail.failed entry');
  const row = rows[0]!;
  t.diagnostic(`the entry: ${row.replace(/\s+/g, ' ').slice(0, 300)}`);
  // target = the mailbox the mail was about; detail `kind=… to=… attempts=… error=…`,
  // the recipient masked because it is a recovery address; a TCP reset is error class `connection`
  assert.ok(masked, 'the page named the masked recovery address');
  assert.ok(row.includes(c.address), `the entry's target is the mailbox ${c.address}`);
  assert.ok(row.includes(`kind=admin_link to=${masked} attempts=4 error=connection`), `the entry's detail (masked recipient ${masked}, 1 + 3 attempts, connection)`);
  assert.equal(row.includes(rec), false, 'the entry does not show the full recipient');
  assert.equal(row.includes('queue=full'), false);

  const page = await alt.get('/admin/audit');
  assert.equal(page.status, 200);
  assert.equal(page.body.includes(token), false, 'the Protokoll page does not show the token');
  assert.equal(page.body.includes('/reset/'), false, 'the Protokoll page shows no link');
  const leaked: string[] = [];
  for (const ct of await projectContainers()) if ((await logs(ct, { since })).includes(token)) leaked.push(ct);
  assert.deepEqual(leaked, [], 'no container log since the start of this test shows the token');
});
