/**
 * A mailbox's life as an admin clicks it: create with a link, set the password
 * through the link, deactivate, reactivate, delete with the typed address, restore from the
 * trash. After every step the proof is an IMAP login at the mailserver.
 */
import { expect } from '@playwright/test';
import { freshLocal, MS } from '../../lib/fixtures.js';
import { imapLogin, readMailbox } from '../../lib/probes.js';
import { must, run } from '../../lib/mailserver.js';
import { recordSecret, tokenOf } from '../../lib/secrets.js';
import { applied, callWorker, err, serverAdmin } from '../../lib/worker.js';
import { adminSignIn, detailPath, fillPassword, newPassword, test } from '../helpers.js';

test('create with a link → password set through the link → deactivate → reactivate → delete (typed) → restore', async ({ page, browser }) => {
  const domain = 'gamma.test';
  const local = freshLocal('lc');
  const address = `${local}@${domain}`;
  await adminSignIn(page, 'root@ops.test');

  // create, with "send a link" (the default)
  await page.goto(`/admin/domains/${domain}/mailboxes`);
  await page.getByTestId('create-local').fill(local);
  await expect(page.getByTestId('mode-link')).toBeChecked();
  await page.getByTestId('create-submit').click();
  await expect(page.getByTestId('flash-created')).toBeVisible();
  const link = (await page.getByTestId('admin-link').innerText()).trim();
  recordSecret(tokenOf(link));
  expect(link).toMatch(/^https:\/\/mailadmin\.test\/reset\/[A-Za-z0-9_-]{20,}$/);
  await applied();
  expect(await imapLogin(address, 'Nothing-set-yet-0000'), 'no usable password before the link is used').toBe(false);

  // the new owner uses the link in a browser of their own
  const owner = await browser.newContext();
  const op = await owner.newPage();
  await op.goto(link);
  const pw = newPassword();
  await fillPassword(op, pw);
  await op.getByTestId('reset-submit').click();
  await expect(op.getByTestId('reset-done')).toBeVisible();
  await owner.close();
  expect(await imapLogin(address, pw), 'IMAP after the link').toBe(true);

  // deactivate
  await page.goto(detailPath(address));
  await expect(page.getByTestId(`badge-active`)).toBeVisible();
  await page.getByTestId('deactivate-link').click();
  await page.getByTestId('deactivate-submit').click();
  await expect(page.getByTestId('flash-deactivated')).toBeVisible();
  await expect(page.getByTestId('badge-deactivated')).toBeVisible();
  await applied();
  expect(await imapLogin(address, pw), 'IMAP while deactivated').toBe(false);

  // reactivate
  await page.getByTestId('reactivate-submit').click();
  await expect(page.getByTestId('flash-reactivated')).toBeVisible();
  await applied();
  expect(await imapLogin(address, pw), 'IMAP after reactivating').toBe(true);

  // delete: the button stays useless until the address is typed
  await page.getByTestId('delete-link').click();
  await expect(page.getByTestId('delete-form')).toBeVisible();
  await expect(page.getByTestId('delete-submit')).toBeDisabled();
  await page.getByTestId('delete-confirm').fill(`x${address}`);
  await expect(page.getByTestId('delete-submit')).toBeDisabled();
  // the server checks again: the same wrong value sent with the button enabled by force
  await page.getByTestId('delete-submit').evaluate((b: { disabled: boolean }) => { b.disabled = false; });
  await page.getByTestId('delete-submit').click();
  await expect(page.getByTestId('flash-deleted')).toHaveCount(0);
  await expect(page.locator('[data-testid^="delete-error-"]')).toBeVisible();
  await applied();
  expect(await imapLogin(address, pw), 'a wrong typed address deletes nothing').toBe(true);
  await page.getByTestId('delete-confirm').fill(address);
  await expect(page.getByTestId('delete-submit')).toBeEnabled();
  await page.getByTestId('delete-submit').click();
  await expect(page.getByTestId('flash-deleted')).toBeVisible();
  await applied();
  expect(await imapLogin(address, pw), 'IMAP after deleting').toBe(false);

  // restore from the trash with a new password
  await page.goto(`/admin/domains/${domain}/trash`);
  const row = page.getByTestId(`trash-row-${address}`);
  await expect(row).toBeVisible();
  await row.locator('[data-testid^="restore-open-"]').click();
  const form = row.locator('[data-testid^="restore-form-"]');
  await form.getByTestId('mode-password').check();
  const pw2 = newPassword();
  await fillPassword(form, pw2);
  await form.locator('[data-testid^="restore-submit-"]').click();
  await expect(page.getByTestId('flash-restored')).toBeVisible();
  await applied();
  expect(await imapLogin(address, pw2), 'IMAP after restoring').toBe(true);
});

test('create where an old mail directory with mail is left (no account): the portal says so (maildir conflict), nothing is created, the old mail stays', async ({ page }) => {
  const domain = 'gamma.test';
  const local = freshLocal('old');
  const address = `${local}@${domain}`;
  const dir = `${MS.mailDir}/${domain}/${local}`;
  // a leftover of `setup email del` without removing the data: one message, owned like the image's own
  await must(['mkdir', '-p', `${dir}/cur`, `${dir}/new`, `${dir}/tmp`]);
  const message = `From: <old@outside.test>\r\nTo: <${address}>\r\nSubject: left behind\r\nMessage-ID: <${local}@outside.test>\r\n\r\nold mail\r\n`;
  await must(['sh', '-c', 'cat > "$1"', 'sh', `${dir}/new/1700000000.M1P1.mx1`], { stdin: message });
  await must(['chown', '-R', 'docker:docker', dir]);
  try {
    await adminSignIn(page, 'root@ops.test');
    await page.goto(`/admin/domains/${domain}/mailboxes`);
    await page.getByTestId('create-local').fill(local);
    await page.getByTestId('mode-password').check();
    await fillPassword(page.getByTestId('create-form'), newPassword());
    await page.getByTestId('create-submit').click();
    await expect(page.getByTestId('error-conflict-maildir')).toBeVisible();
    await expect(page.getByTestId('flash-created')).toHaveCount(0);
    err(await callWorker('mailbox.get', serverAdmin, { address }), 'NOT_FOUND');
    expect((await readMailbox(address)).map((m) => m.subject)).toEqual(['left behind']);
  } finally {
    await run(['rm', '-rf', dir]);
  }
});
