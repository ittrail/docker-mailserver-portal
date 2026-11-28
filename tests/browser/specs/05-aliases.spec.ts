/**
 * Aliases and the catch-all: add an alias and remove it again, with mail as the
 * proof; the catch-all banner on the mailbox list and the catch-all on the alias page.
 * beta.test: catch-all @beta.test → dora@beta.test; hans@beta.test has its own line.
 */
import { expect } from '@playwright/test';
import { freshLocal } from '../../lib/fixtures.js';
import { ensureAdmins } from '../../lib/portal.js';
import { applied } from '../../lib/worker.js';
import { adminSignIn, deliverAndFind, test } from '../helpers.js';

const DOMAIN = 'beta.test';

test.beforeAll(async () => {
  await ensureAdmins();
});

test('alias add → mail to it lands at the target; remove → the catch-all catches it again', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await page.goto(`/admin/domains/${DOMAIN}/aliases`);
  await expect(page.getByTestId('alias-row-@beta.test')).toBeVisible();
  const local = freshLocal('al');
  const alias = `${local}@${DOMAIN}`;
  await page.getByTestId('alias-local').fill(local);
  await page.getByTestId('alias-target').fill('hans@beta.test');
  await page.getByTestId('alias-add-submit').click();
  await expect(page.getByTestId('flash-alias-added')).toBeVisible();
  await expect(page.getByTestId(`alias-row-${alias}`)).toBeVisible();
  await applied();
  await deliverAndFind(alias, 'hans@beta.test', ['dora@beta.test']);

  await page.getByTestId(`alias-remove-${alias}-hans@beta.test`).click();
  await expect(page.getByTestId('flash-alias-removed')).toBeVisible();
  await expect(page.getByTestId(`alias-row-${alias}`)).toHaveCount(0);
  await applied();
  await deliverAndFind(alias, 'dora@beta.test', ['hans@beta.test']);
});

test('catch-all: the mailbox list shows the banner with its target and the send-only mailboxes; the alias page shows it as an entry', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await page.goto(`/admin/domains/${DOMAIN}/mailboxes`);
  const banner = page.getByTestId('catchall-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('dora@beta.test');
  await expect(page.getByTestId('catchall-sendonly-kim@beta.test')).toBeVisible();
  await page.goto(`/admin/domains/${DOMAIN}/aliases`);
  await expect(page.getByTestId('alias-row-@beta.test')).toContainText('dora@beta.test');
});

test('a domain admin sees the catch-all but has no form to add or remove one', async ({ page }) => {
  await adminSignIn(page, 'anna@alpha.test');
  await page.goto(`/admin/domains/${DOMAIN}/aliases`);
  await expect(page.getByTestId('alias-row-@beta.test')).toBeVisible();
  await expect(page.getByTestId('catchall-form')).toHaveCount(0);
  await expect(page.getByTestId('alias-remove-@beta.test-dora@beta.test')).toHaveCount(0);
  await expect(page.getByTestId('alias-add-form')).toBeVisible();
});
