/**
 * Admin sign-in for the three kinds of people: a server admin, a domain
 * admin (only her domains, no server pages) and a person without a role (no access).
 */
import { expect } from '@playwright/test';
import { ensureAdmins } from '../../lib/portal.js';
import { adminSignIn, test } from '../helpers.js';

test.beforeAll(async () => {
  await ensureAdmins();
});

test('server admin: lands on the overview with the server status and every section; sign-out ends the session', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await expect(page).toHaveURL(/\/admin$/);
  await expect(page.getByTestId('server-status')).toBeVisible();
  await expect(page.getByTestId('signed-in-as')).toContainText('root@ops.test');
  for (const nav of ['nav-overview', 'nav-domains', 'nav-fail2ban', 'nav-admins', 'nav-audit']) await expect(page.getByTestId(nav)).toBeVisible();
  await page.getByTestId('nav-fail2ban').click();
  await expect(page.getByTestId('ban-filter-form')).toBeVisible();
  await page.getByTestId('logout-button').click();
  await page.goto('/admin');
  await expect(page).not.toHaveURL(/\/admin$/);
});

test('domain admin: sees only her domains, no server sections; a server page is refused', async ({ page }) => {
  await adminSignIn(page, 'anna@alpha.test');
  await expect(page.getByTestId('home-domain-list')).toBeVisible();
  await expect(page.getByTestId('domain-link-alpha.test')).toBeVisible();
  await expect(page.getByTestId('domain-link-beta.test')).toBeVisible();
  await expect(page.getByTestId('domain-link-gamma.test')).toHaveCount(0);
  for (const nav of ['nav-fail2ban', 'nav-admins', 'nav-audit']) await expect(page.getByTestId(nav)).toHaveCount(0);
  const r = await page.goto('/admin/fail2ban');
  expect(r?.status()).toBe(403);
  await expect(page.getByTestId('error-403')).toBeVisible();
  const g = await page.goto('/admin/domains/gamma.test/mailboxes');
  expect(g?.status()).toBe(403);
});

test('a person without a role: the no-access page with their address and a sign-out', async ({ page }) => {
  await adminSignIn(page, 'nobody@ext.test');
  await expect(page.getByTestId('no-access')).toBeVisible();
  await expect(page.getByTestId('no-access')).toContainText('nobody@ext.test');
  await page.getByTestId('no-access-logout').click();
  await expect(page).toHaveURL(/\/$/);
});
