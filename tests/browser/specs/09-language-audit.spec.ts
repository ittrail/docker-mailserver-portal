/**
 * Language switch and the audit log showing what was just done.
 */
import { expect } from '@playwright/test';
import { freshLocal } from '../../lib/fixtures.js';
import { adminSignIn, langOf, test } from '../helpers.js';

test('language switch: the browser language first, the switch then holds on every page and for the admin pages', async ({ page, context }, info) => {
  const first = langOf(info);
  const other = first === 'de' ? 'en' : 'de';
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('lang', first);
  const titleBefore = await page.title();
  await page.getByTestId(`lang-${other}`).click();
  await expect(page.locator('html')).toHaveAttribute('lang', other);
  expect(await page.title()).not.toBe(titleBefore);
  expect((await context.cookies()).find((c) => c.name === 'lang')?.value).toBe(other);
  await page.getByTestId('start-forgot').click();
  await expect(page.locator('html')).toHaveAttribute('lang', other);
  await adminSignIn(page, 'root@ops.test');
  await expect(page.locator('html')).toHaveAttribute('lang', other);
  await page.getByTestId(`lang-${first}`).click();
  await expect(page.locator('html')).toHaveAttribute('lang', first);
  await expect(page).toHaveURL(/\/admin$/);
});

test('the audit log shows what was just done: a domain added and its limit set, with actor, target and outcome', async ({ page }) => {
  const domain = `${freshLocal('au')}.test`;
  await adminSignIn(page, 'root@ops.test');
  await page.goto('/admin/domains');
  await page.getByTestId('domain-add-name').fill(domain);
  await page.getByTestId('domain-add-submit').click();
  await expect(page.getByTestId('flash-domain-added')).toBeVisible();
  await page.goto(`/admin/domains/${domain}`);
  await page.getByTestId('limit-input').fill('7');
  await page.getByTestId('limit-submit').click();
  await expect(page.getByTestId('flash-limit')).toBeVisible();
  await expect(page.getByTestId('domain-limit')).toHaveText('7');
  // a refused one is logged too
  await page.getByTestId('limit-input').fill('-3');
  await page.getByTestId('limit-input').evaluate((i: { removeAttribute(n: string): void }) => i.removeAttribute('min'));
  await page.getByTestId('limit-submit').click();
  await expect(page.locator('[data-testid^="limit-error-"]')).toBeVisible();

  await page.getByTestId('nav-audit').click();
  const rows = page.getByTestId('audit-list').locator('li', { hasText: domain });
  await expect(rows.filter({ hasText: 'domain.add' })).toHaveCount(1);
  await expect(rows.filter({ hasText: 'domain.limit' })).toHaveCount(2);
  const add = rows.filter({ hasText: 'domain.add' });
  await expect(add).toContainText('root@ops.test');
  await expect(add.getByTestId('audit-outcome-ok')).toBeVisible();
  await expect(rows.filter({ hasText: 'domain.limit' }).locator('[data-testid^="audit-outcome-"]:not([data-testid="audit-outcome-ok"])')).toHaveCount(1);

  // the filter narrows it to one action
  await page.getByTestId('audit-filter-action').selectOption('domain.limit');
  await page.getByTestId('audit-filter-submit').click();
  await expect(page.getByTestId('audit-list').locator('li', { hasText: 'domain.add' })).toHaveCount(0);
  await expect(page.getByTestId('audit-list').locator('li', { hasText: domain })).toHaveCount(2);
});
