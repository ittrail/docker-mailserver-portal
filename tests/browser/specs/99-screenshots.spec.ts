/**
 * Screenshots to judge by eye (look, not function): full-page PNGs at 1280 px, the pages
 * marked (m) also at 360 px, as `<name>-<lang>-<width>.png`, and of every full page at
 * 1280 px also its top in the size of the window, `<name>-<lang>-1280-top.png` (1280 by
 * 900 px). The projects "de" and "en" each take all of them in their language. Saved to
 * RESULTS_DIR/screenshots; tests/run.sh copies them to tests/.artifacts/screenshots, and
 * scripts/update-screenshots.sh takes the ones the documentation shows from there. Each
 * page prepares its own state. What a test creates or types has a fixed, readable name:
 * `PICTURE` and `PICTURE_DOMAIN` in ../helpers.ts.
 */
import { expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import { setZone } from '../../lib/dns.js';
import { must, run } from '../../lib/mailserver.js';
import { ensureAdmins, PORTAL_RO_URL, signInWhenReady } from '../../lib/portal.js';
import { recordSecret, tokenOf } from '../../lib/secrets.js';
import { callWorker, serverAdmin } from '../../lib/worker.js';
import { ENV } from '../../lib/env.js';
import {
  adminSignIn,
  detailPath,
  ensureLongSendOnly,
  langOf,
  mailboxLogin,
  namedMailbox,
  PICTURE_DOMAIN,
  PICTURE_DOMAIN_FILTER,
  pictureNames,
  rootHttp,
  setRecoveryByRoot,
  shot,
  SHOTS,
  test,
} from '../helpers.js';

/** portal-ro, the instance in front of the read-only worker. */
const RO = new URL(PORTAL_RO_URL).origin;

test.beforeAll(async () => {
  await ensureAdmins();
});

/**
 * The picture domain with a DNS check that found something of every kind: MX green, SPF
 * yellow (?all), DKIM red (no record), DMARC yellow (no rua). Added through the form when
 * the list does not have it yet: the project that runs first adds it. Ends on the domain's
 * DNS page, just checked.
 */
async function pictureDomainChecked(page: Page): Promise<string> {
  const domain = PICTURE_DOMAIN;
  await page.goto(`/admin/domains?q=${domain}`);
  await expect(page.getByTestId('domain-add-name')).toBeVisible();
  if ((await page.getByTestId(`domain-row-${domain}`).count()) === 0) {
    await page.getByTestId('domain-add-name').fill(domain);
    await page.getByTestId('domain-add-submit').click();
    await expect(page.getByTestId('flash-domain-added')).toBeVisible();
  } else {
    await page.goto(`/admin/domains/${domain}/dns`);
  }
  // set again each time: other specs reset the stand-in
  await setZone(domain, {
    '@': { MX: [{ priority: 10, host: 'mx1.example.test' }], TXT: ['v=spf1 include:mx1.example.test ?all'] },
    _dmarc: { TXT: ['v=DMARC1; p=none'] },
  });
  await page.getByTestId('dns-check-submit').click();
  for (const level of ['mx-green', 'spf-yellow', 'dkim-red', 'dmarc-yellow']) await expect(page.getByTestId(`level-${level}`)).toBeVisible();
  return domain;
}

test('01 start, 02 forgot (m)', async ({ page }) => {
  await page.goto('/');
  await shot(page, '01-start', { mobile: true });
  await page.goto('/forgot');
  await shot(page, '02-forgot', { mobile: true });
});

test('03 reset form (m)', async ({ page }) => {
  const box = await namedMailbox(pictureNames().reset);
  const root = await rootHttp();
  const r = await root.post(`${detailPath(box.address)}/link`, {}, { csrfPage: detailPath(box.address) });
  const link = /https:\/\/mailadmin\.test\/reset\/[A-Za-z0-9_-]+/.exec(r.body)?.[0];
  expect(link, 'an admin link').toBeTruthy();
  recordSecret(tokenOf(link!));
  await page.goto(link!);
  await expect(page.getByTestId('reset-form')).toBeVisible();
  await shot(page, '03-reset', { mobile: true });
});

test('04 mailbox session page (m)', async ({ page }) => {
  const box = await namedMailbox(pictureNames().owner);
  await setRecoveryByRoot(box.address, 'recovery1@portal.test');
  await mailboxLogin(page, box.address, box.password);
  await shot(page, '04-mailbox', { mobile: true });
});

test('05 no access', async ({ page }) => {
  await adminSignIn(page, 'nobody@ext.test');
  await expect(page.getByTestId('no-access')).toBeVisible();
  await shot(page, '05-no-access');
});

test('06 admin landing as server admin, 07 domain overview, filtered by name, with a domain whose DNS check found something', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  const domain = await pictureDomainChecked(page); // both pages count it or show its state
  await page.getByTestId('nav-overview').click();
  await expect(page.getByTestId('server-status')).toBeVisible();
  await shot(page, '06-admin-home');
  await page.getByTestId('nav-domains').click();
  await expect(page.getByTestId('domain-list')).toBeVisible();
  // The list also holds the domains other specs added before, under random names. The
  // page's own filter leaves the seeded domains that contain the term, and the picture domain.
  await page.getByTestId('domain-filter-q').fill(PICTURE_DOMAIN_FILTER);
  await page.getByTestId('domain-filter-submit').click();
  await expect(page.getByTestId('domain-filter-clear')).toBeVisible();
  for (const seeded of ['beta.test', 'eta.test', 'theta.test', 'zeta.test']) await expect(page.getByTestId(`domain-row-${seeded}`)).toBeVisible();
  await expect(page.getByTestId(`dns-light-${domain}-red`)).toBeVisible();
  await shot(page, '07-domains');
});

test('08 mailbox list of a catch-all domain with a send-only badge (m), 09 create form there', async ({ page }) => {
  const long = await ensureLongSendOnly(); // a realistic long address next to second@kappa.test
  await adminSignIn(page, 'root@ops.test');
  await page.goto('/admin/domains/kappa.test/mailboxes');
  await expect(page.getByTestId('mailbox-row-second@kappa.test').getByTestId('mailbox-redirected')).toBeVisible();
  await expect(page.getByTestId(`mailbox-row-${long}`).getByTestId('mailbox-redirected')).toBeVisible();
  await shot(page, '08-mailboxes-catchall', { mobile: true });
  await page.getByTestId('create-local').fill(pictureNames().newLocal);
  await page.getByTestId('mode-password').check();
  await page.getByTestId('create-local').focus();
  await page.getByTestId('create-panel').scrollIntoViewIfNeeded();
  await shot(page, '09-create-catchall');
});

test('10 delete confirmation', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await page.goto(`${detailPath('gina@gamma.test')}/delete`);
  await expect(page.getByTestId('delete-form')).toBeVisible();
  await shot(page, '10-delete-confirm');
});

test('11 alias page of a domain with a catch-all', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await page.goto('/admin/domains/beta.test/aliases');
  await expect(page.getByTestId('alias-row-@beta.test')).toBeVisible();
  await shot(page, '11-aliases-catchall');
});

test('12 DNS check with green, yellow and red; 13 DKIM page with a pending key', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  const domain = await pictureDomainChecked(page);
  await shot(page, '12-dns-mixed');
  // the last group of the same page, alone: the records mail apps look for
  await expect(page.getByTestId('dns-setup')).toBeVisible();
  await shot(page, '12-dns-auto-setup', { only: page.getByTestId('dns-setup') });
  await page.goto(`/admin/domains/${domain}/dkim`);
  await expect(page.getByTestId('dkim-pending')).toBeVisible();
  await expect(page.getByTestId('dkim-switch-submit')).toBeVisible();
  await shot(page, '13-dkim-pending');
});

test('14 fail2ban list with an expanded ban (m), 15 exceptions page', async ({ page }) => {
  const BAD = ENV.badclientIp;
  const manual = ['203.0.113.81', '203.0.113.82'];
  await run(['setup', 'fail2ban', 'unban', BAD]);
  try {
    for (const ip of manual) await must(['fail2ban-client', 'set', 'custom', 'banip', ip]);
    await fetch(`${ENV.badclientUrl}/attempt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ proto: 'imap', user: 'lea@beta.test', password: 'Wrong-password-0000', count: 3, timeoutMs: 8000 }),
    });
    const t0 = Date.now();
    while (!(await must(['fail2ban-client', 'get', 'dovecot', 'banip'])).includes(BAD)) {
      expect(Date.now() - t0).toBeLessThan(30_000);
      await new Promise((r) => setTimeout(r, 500));
    }
    await adminSignIn(page, 'root@ops.test');
    // The worker keeps the ban list for 30 s and only a write drops it (BANS_TTL_MS in
    // packages/worker/src/tasks/cache.ts). The sign-in of the test before loaded it without
    // this ban, so reload until that copy has run out, as 08-fail2ban.spec.ts does.
    for (const t0 = Date.now(); ; await page.waitForTimeout(2_000)) {
      await page.goto('/admin/fail2ban');
      if ((await page.getByTestId(`ban-${BAD}`).count()) > 0) break;
      expect(Date.now() - t0, 'the ban shows in the list within the worker cache time (30 s)').toBeLessThan(40_000);
    }
    const row = page.getByTestId(`ban-${BAD}`);
    await row.getByTestId(`ban-lines-open-${BAD}`).click();
    await row.getByTestId(`unban-open-${BAD}`).click();
    await expect(row.getByTestId(`unban-form-${BAD}`)).toBeVisible();
    await shot(page, '14-fail2ban', { mobile: true });

    // one permanent exception with a note, so the page shows both kinds of entries
    await page.goto('/admin/fail2ban/ignores');
    await page.getByTestId('ignore-ip').fill('203.0.113.250');
    await page.getByTestId('ignore-note').fill(pictureNames().ignoreNote);
    await page.getByTestId('ignore-add-submit').click();
    await expect(page.getByTestId('flash-ignore-added')).toBeVisible();
    await shot(page, '15-ignores');
  } finally {
    await run(['setup', 'fail2ban', 'unban', BAD]);
    for (const ip of manual) await run(['fail2ban-client', 'set', 'custom', 'unbanip', ip]);
    await callWorker('fail2ban.ignore.remove', serverAdmin, { ip: '203.0.113.250', scope: 'permanent' });
  }
});

test('16 admins page, 17 audit log', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await page.getByTestId('nav-admins').click();
  await expect(page.getByTestId('server-admins')).toBeVisible();
  await shot(page, '16-admins');
  await page.getByTestId('nav-audit').click();
  await expect(page.getByTestId('audit-list')).toBeVisible();
  await shot(page, '17-audit');
});

test('18 /setup with the signer named (m)', async ({ page }) => {
  await page.goto('/setup');
  await expect(page.getByTestId('setup-apple-signed')).toBeVisible();
  await shot(page, '18-setup', { mobile: true });
});

test('19 fail2ban thresholds, changed, with the reset form (m)', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  try {
    await page.goto('/admin/fail2ban/settings');
    await page.getByTestId('f2b-maxretry').fill('4');
    await page.getByTestId('f2b-findtime').fill('2');
    await page.getByTestId('f2b-findtime-unit').selectOption('hours');
    await page.getByTestId('f2b-bantime').fill('3');
    await page.getByTestId('f2b-bantime-unit').selectOption('days');
    await page.getByTestId('f2b-settings-submit').click();
    await expect(page.getByTestId('flash-f2b-saved')).toBeVisible();
    await expect(page.getByTestId('f2b-reset-form')).toBeVisible();
    await shot(page, '19-f2b-settings', { mobile: true });
  } finally {
    await callWorker('fail2ban.settings.reset', serverAdmin, {});
  }
});

test('20 a domain on the read-only instance, with its banner; 21 its mailbox list, without the form for a new mailbox', async ({ page }) => {
  await signInWhenReady('root@ops.test', PORTAL_RO_URL); // portal-ro has registered at the stand-in
  await adminSignIn(page, 'root@ops.test', RO);
  await page.goto(`${RO}/admin/domains/alpha.test`);
  await expect(page.getByTestId('readonly-banner')).toBeVisible();
  await shot(page, '20-domain-readonly');
  await page.goto(`${RO}/admin/domains/alpha.test/mailboxes`);
  await expect(page.getByTestId('readonly-banner')).toBeVisible();
  await expect(page.getByTestId('mailbox-row-carl@alpha.test')).toBeVisible();
  await expect(page.getByTestId('create-local')).toHaveCount(0);
  await shot(page, '21-mailboxes-readonly');
});

test('the screenshots are all there', async ({}, info) => {
  const lang = langOf(info);
  const wide = [
    '01-start', '02-forgot', '03-reset', '04-mailbox', '05-no-access', '06-admin-home', '07-domains', '08-mailboxes-catchall', '09-create-catchall',
    '10-delete-confirm', '11-aliases-catchall', '12-dns-mixed', '12-dns-auto-setup', '13-dkim-pending', '14-fail2ban', '15-ignores', '16-admins',
    '17-audit', '18-setup', '19-f2b-settings', '20-domain-readonly', '21-mailboxes-readonly',
  ];
  const narrow = ['01-start', '02-forgot', '03-reset', '04-mailbox', '08-mailboxes-catchall', '14-fail2ban', '18-setup', '19-f2b-settings'];
  // the top in the size of the window: of every full page, so not of the one part of a page
  const tops = wide.filter((n) => n !== '12-dns-auto-setup');
  const want = [...wide.map((n) => `${n}-${lang}-1280`), ...tops.map((n) => `${n}-${lang}-1280-top`), ...narrow.map((n) => `${n}-${lang}-360`)];
  const have = fs.readdirSync(SHOTS).map((f) => f.replace(/\.png$/, ''));
  expect(want.filter((w) => !have.includes(w)), `pictures of this run that are missing in ${lang}`).toEqual([]);
  // and no picture without its language in its name, whichever spec wrote it
  expect(have.filter((f) => !/^[a-z0-9-]+-(de|en)-(1280|1280-top|360)$/.test(f)), 'files not named <name>-<lang>-<width>.png or <name>-<lang>-1280-top.png').toEqual([]);
});
