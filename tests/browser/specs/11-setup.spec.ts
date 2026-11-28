/**
 * /setup in the browser: the page at 1280 px and 360 px without
 * sideways scrolling and with the Apple form reachable by keyboard alone; a profile download
 * for an address of alpha.test (signed by the stack's certificate, as /setup says) and the
 * neutral refusal for a domain that is not on this server; autoconfig fetched under a
 * domain's autoconfig name (autoconfig.alpha.test, through the edge, real TLS).
 */
import { expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import { ENV } from '../../lib/env.js';
import { plistOf } from '../../lib/setup.js';
import { assertNoSideScroll, langOf, test } from '../helpers.js';

const ADDRESS = 'carl@alpha.test';
const SIGNER = ENV.mailserverTlsName;

/** The data-testid of the element that has the keyboard focus (or its tag). */
async function focused(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = (globalThis as unknown as { document: { activeElement: { getAttribute(n: string): string | null; tagName: string } | null } }).document.activeElement;
    return el ? (el.getAttribute('data-testid') ?? el.tagName.toLowerCase()) : 'none';
  });
}

/** Tab from the top of the page until `testid` has the focus; the testids passed on the way. */
async function tabTo(page: Page, testid: string, max = 60): Promise<string[]> {
  const seen: string[] = [];
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const f = await focused(page);
    seen.push(f);
    if (f === testid) return seen;
  }
  throw new Error(`${testid} not reached by ${max} Tab presses; focus went ${seen.join(' → ')}`);
}

for (const width of [1280, 360]) {
  test(`/setup at ${width} px: no sideways scrolling; the Apple form is reached and sent by keyboard alone, and the profile downloads`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 360 ? 780 : 900 });
    await page.goto('/setup');
    await expect(page.getByTestId('setup-apple-form')).toBeVisible();
    await assertNoSideScroll(page, '/setup');
    for (const id of ['setup-imap', 'setup-smtp', 'setup-pop3', 'setup-sieve', 'setup-webmail', 'setup-forgot']) await expect(page.getByTestId(id), id).toBeVisible();
    // "empfohlen" only where a service lists more than one entry (IMAP and SMTP here, not POP3 or ManageSieve)
    await expect(page.getByTestId('setup-imap-recommended')).toBeVisible();
    await expect(page.getByTestId('setup-smtp-recommended')).toBeVisible();
    await expect(page.getByTestId('setup-pop3-recommended')).toHaveCount(0);
    await expect(page.getByTestId('setup-sieve-recommended')).toHaveCount(0);

    // keyboard only: from the top of the freshly loaded page to the address field, then name, then the button
    await tabTo(page, 'setup-apple-address');
    await page.keyboard.type(ADDRESS);
    await page.keyboard.press('Tab');
    expect(await focused(page)).toBe('setup-apple-name');
    await page.keyboard.type('Carl Beispiel');
    await page.keyboard.press('Tab');
    expect(await focused(page)).toBe('setup-apple-submit');
    const [download] = await Promise.all([page.waitForEvent('download'), page.keyboard.press('Enter')]);
    expect(download.suggestedFilename()).toBe(`${ADDRESS}.mobileconfig`);
    const bytes = fs.readFileSync((await download.path())!);
    expect(bytes[0], 'signed (DER)').toBe(0x30);
    const plist = plistOf(bytes);
    expect(plist, 'a profile inside').not.toBeNull();
    expect(plist).toContain(`<string>${ADDRESS}</string>`);
    expect(plist).toContain('<string>Carl Beispiel</string>');
    // the page stays where it was
    await expect(page.getByTestId('setup-apple-form')).toBeVisible();
    await assertNoSideScroll(page, '/setup after the download');
  });
}

test('/setup names the signer the worker reports; a profile for a domain not on this server: no download, the neutral refusal, the address kept in the field', async ({ page }, info) => {
  await page.goto('/setup');
  const signed = page.getByTestId('setup-apple-signed');
  await expect(signed).toBeVisible();
  await expect(signed).toContainText(SIGNER);
  await expect(page.getByTestId('setup-apple-unsigned')).toHaveCount(0);

  let downloads = 0;
  page.on('download', () => downloads++);
  await page.getByTestId('setup-apple-address').fill('carl@not-hosted.test');
  await page.getByTestId('setup-apple-submit').click();
  const refused = page.getByTestId('setup-apple-refused');
  await expect(refused).toBeVisible();
  await expect(refused).toContainText(langOf(info) === 'de' ? 'kein Profil' : 'no profile');
  await expect(page.getByTestId('setup-apple-address')).toHaveValue('carl@not-hosted.test');
  await page.waitForTimeout(1500);
  expect(downloads, 'a download for a foreign domain').toBe(0);
});

test('the start page leads to /setup and straight to the Apple form', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('start-setup')).toBeVisible();
  await page.getByTestId('start-setup-apple').click();
  await page.waitForURL(/\/setup#apple$/);
  await expect(page.getByTestId('setup-apple-form')).toBeInViewport();
});

test(`autoconfig under ${ENV.autoconfigHost} (a domain's CNAME to the portal): the settings of alpha.test; the portal's own pages are not there`, async ({ page }) => {
  const base = `https://${ENV.autoconfigHost}`;
  for (const path of ['/mail/config-v1.1.xml', '/.well-known/autoconfig/mail/config-v1.1.xml', `/mail/config-v1.1.xml?emailaddress=${encodeURIComponent(ADDRESS)}`]) {
    const r = await page.goto(base + path);
    expect(r?.status(), path).toBe(200);
    expect(r?.headers()['content-type'] ?? '', path).toMatch(/^text\/xml/);
    const xml = (await r?.text()) ?? '';
    expect(xml, path).toContain('<domain>alpha.test</domain>');
    expect(xml, path).toContain(`<hostname>${SIGNER}</hostname>`);
    expect(xml, path).toContain('<username>%EMAILADDRESS%</username>');
  }
  for (const path of ['/', '/setup', '/admin']) {
    const r = await page.goto(base + path);
    expect(r?.status(), path).toBe(404);
    expect(await r?.text(), path).toBe('404');
  }
  expect((await page.context().cookies(base)).length, `cookies for ${ENV.autoconfigHost}`).toBe(0);
});
