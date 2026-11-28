/**
 * The operator's send-only setup (docs/dms-notes.md F5) as a normal state: in a catch-all domain a
 * new mailbox needs a choice without a preselection; send-only shows a neutral badge; the
 * switch works in both directions, on the mailbox page and in the list. Proof by mail: after
 * "receives its own mail" a message lands in the mailbox, after "send-only" at the catch-all
 * target again. mu.test: catch-all @mu.test → mia@mu.test.
 */
import { expect, type Page } from '@playwright/test';
import { freshLocal } from '../../lib/fixtures.js';
import { applied, callWorker, err, serverAdmin } from '../../lib/worker.js';
import { adminSignIn, assertNoSideScroll, deliverAndFind, detailPath, ensureLongSendOnly, fillPassword, newPassword, test } from '../helpers.js';

const DOMAIN = 'mu.test';
const TARGET = 'mia@mu.test';

async function neutral(page: Page, testid: string): Promise<void> {
  const cls = (await page.getByTestId(testid).first().getAttribute('class')) ?? '';
  expect(cls, `${testid} is a badge`).toMatch(/\bbadge\b/);
  expect(cls, `${testid} is not shown as a warning or an error`).not.toMatch(/badge-(red|yellow|warn|error)/);
}

async function create(page: Page, local: string, delivery: 'own' | 'sendonly' | null): Promise<void> {
  await page.goto(`/admin/domains/${DOMAIN}/mailboxes`);
  await page.getByTestId('create-local').fill(local);
  await page.getByTestId('mode-password').check();
  await fillPassword(page.getByTestId('create-form'), newPassword());
  if (delivery) await page.getByTestId(`create-delivery-${delivery}`).check();
  await page.getByTestId('create-submit').click();
}

test('create in a catch-all domain: the delivery choice has no preselection and is required (browser and server)', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await page.goto(`/admin/domains/${DOMAIN}/mailboxes`);
  await expect(page.getByTestId('catchall-banner')).toContainText(TARGET);
  await expect(page.getByTestId('create-delivery')).toBeVisible();
  await expect(page.getByTestId('create-delivery-own')).not.toBeChecked();
  await expect(page.getByTestId('create-delivery-sendonly')).not.toBeChecked();
  await expect(page.getByTestId('create-delivery-sendonly')).toHaveAttribute('required', '');

  const local = freshLocal('nc');
  await create(page, local, null);
  // the browser does not send the form
  expect(await page.getByTestId('create-delivery-own').evaluate((i: { validity: { valueMissing: boolean } }) => i.validity.valueMissing)).toBe(true);
  await expect(page.getByTestId('flash-created')).toHaveCount(0);
  // and the server refuses it too when it arrives without a choice
  await page.getByTestId('create-form').evaluate((f: { querySelectorAll(s: string): Iterable<{ removeAttribute(n: string): void }> }) => { for (const i of f.querySelectorAll('input[required]')) i.removeAttribute('required'); });
  await page.getByTestId('create-submit').click();
  await expect(page.getByTestId('create-error-delivery')).toBeVisible();
  err(await callWorker('mailbox.get', serverAdmin, { address: `${local}@${DOMAIN}` }), 'NOT_FOUND');
});

test('"receives its own mail" → mail lands in the mailbox; switch to send-only → at the catch-all target; switch back → in the mailbox', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  const local = freshLocal('own');
  const address = `${local}@${DOMAIN}`;
  await create(page, local, 'own');
  await expect(page.getByTestId('flash-created')).toBeVisible();
  await expect(page.getByTestId('mailbox-receiving')).toBeVisible();
  await applied();
  await deliverAndFind(address, address, [TARGET]);

  await page.getByTestId('mailbox-make-sendonly').click();
  await expect(page.getByTestId('sendonly-target')).toContainText(TARGET);
  await page.getByTestId('sendonly-submit').click();
  await expect(page.getByTestId('flash-made-sendonly')).toBeVisible();
  await expect(page.getByTestId('mailbox-redirected')).toContainText(TARGET);
  await neutral(page, 'mailbox-redirected');
  await applied();
  await deliverAndFind(address, TARGET, [address]);

  await page.getByTestId('mailbox-make-receiving-submit').click();
  await expect(page.getByTestId('flash-made-receiving')).toBeVisible();
  await expect(page.getByTestId('mailbox-receiving')).toBeVisible();
  await applied();
  await deliverAndFind(address, address, [TARGET]);
});

test('created send-only → neutral badge in the list, mail at the catch-all target; switched from the list → mail in the mailbox; and back from its page', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  const local = freshLocal('so');
  const address = `${local}@${DOMAIN}`;
  await create(page, local, 'sendonly');
  await expect(page.getByTestId('flash-created')).toBeVisible();
  await expect(page.getByTestId('mailbox-redirected')).toBeVisible();
  await applied();
  await deliverAndFind(address, TARGET, [address]);

  await page.goto(`/admin/domains/${DOMAIN}/mailboxes`);
  const row = page.getByTestId(`mailbox-row-${address}`);
  await expect(row.getByTestId('mailbox-redirected')).toBeVisible();
  const badgeClass = (await row.getByTestId('mailbox-redirected').getAttribute('class')) ?? '';
  expect(badgeClass).not.toMatch(/badge-(red|yellow)/);
  await expect(page.getByTestId(`catchall-sendonly-${address}`)).toBeVisible();
  await row.getByTestId('mailbox-make-receiving-submit').click();
  await expect(page).toHaveURL(new RegExp(`/admin/domains/${DOMAIN.replace('.', '\\.')}/mailboxes$`));
  await expect(page.getByTestId('flash-made-receiving')).toBeVisible();
  await expect(page.getByTestId(`mailbox-row-${address}`).getByTestId('mailbox-receiving')).toBeVisible();
  await applied();
  await deliverAndFind(address, address, [TARGET]);

  await page.goto(detailPath(address));
  await page.getByTestId('mailbox-make-sendonly').click();
  await page.getByTestId('sendonly-submit').click();
  await expect(page.getByTestId('flash-made-sendonly')).toBeVisible();
  await applied();
  await deliverAndFind(address, TARGET, [address]);
});

test('a long send-only address (local part of 40 characters) in a catch-all domain: list badge with its target, banner entry, mailbox page; inside the screen and no sideways scrolling at 1280 and 360 px', async ({ page }) => {
  const address = await ensureLongSendOnly();
  const target = 'first@kappa.test';
  expect(address.split('@')[0]).toHaveLength(40);
  await adminSignIn(page, 'root@ops.test');
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: width === 360 ? 780 : 900 });
    await page.goto('/admin/domains/kappa.test/mailboxes');
    const row = page.getByTestId(`mailbox-row-${address}`);
    await expect(row).toContainText(address);
    const badge = row.getByTestId('mailbox-redirected');
    await expect(badge).toContainText(target);
    const cls = (await badge.getAttribute('class')) ?? '';
    expect(cls, 'the send-only badge is neutral').not.toMatch(/badge-(red|yellow|warn|error)/);
    const box = await badge.boundingBox();
    expect(box, 'the badge is shown').not.toBeNull();
    expect(box!.x + box!.width, `the badge ends inside the ${width} px screen`).toBeLessThanOrEqual(width);
    await expect(page.getByTestId(`catchall-sendonly-${address}`)).toBeVisible();
    await assertNoSideScroll(page, `the mailbox list of kappa.test (${width} px)`);

    await page.goto(detailPath(address));
    await expect(page.getByTestId('mailbox-redirected')).toContainText(target);
    await assertNoSideScroll(page, `the page of ${address} (${width} px)`);
  }
});
