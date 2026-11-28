/**
 * The fail2ban thresholds page: root opens it from the ban list,
 * sees the image values and the per-jail table, changes the common values, sees the table and
 * fail2ban itself follow (custom keeps its own 180 days), and restores the image values.
 * Also runs at 360 px (the file name ends in fail2ban.spec, project de-360).
 */
import { expect, type Page } from '@playwright/test';
import { must } from '../../lib/mailserver.js';
import { callWorker, ok, serverAdmin } from '../../lib/worker.js';
import { adminSignIn, langOf, test } from '../helpers.js';

async function resetIfCustomized(): Promise<void> {
  const s = await callWorker('fail2ban.settings.get', serverAdmin, {});
  if (!s.ok || s.result.customized || s.result.jails.some((j) => !j.inSync)) ok(await callWorker('fail2ban.settings.reset', serverAdmin, {}));
}

test.beforeAll(resetIfCustomized);
test.afterAll(resetIfCustomized);

const get = async (jail: string, key: string) => Number((await must(['fail2ban-client', 'get', jail, key])).trim());

async function inForce(): Promise<Record<string, [number, number, number]>> {
  const out: Record<string, [number, number, number]> = {};
  for (const j of ['custom', 'dovecot', 'postfix']) out[j] = [await get(j, 'maxretry'), await get(j, 'findtime'), await get(j, 'bantime')];
  return out;
}

interface Shown { hits: string; find: string; ban: string }

async function expectCommon(page: Page, v: Shown): Promise<void> {
  await expect(page.getByTestId('f2b-common-maxretry')).toHaveText(v.hits);
  await expect(page.getByTestId('f2b-common-findtime')).toHaveText(v.find);
  await expect(page.getByTestId('f2b-common-bantime')).toHaveText(v.ban);
}

async function expectJail(page: Page, jail: string, v: Shown): Promise<void> {
  await expect(page.getByTestId(`f2b-jail-${jail}-maxretry`)).toHaveText(v.hits);
  await expect(page.getByTestId(`f2b-jail-${jail}-findtime`)).toHaveText(v.find);
  await expect(page.getByTestId(`f2b-jail-${jail}-bantime`)).toHaveText(v.ban);
}

test('thresholds: the image values and the per-jail table; change to 4 / 2 hours / 3 days, the table and fail2ban follow; restore the image values', async ({ page }, info) => {
  const de = langOf(info) === 'de';
  const hits = (n: number) => (de ? `${n} Treffer` : `${n} matches`);
  const days = (n: number) => (de ? `${n} Tage` : `${n} days`);
  const hours = (n: number) => (de ? `${n} Stunden` : `${n} hours`);
  const image: Shown = { hits: hits(6), find: days(7), ban: days(7) };
  const changed: Shown = { hits: hits(4), find: hours(2), ban: days(3) };

  await adminSignIn(page, 'root@ops.test');
  await page.goto('/admin/fail2ban');
  await page.getByTestId('f2b-settings-link').click();
  await page.waitForURL(/\/admin\/fail2ban\/settings$/);
  await expect(page.getByTestId('f2b-settings-current')).toBeVisible();
  await expect(page.getByTestId('f2b-not-customized')).toBeVisible();
  await expectCommon(page, image);
  await expect(page.getByTestId('f2b-common-signins')).toContainText('3');
  await expectJail(page, 'dovecot', image);
  await expectJail(page, 'postfix', image);
  await expectJail(page, 'custom', { ...image, ban: days(180) });
  await expect(page.getByTestId('f2b-jail-own-custom')).toBeVisible();
  await expect(page.getByTestId('f2b-unsync-banner')).toHaveCount(0);
  await expect(page.getByTestId('f2b-reset-form')).toHaveCount(0);
  // the ban-time note next to the field (decision on request 4), named by the field's aria-describedby
  await expect(page.getByTestId('f2b-bantime-current')).toBeVisible();
  expect(await page.getByTestId('f2b-bantime').getAttribute('aria-describedby')).toContain('f2b-bantime-current');

  await page.getByTestId('f2b-maxretry').fill('4');
  await page.getByTestId('f2b-findtime').fill('2');
  await page.getByTestId('f2b-findtime-unit').selectOption('hours');
  await page.getByTestId('f2b-bantime').fill('3');
  await page.getByTestId('f2b-bantime-unit').selectOption('days');
  await page.getByTestId('f2b-settings-submit').click();
  await expect(page.getByTestId('flash-f2b-saved')).toBeVisible();
  await expect(page.getByTestId('f2b-customized')).toBeVisible();
  await expectCommon(page, changed);
  await expect(page.getByTestId('f2b-common-signins')).toContainText('2');
  await expectJail(page, 'dovecot', changed);
  await expectJail(page, 'postfix', changed);
  await expectJail(page, 'custom', { ...changed, ban: days(180) });
  // the form shows the values in force, each in its largest even unit
  await expect(page.getByTestId('f2b-maxretry')).toHaveValue('4');
  await expect(page.getByTestId('f2b-findtime')).toHaveValue('2');
  await expect(page.getByTestId('f2b-findtime-unit')).toHaveValue('hours');
  await expect(page.getByTestId('f2b-bantime')).toHaveValue('3');
  await expect(page.getByTestId('f2b-bantime-unit')).toHaveValue('days');
  expect(await inForce(), 'fail2ban itself').toEqual({ custom: [4, 7200, 15552000], dovecot: [4, 7200, 259200], postfix: [4, 7200, 259200] });

  const reset = page.getByTestId('f2b-reset-form');
  await expect(reset).toBeVisible();
  await expect(reset.getByTestId('f2b-reset-current')).toBeVisible();
  await reset.getByTestId('f2b-reset-submit').click();
  await expect(page.getByTestId('flash-f2b-reset')).toBeVisible();
  await expect(page.getByTestId('f2b-not-customized')).toBeVisible();
  await expect(page.getByTestId('f2b-reset-form')).toHaveCount(0);
  await expectCommon(page, image);
  await expectJail(page, 'dovecot', image);
  await expectJail(page, 'custom', { ...image, ban: days(180) });
  expect(await inForce(), 'fail2ban itself after the reset').toEqual({ custom: [6, 604800, 15552000], dovecot: [6, 604800, 604800], postfix: [6, 604800, 604800] });
});

test('thresholds: a value out of range comes back with its message and changes nothing', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await page.goto('/admin/fail2ban/settings');
  const before = await inForce();
  // the browser's own check would stop 101 first; the server's message is what is tested here
  await page.getByTestId('f2b-maxretry').evaluate((el) => (el as unknown as { removeAttribute(n: string): void }).removeAttribute('max'));
  await page.getByTestId('f2b-maxretry').fill('101');
  await page.getByTestId('f2b-settings-submit').click();
  await expect(page.getByTestId('f2b-error-maxRetry')).toBeVisible();
  await expect(page.getByTestId('f2b-maxretry')).toHaveValue('101');
  await expect(page.getByTestId('f2b-not-customized')).toBeVisible();
  expect(await inForce()).toEqual(before);
});
