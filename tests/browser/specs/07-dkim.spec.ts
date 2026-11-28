/**
 * DKIM renewal from "create" through "switch" to a signed test mail: the switch
 * is refused while the new key is not in DNS, works once it is, and the next mail submitted
 * on port 587 carries a DKIM-Signature with the new selector. theta.test, sender solo@theta.test.
 */
import { expect } from '@playwright/test';
import { passwordOf } from '../../lib/fixtures.js';
import { setZone, SPF_SUGGESTION } from '../../lib/dns.js';
import { submit, waitForMail } from '../../lib/probes.js';
import { callWorker, ok, serverAdmin } from '../../lib/worker.js';
import { adminSignIn, test } from '../helpers.js';

const DOMAIN = 'theta.test';
const SENDER = 'solo@theta.test';
const TO = 'carl@alpha.test';

function signatures(headers: string): Array<{ d: string | null; s: string | null }> {
  return [...headers.replace(/\r?\n[ \t]+/g, ' ').matchAll(/^DKIM-Signature:\s*(.*)$/gim)].map((m) => ({
    d: /\bd=([^;\s]+)/.exec(m[1] ?? '')?.[1] ?? null,
    s: /\bs=([^;\s]+)/.exec(m[1] ?? '')?.[1] ?? null,
  }));
}

async function signedWith(): Promise<string | null> {
  const subject = `dkim-browser ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const r = await submit(SENDER, passwordOf(SENDER), TO, subject);
  expect(r.accepted, r.reply).toBe(true);
  const m = await waitForMail(TO, (x) => x.subject === subject);
  return signatures(m.headers).find((x) => x.d === DOMAIN)?.s ?? null;
}

test('DKIM: create a new key → switch refused while it is not in DNS → published → switch → the next mail is signed with the new selector', async ({ page }) => {
  const before = ok(await callWorker('dkim.get', serverAdmin, { domain: DOMAIN }));
  expect(before.active, 'theta.test has an active key').toBeTruthy();
  if (before.pending) ok(await callWorker('dkim.discardPending', serverAdmin, { domain: DOMAIN }));
  const oldSelector = before.active!.selector;
  expect(await signedWith(), 'signed with the current key before').toBe(oldSelector);

  await adminSignIn(page, 'root@ops.test');
  await page.goto(`/admin/domains/${DOMAIN}/dkim`);
  await expect(page.getByTestId('dkim-active')).toContainText(oldSelector);
  await expect(page.getByTestId('dkim-no-pending')).toBeVisible();
  await page.getByTestId('dkim-create-submit').click();
  await expect(page.getByTestId('flash-dkim-created')).toBeVisible();
  const pending = ok(await callWorker('dkim.get', serverAdmin, { domain: DOMAIN })).pending!;
  expect(pending.selector).not.toBe(oldSelector);
  await expect(page.getByTestId('dkim-pending')).toContainText(pending.selector);
  await expect(page.getByTestId('dkim-oneline-pending')).toContainText(pending.dnsValue.slice(0, 40));
  expect(await signedWith(), 'a pending key signs nothing').toBe(oldSelector);

  // not in DNS yet: refused, nothing switched
  await setZone(DOMAIN, {
    '@': { MX: [{ priority: 10, host: 'mx1.example.test' }], TXT: [SPF_SUGGESTION] },
    [`${oldSelector}._domainkey`]: { TXT: [before.active!.dnsValue] },
  });
  await page.getByTestId('dkim-switch-submit').click();
  await expect(page.getByTestId('switch-refused')).toBeVisible();
  expect(ok(await callWorker('dkim.get', serverAdmin, { domain: DOMAIN })).active?.selector).toBe(oldSelector);

  // published: the switch goes through
  await setZone(DOMAIN, {
    '@': { MX: [{ priority: 10, host: 'mx1.example.test' }], TXT: [SPF_SUGGESTION] },
    [`${oldSelector}._domainkey`]: { TXT: [before.active!.dnsValue] },
    [`${pending.selector}._domainkey`]: { TXT: [pending.dnsValue] },
  });
  await page.goto(`/admin/domains/${DOMAIN}/dkim`);
  await page.getByTestId('dkim-switch-submit').click();
  await expect(page.getByTestId('flash-switched')).toBeVisible();
  await expect(page.getByTestId('dkim-active')).toContainText(pending.selector);
  await expect(page.getByTestId(`dkim-retired-${oldSelector}`)).toBeVisible();
  expect(await signedWith(), 'signed with the new selector after the switch').toBe(pending.selector);
});
