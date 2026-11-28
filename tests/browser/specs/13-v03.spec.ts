/**
 * v0.3 in the browser: the quota input and the storage block at 360 px and 1280 px, the
 * sign-in page with both ways and the one with the mailbox password only, the release dialog
 * by keyboard, the owner's usage bar. Each leaves a screenshot in
 * tests/.artifacts/screenshots/ (v03-*-<lang>-<width>.png, the language of the running
 * project). The sign-in pages and the release dialog need profile v03 (portal-both, portal-pw).
 * The mailboxes the pictures show have readable names: `PICTURE` in ../helpers.ts.
 *
 * Testids come from `PH` in tests/lib/v03.ts (read in the portal source), plus
 * `quota-error-size_ambiguous` and
 * `budget-error-size_ambiguous`; the labels of buttons are not matched (two languages), only
 * testids and roles.
 */
import { expect } from '@playwright/test';
import { ENV } from '../../lib/env.js';
import { ensureAdmins } from '../../lib/portal.js';
import { MiB, fill, unfill } from '../../lib/quota.js';
import { callWorker, ok, serverAdmin } from '../../lib/worker.js';
import { PH } from '../../lib/v03.js';
import { adminSignIn, detailPath, mailboxLogin, namedMailbox, pictureNames, shot, test } from '../helpers.js';

const BOTH = new URL(ENV.portalBothUrl).origin;
const PW = new URL(ENV.portalPwUrl).origin;
const SIGNIN = new URL(ENV.signinPublicUrl).origin;

test.beforeAll(async () => {
  await ensureAdmins();
});

test('quota on the mailbox page: "50.000" is refused as ambiguous, then 1 GB is set with the size input, seen in the list, and removed (360 px and 1280 px)', async ({ page }) => {
  const box = await namedMailbox(pictureNames().quota);
  await adminSignIn(page, 'root@ops.test');
  await page.goto(detailPath(box.address));
  const form = page.getByTestId(PH.quotaForm);
  await expect(form).toBeVisible();
  // three digits after the separator can mean 50 or 50000, so the form says so and saves nothing
  await form.locator('input[name="size"]').fill('50.000');
  await form.locator('select[name="unit"]').selectOption('GB');
  await form.locator('button[type="submit"]').click();
  await expect(page.getByTestId('quota-error-size_ambiguous')).toBeVisible();
  await shot(page, 'v03-quota-ambiguous', { mobile: true });
  expect(ok(await callWorker('mailbox.get', serverAdmin, { address: box.address })).quotaBytes).toBeNull();
  // the form as it first appears, filled in: without the message of the refused input above it
  await page.goto(detailPath(box.address));
  await expect(page.getByTestId('quota-error-size_ambiguous')).toHaveCount(0);
  // field names as PH.quotaFields (source): the text input and the unit select
  await page.getByTestId(PH.quotaForm).locator('input[name="size"]').fill('1');
  await page.getByTestId(PH.quotaForm).locator('select[name="unit"]').selectOption('GB');
  await shot(page, 'v03-quota-form', { mobile: true });
  await page.getByTestId(PH.quotaForm).locator('button[type="submit"]').click();
  await expect(page.getByTestId(PH.quotaFlashSet)).toBeVisible();
  expect(ok(await callWorker('mailbox.get', serverAdmin, { address: box.address })).quotaBytes).toBe(1024 * MiB);
  await shot(page, 'v03-quota-set', { mobile: true });
  await page.getByTestId(PH.quotaRemoveForm).locator('button[type="submit"]').click();
  await expect(page.getByTestId(PH.quotaFlashRemoved)).toBeVisible();
  expect(ok(await callWorker('mailbox.get', serverAdmin, { address: box.address })).quotaBytes).toBeNull();
});

test('the storage block of a domain with a budget (360 px and 1280 px): "50.000" is refused as ambiguous, "0,125" GB is taken; a domain admin sees the block without the form', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await page.goto('/admin/domains/gamma.test');
  const budget = () => page.getByTestId(PH.budgetForm);
  await expect(budget()).toBeVisible();
  // "50.000" is ambiguous; a whole part of 0 groups no thousands, so "0,125" is a fraction (128 MB)
  await budget().locator('input[name="size"]').fill('50.000');
  await budget().locator('select[name="unit"]').selectOption('GB');
  await budget().locator('button[type="submit"]').click();
  await expect(page.getByTestId('budget-error-size_ambiguous')).toBeVisible();
  await shot(page, 'v03-budget-ambiguous', { mobile: true });
  await budget().locator('input[name="size"]').fill('0,125');
  await budget().locator('select[name="unit"]').selectOption('GB');
  await budget().locator('button[type="submit"]').click();
  // a budget below what gamma.test's mailboxes already have is saved with a warning
  await expect(page.getByTestId('flash-budget-set').or(page.getByTestId('flash-budget-below-assigned'))).toBeVisible();
  await expect(page.getByTestId('budget-error-size_ambiguous')).toHaveCount(0);
  await budget().locator('input[name="size"]').fill('50');
  await budget().locator('select[name="unit"]').selectOption('GB');
  await budget().locator('button[type="submit"]').click();
  await expect(page.getByTestId(PH.storageBlock)).toContainText('50');
  await shot(page, 'v03-storage-block', { mobile: true });
  await page.getByTestId('logout-button').click();
  await adminSignIn(page, 'ben@gamma.test');
  await page.goto('/admin/domains/gamma.test');
  await expect(page.getByTestId(PH.storageBlock)).toBeVisible();
  await expect(page.getByTestId(PH.budgetForm)).toHaveCount(0);
  await shot(page, 'v03-storage-block-domain-admin', { mobile: true });
  // clear the budget again (an empty field)
  await page.getByTestId('logout-button').click();
  await adminSignIn(page, 'root@ops.test');
  await page.goto('/admin/domains/gamma.test');
  await page.getByTestId(PH.budgetForm).locator('input[name="size"]').fill('');
  await page.getByTestId(PH.budgetForm).locator('button[type="submit"]').click();
});

test('portal-both: the sign-in page shows both ways (360 px and 1280 px); the service\'s button leads to the stand-in', async ({ page }) => {
  await page.goto(`${BOTH}/admin/login`);
  for (const id of [PH.loginService, PH.loginOr, PH.loginForm, 'admin-login-address', 'admin-login-password', 'admin-login-submit']) await expect(page.getByTestId(id)).toBeVisible();
  await shot(page, 'v03-signin-both', { mobile: true });
  await page.getByTestId(PH.loginService).click();
  await page.waitForURL((u) => u.origin === SIGNIN, { timeout: 30_000 });
});

test('portal-pw: without a sign-in service the sign-in page shows the form for the mailbox password and nothing else (360 px and 1280 px)', async ({ page }) => {
  await page.goto(`${PW}/admin/login`);
  for (const id of [PH.loginForm, 'admin-login-address', 'admin-login-password', 'admin-login-submit']) await expect(page.getByTestId(id)).toBeVisible();
  for (const id of [PH.loginService, PH.loginOr]) await expect(page.getByTestId(id)).toHaveCount(0);
  await shot(page, 'v03-signin-mailbox', { mobile: true });
});

test('portal-both: the release dialog works by keyboard alone; the address then signs in with its password', async ({ page }) => {
  const box = await namedMailbox(pictureNames().release);
  await page.goto(`${BOTH}/admin/login`);
  await page.getByTestId(PH.loginService).click();
  await page.waitForURL((u) => u.origin === SIGNIN, { timeout: 30_000 });
  await page.locator('a[data-email="root@ops.test"]').click();
  await page.waitForURL((u) => u.origin === BOTH, { timeout: 30_000 });
  await page.goto(`${BOTH}/admin/admins`);
  // give the address a role first (the existing form)
  await page.getByTestId('domain-admin-add-form').locator('input[name="email"]').fill(box.address);
  await page.getByTestId('domain-admin-add-form').locator('select[name="domain"]').selectOption('gamma.test');
  await page.getByTestId('domain-admin-add-form').locator('button[type="submit"]').click();
  await page.waitForTimeout(1100); // the release must be newer than the role
  // from here on only the keyboard
  const open = page.getByTestId(PH.releaseOpen(box.address));
  await open.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByTestId(PH.releaseDialog)).toBeVisible();
  await shot(page, 'v03-release-dialog', { mobile: true });
  // "keep the present password": the second choice of the radio group
  await page.getByTestId(PH.releaseDialog).getByRole('radio').first().focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId(PH.releaseState(box.address))).toHaveAttribute('data-state', 'released');
  await page.getByTestId('logout-button').click();
  await page.goto(`${BOTH}/admin/login`);
  await page.getByTestId('admin-login-address').fill(box.address);
  await page.getByTestId('admin-login-password').fill(box.password);
  await page.getByTestId('admin-login-password').press('Enter');
  await expect(page.getByTestId('signed-in-as')).toContainText(box.address);
});

test('the owner sees how full the mailbox is: a bar with usage and limit, no way to change it (360 px and 1280 px)', async ({ page }) => {
  const box = await namedMailbox(pictureNames().usage);
  ok(await callWorker('mailbox.setQuota', serverAdmin, { address: box.address, quotaBytes: 10 * MiB }));
  const file = await fill(box.address, 3 * MiB, 'browser');
  try {
    await mailboxLogin(page, box.address, box.password);
    const usage = page.getByTestId(PH.ownerUsage);
    await expect(usage).toBeVisible();
    await expect(usage).toContainText('10');
    await expect(page.getByTestId(PH.quotaForm)).toHaveCount(0);
    await shot(page, 'v03-owner-usage', { mobile: true });
  } finally {
    await unfill(box.address, file);
    ok(await callWorker('mailbox.setQuota', serverAdmin, { address: box.address, quotaBytes: null }));
  }
});
