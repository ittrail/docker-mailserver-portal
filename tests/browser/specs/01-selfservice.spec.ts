/**
 * Self-service in the browser: forgot password end to end, change password with
 * the mailbox password, recovery address with confirmation. Proof at the mailserver.
 */
import { expect } from '@playwright/test';
import { imapLogin } from '../../lib/probes.js';
import { mailKeys, newMails, portalLinks } from '../../lib/portal.js';
import { recordSecret, tokenOf } from '../../lib/secrets.js';
import { fillPassword, freshMailbox, langOf, mailboxLogin, newPassword, setRecoveryByRoot, test } from '../helpers.js';

test('forgot password end to end: the mail reaches the recovery address, its link sets the password (IMAP), both notices arrive', async ({ page }, info) => {
  const box = await freshMailbox('gamma.test', 'fg');
  const recovery = 'recovery2@portal.test';
  await setRecoveryByRoot(box.address, recovery);
  const knownRecovery = await mailKeys(recovery);
  const knownBox = await mailKeys(box.address);

  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('lang', langOf(info));
  await page.getByTestId('start-forgot').click();
  await page.getByTestId('forgot-address').fill(box.address);
  await page.getByTestId('forgot-submit').click();
  await expect(page.getByTestId('forgot-sent')).toBeVisible();

  const [mail] = await newMails(recovery, knownRecovery, (m) => m.body.includes('/reset/'));
  expect(mail, 'reset mail at the recovery address').toBeTruthy();
  const link = portalLinks(mail!.body).find((l) => l.includes('/reset/'))!;
  recordSecret(tokenOf(link));
  await page.goto(link);
  await expect(page.getByTestId('reset-form')).toBeVisible();
  await expect(page.getByTestId('reset-mailbox')).toContainText(box.address);
  const pw = newPassword();
  await fillPassword(page, pw);
  await page.getByTestId('reset-submit').click();
  await expect(page.getByTestId('reset-done')).toBeVisible();

  expect(await imapLogin(box.address, pw), 'IMAP with the new password').toBe(true);
  expect(await imapLogin(box.address, box.password), 'IMAP with the old password').toBe(false);
  const toBox = await newMails(box.address, knownBox);
  const toRecovery = await newMails(recovery, knownRecovery, (m) => !m.body.includes('/reset/'));
  expect(toBox.length, 'notice to the mailbox').toBeGreaterThanOrEqual(1);
  expect(toRecovery.length, 'notice to the recovery address').toBeGreaterThanOrEqual(1);

  // the link is spent
  await page.goto(link);
  await expect(page.getByTestId('link-invalid')).toBeVisible();
});

test('change password with the mailbox password: a too short one is refused at the field, a good one works (IMAP), the old one no longer', async ({ page }) => {
  const box = await freshMailbox('gamma.test', 'cp');
  await page.goto('/');
  await page.getByTestId('start-mailbox-login').click();
  await page.getByTestId('mailbox-login-address').fill(box.address);
  await page.getByTestId('mailbox-login-password').fill('Wrong-password-000');
  await page.getByTestId('mailbox-login-submit').click();
  await expect(page.getByTestId('login-failed')).toBeVisible();
  await mailboxLogin(page, box.address, box.password);

  await fillPassword(page.getByTestId('password-form'), 'short');
  await page.getByTestId('password-submit').click();
  await expect(page.locator('[data-testid^="password-error-"]')).toBeVisible();
  expect(await imapLogin(box.address, box.password)).toBe(true);

  const pw = newPassword();
  await fillPassword(page.getByTestId('password-form'), pw);
  await page.getByTestId('password-submit').click();
  await expect(page.getByTestId('flash-password-changed')).toBeVisible();
  expect(await imapLogin(box.address, pw)).toBe(true);
  expect(await imapLogin(box.address, box.password)).toBe(false);

  await page.getByTestId('logout-button').click();
  await page.goto('/mailbox');
  await expect(page).toHaveURL(/\/mailbox\/login/);
});

test('recovery address with confirmation: pending until the link in the mail is confirmed, then set', async ({ page, browser }) => {
  const box = await freshMailbox('gamma.test', 'rc');
  const recovery = 'recovery3@portal.test';
  const known = await mailKeys(recovery);
  await mailboxLogin(page, box.address, box.password);
  await page.getByTestId('recovery-address').fill(recovery);
  await page.getByTestId('recovery-submit').click();
  await expect(page.getByTestId('flash-recovery-pending')).toBeVisible();
  await expect(page.getByTestId('badge-recovery-pending')).toBeVisible();

  const [mail] = await newMails(recovery, known, (m) => m.body.includes('/recovery/confirm/'));
  expect(mail, 'confirmation mail at the proposed address').toBeTruthy();
  const link = portalLinks(mail!.body).find((l) => l.includes('/recovery/confirm/'))!;
  recordSecret(tokenOf(link));
  // the owner of the other address opens it in a browser of their own
  const other = await browser.newContext();
  const p2 = await other.newPage();
  await p2.goto(link);
  await p2.getByTestId('recovery-confirm-submit').click();
  await expect(p2.getByTestId('recovery-confirmed')).toBeVisible();
  await other.close();

  await page.goto('/mailbox');
  await expect(page.getByTestId('recovery-pending')).toHaveCount(0);
  await expect(page.getByTestId('recovery-current')).toContainText('r…3@p…l.test'); // masked recovery3@portal.test
});
