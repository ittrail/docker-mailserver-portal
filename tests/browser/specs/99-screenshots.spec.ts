/**
 * Screenshots to judge by eye (look, not function): full-page PNGs in German at 1280 px, the
 * pages marked (m) also at 360 px; the mailbox list of a catch-all domain also in English.
 * Saved to RESULTS_DIR/screenshots; tests/run.sh copies them to tests/.artifacts/screenshots.
 * Runs only in the "de" project. Each page prepares its own state.
 */
import { expect } from '@playwright/test';
import { freshLocal } from '../../lib/fixtures.js';
import { setZone } from '../../lib/dns.js';
import { must, run } from '../../lib/mailserver.js';
import { ensureAdmins } from '../../lib/portal.js';
import { recordSecret, tokenOf } from '../../lib/secrets.js';
import { callWorker, serverAdmin } from '../../lib/worker.js';
import { ENV } from '../../lib/env.js';
import { adminSignIn, detailPath, ensureLongSendOnly, freshMailbox, mailboxLogin, rootHttp, setRecoveryByRoot, shot, test } from '../helpers.js';

test.beforeAll(async () => {
  await ensureAdmins();
});

test('01 start, 02 forgot (m)', async ({ page }) => {
  await page.goto('/');
  await shot(page, '01-start', { mobile: true });
  await page.goto('/forgot');
  await shot(page, '02-forgot', { mobile: true });
});

test('03 reset form (m)', async ({ page }) => {
  const box = await freshMailbox('gamma.test', 'shot');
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
  const box = await freshMailbox('alpha.test', 'shot');
  await setRecoveryByRoot(box.address, 'recovery1@portal.test');
  await mailboxLogin(page, box.address, box.password);
  await shot(page, '04-mailbox', { mobile: true });
});

test('05 no access', async ({ page }) => {
  await adminSignIn(page, 'nobody@ext.test');
  await expect(page.getByTestId('no-access')).toBeVisible();
  await shot(page, '05-no-access');
});

test('06 admin landing as server admin, 07 domain overview', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await expect(page.getByTestId('server-status')).toBeVisible();
  await shot(page, '06-admin-home');
  await page.getByTestId('nav-domains').click();
  await expect(page.getByTestId('domain-list')).toBeVisible();
  await shot(page, '07-domains');
});

test('08 mailbox list of a catch-all domain with a send-only badge (m, and in English), 09 create form there', async ({ page, browser }) => {
  const long = await ensureLongSendOnly(); // a realistic long address next to second@kappa.test
  await adminSignIn(page, 'root@ops.test');
  await page.goto('/admin/domains/kappa.test/mailboxes');
  await expect(page.getByTestId('mailbox-row-second@kappa.test').getByTestId('mailbox-redirected')).toBeVisible();
  await expect(page.getByTestId(`mailbox-row-${long}`).getByTestId('mailbox-redirected')).toBeVisible();
  await shot(page, '08-mailboxes-catchall', { mobile: true });
  await page.getByTestId('create-local').fill('neu');
  await page.getByTestId('mode-password').check();
  await page.getByTestId('create-local').focus();
  await page.getByTestId('create-panel').scrollIntoViewIfNeeded();
  await shot(page, '09-create-catchall');

  const en = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 900 }, baseURL: ENV.portalUrl });
  const p = await en.newPage();
  await adminSignIn(p, 'root@ops.test');
  await p.goto('/admin/domains/kappa.test/mailboxes');
  await expect(p.locator('html')).toHaveAttribute('lang', 'en');
  await shot(p, '08-mailboxes-catchall-en');
  await en.close();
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
  const domain = `${freshLocal('shot')}.test`;
  await adminSignIn(page, 'root@ops.test');
  await page.goto('/admin/domains');
  await page.getByTestId('domain-add-name').fill(domain);
  await page.getByTestId('domain-add-submit').click();
  await expect(page.getByTestId('flash-domain-added')).toBeVisible();
  // MX green, SPF yellow (?all), DKIM red (no record), DMARC yellow (no rua)
  await setZone(domain, {
    '@': { MX: [{ priority: 10, host: 'mx1.example.test' }], TXT: ['v=spf1 include:mx1.example.test ?all'] },
    _dmarc: { TXT: ['v=DMARC1; p=none'] },
  });
  await page.getByTestId('dns-check-submit').click();
  await expect(page.getByTestId('level-mx-green')).toBeVisible();
  await expect(page.getByTestId('level-spf-yellow')).toBeVisible();
  await expect(page.getByTestId('level-dkim-red')).toBeVisible();
  await expect(page.getByTestId('level-dmarc-yellow')).toBeVisible();
  await shot(page, '12-dns-mixed');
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
    await page.goto('/admin/fail2ban');
    const row = page.getByTestId(`ban-${BAD}`);
    await row.getByTestId(`ban-lines-open-${BAD}`).click();
    await row.getByTestId(`unban-open-${BAD}`).click();
    await expect(row.getByTestId(`unban-form-${BAD}`)).toBeVisible();
    await shot(page, '14-fail2ban', { mobile: true });

    // one permanent exception with a note, so the page shows both kinds of entries
    await page.goto('/admin/fail2ban/ignores');
    await page.getByTestId('ignore-ip').fill('203.0.113.250');
    await page.getByTestId('ignore-note').fill('Büro-Router (Test)');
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

test('the screenshots are all there', async () => {
  const fs = await import('node:fs');
  const { SHOTS } = await import('../helpers.js');
  const want = [
    '01-start-1280', '01-start-360', '02-forgot-1280', '02-forgot-360', '03-reset-1280', '03-reset-360', '04-mailbox-1280', '04-mailbox-360',
    '05-no-access-1280', '06-admin-home-1280', '07-domains-1280', '08-mailboxes-catchall-1280', '08-mailboxes-catchall-360', '08-mailboxes-catchall-en-1280',
    '09-create-catchall-1280', '10-delete-confirm-1280', '11-aliases-catchall-1280', '12-dns-mixed-1280', '13-dkim-pending-1280',
    '14-fail2ban-1280', '14-fail2ban-360', '15-ignores-1280', '16-admins-1280', '17-audit-1280',
    '18-setup-1280', '18-setup-360', '19-f2b-settings-1280', '19-f2b-settings-360',
  ];
  const have = new Set(fs.readdirSync(SHOTS).map((f) => f.replace(/\.png$/, '')));
  expect(want.filter((w) => !have.has(w))).toEqual([]);
});
