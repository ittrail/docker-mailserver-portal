/**
 * Unban in the three modes with a real ban: badclient (10.231.77.66) fails three
 * IMAP logins and fail2ban bans it (tests/contract/01-image-behaviour.test.ts). Also runs at 360 px width.
 */
import { expect, type Page } from '@playwright/test';
import { passwordOf } from '../../lib/fixtures.js';
import { must, run } from '../../lib/mailserver.js';
import { callWorker, serverAdmin } from '../../lib/worker.js';
import { ENV } from '../../lib/env.js';
import { adminSignIn, assertNoSideScroll, isNarrow, test } from '../helpers.js';

const BAD = ENV.badclientIp;
const LOGIN = 'jan@beta.test';

async function badclient(password: string, count: number): Promise<string[]> {
  const res = await fetch(`${ENV.badclientUrl}/attempt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ proto: 'imap', user: LOGIN, password, count, timeoutMs: 8000 }),
  });
  return ((await res.json()) as { results: string[] }).results;
}

async function ban(): Promise<void> {
  await badclient('Wrong-password-0000', 3);
  const t0 = Date.now();
  while (!(await must(['fail2ban-client', 'get', 'dovecot', 'banip'])).includes(BAD)) {
    expect(Date.now() - t0, 'badclient is banned').toBeLessThan(30_000);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function clean(): Promise<void> {
  await run(['setup', 'fail2ban', 'unban', BAD]);
  for (const scope of ['runtime', 'permanent'] as const) await callWorker('fail2ban.ignore.remove', serverAdmin, { ip: BAD, scope });
}

test.beforeAll(clean);
test.afterAll(clean);

/**
 * The worker keeps the ban list for 30 s (packages/worker/src/tasks/cache.ts, BANS_TTL_MS;
 * every write drops it). The unban before this one loaded the list empty, so a ban made right
 * after shows up when that copy runs out: reload until it does, at most 40 s.
 */
async function openBanList(page: Page): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    await page.goto('/admin/fail2ban');
    if ((await page.getByTestId(`ban-${BAD}`).count()) > 0) return;
    expect(Date.now() - t0, 'the ban shows in the list within the worker cache time (30 s)').toBeLessThan(40_000);
    await page.waitForTimeout(2_000);
  }
}

async function unban(page: Page, mode: 'once' | 'until_restart' | 'permanent', note: string): Promise<void> {
  await openBanList(page);
  const row = page.getByTestId(`ban-${BAD}`);
  await expect(row).toBeVisible();
  await expect(row.getByTestId(`ban-logins-${BAD}`)).toContainText(LOGIN);
  await row.getByTestId(`ban-lines-open-${BAD}`).click();
  await expect(row.locator('.loglines li').first()).toBeVisible();
  await row.getByTestId(`unban-open-${BAD}`).click();
  const form = row.getByTestId(`unban-form-${BAD}`);
  await expect(form).toBeVisible();
  if (isNarrow(page)) await assertNoSideScroll(page, 'the ban list with the log lines and the unban form open');
  await form.getByTestId(`unban-mode-${mode}`).check();
  await form.getByTestId('unban-note').fill(note);
  await form.getByTestId(`unban-submit-${BAD}`).click();
  await expect(page.getByTestId('flash-unbanned')).toBeVisible();
  await expect(page.getByTestId(`ban-${BAD}`)).toHaveCount(0);
}

test('unban once / until restart / permanently: the client gets in again; the exceptions page shows what each mode left', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');

  await ban();
  await unban(page, 'once', 'browser test: once');
  expect(await badclient(passwordOf(LOGIN), 1), 'after "once" the right password works').toEqual(['ok']);
  await page.goto('/admin/fail2ban/ignores');
  await expect(page.getByTestId(`ignore-runtime-${BAD}`)).toHaveCount(0);
  await expect(page.getByTestId(`ignore-permanent-${BAD}`)).toHaveCount(0);

  await ban();
  await unban(page, 'until_restart', 'browser test: until restart');
  expect(await badclient(passwordOf(LOGIN), 1)).toEqual(['ok']);
  await page.goto('/admin/fail2ban/ignores');
  await expect(page.getByTestId(`ignore-runtime-${BAD}`)).toBeVisible();
  await page.getByTestId(`ignore-remove-submit-runtime-${BAD}`).click();
  await expect(page.getByTestId('flash-ignore-removed')).toBeVisible();
  await expect(page.getByTestId(`ignore-runtime-${BAD}`)).toHaveCount(0);

  await ban();
  await unban(page, 'permanent', 'browser test: permanent');
  expect(await badclient(passwordOf(LOGIN), 1)).toEqual(['ok']);
  await page.goto('/admin/fail2ban/ignores');
  await expect(page.getByTestId(`ignore-permanent-${BAD}`)).toBeVisible();
  await expect(page.getByTestId(`ignore-note-${BAD}`)).toContainText('browser test: permanent');
  await page.getByTestId(`ignore-remove-submit-permanent-${BAD}`).click();
  await expect(page.getByTestId('flash-ignore-removed')).toBeVisible();
  await expect(page.getByTestId(`ignore-permanent-${BAD}`)).toHaveCount(0);
});
