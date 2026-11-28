/**
 * Shared steps of the browser flows: sign-in through the stand-in's page, a fresh mailbox,
 * screenshots, and the mail proofs. Everything a test reads back as proof comes from the
 * mailserver (IMAP, the Maildir), not from the portal's own pages.
 */
import { expect, test as base, type Page, type TestInfo } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { ENV } from '../lib/env.js';
import { freshLocal } from '../lib/fixtures.js';
import { deliver, readMailbox, waitForMail } from '../lib/probes.js';
import { recordSecret } from '../lib/secrets.js';
import { signInAs, type Session } from '../lib/signin.js';
import { has } from '../lib/portal.js';
import { applied, callWorker, ok, serverAdmin } from '../lib/worker.js';

export const SHOTS = path.join(ENV.resultsDir, 'screenshots');
export const PORTAL = new URL(ENV.portalUrl).origin;
const SIGNIN = new URL(ENV.signinPublicUrl).origin;

export function langOf(info: TestInfo): 'de' | 'en' {
  return info.project.name.startsWith('en') ? 'en' : 'de';
}

/** The admin sign-in a person does: start page → stand-in → pick the person → back on the portal. */
export async function adminSignIn(page: Page, email: string): Promise<void> {
  await page.goto('/');
  await page.getByTestId('start-admin-login').click();
  await page.waitForURL((u) => u.origin === SIGNIN, { timeout: 30_000 });
  await page.locator(`a[data-email="${email}"]`).click();
  await page.waitForURL((u) => u.origin === PORTAL, { timeout: 30_000 });
}

export async function mailboxLogin(page: Page, address: string, password: string): Promise<void> {
  await page.goto('/mailbox/login');
  await page.getByTestId('mailbox-login-address').fill(address);
  await page.getByTestId('mailbox-login-password').fill(password);
  await page.getByTestId('mailbox-login-submit').click();
  await expect(page.getByTestId('mailbox-signed-in')).toBeVisible();
}

export interface Box {
  address: string;
  password: string;
}

/** A new mailbox created at the worker (the flows under test are elsewhere). */
export async function freshMailbox(domain: string, prefix = 'br'): Promise<Box> {
  const local = freshLocal(prefix);
  const box = { address: `${local}@${domain}`, password: `Dummy-${local}-0001` };
  recordSecret(box.password);
  ok(await callWorker('mailbox.create', serverAdmin, box));
  await applied();
  return box;
}

export function newPassword(): string {
  const pw = `Browser-${freshLocal('pw')}-01`;
  recordSecret(pw);
  return pw;
}

let rootSession: Session | null = null;
/** root over plain HTTP, for preparing state the flow itself does not cover. */
export async function rootHttp(): Promise<Session> {
  rootSession ??= await signInAs('root@ops.test');
  return rootSession;
}

export function detailPath(address: string): string {
  return `/admin/domains/${address.split('@')[1]}/mailboxes/${encodeURIComponent(address)}`;
}

export async function setRecoveryByRoot(address: string, recovery: string): Promise<void> {
  const root = await rootHttp();
  const r = await root.post(`${detailPath(address)}/recovery`, { address: recovery }, { csrfPage: detailPath(address) });
  if (!has(r.body, 'flash-recovery-set')) throw new Error(`setting the recovery address of ${address}: status ${r.status}`);
}

/** Fills the two password fields inside `scope` (a page or a form locator). */
export async function fillPassword(scope: Page | ReturnType<Page['locator']>, pw: string): Promise<void> {
  await scope.getByTestId('password-new').fill(pw);
  await scope.getByTestId('password-again').fill(pw);
}

/** Full-page PNG at 1280 px, and at 360 px too when `mobile`. */
export async function shot(page: Page, name: string, opts: { mobile?: boolean } = {}): Promise<void> {
  fs.mkdirSync(SHOTS, { recursive: true });
  const before = page.viewportSize();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: path.join(SHOTS, `${name}-1280.png`), fullPage: true });
  if (opts.mobile) {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.screenshot({ path: path.join(SHOTS, `${name}-360.png`), fullPage: true });
    // soft: the remaining screenshots are still taken, the test fails at its end
    const o = await sideScroll(page);
    expect.soft(o.scrollWidth, `${name} at 360 px scrolls sideways; widest: ${o.wide.join(', ')}`).toBeLessThanOrEqual(o.clientWidth);
  }
  if (before) await page.setViewportSize(before);
}

/* ------------------------------------------------------------------ narrow screens */

/** The DOM the check below needs (the tests compile without the DOM library). */
interface El {
  tagName: string;
  className: unknown;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { right: number };
  contains(other: El): boolean;
}
interface Doc {
  documentElement: { scrollWidth: number; clientWidth: number };
  querySelectorAll(selector: string): Iterable<El>;
}

export interface SideScroll {
  scrollWidth: number;
  clientWidth: number;
  /** Up to five innermost elements that reach past the right edge, as `tag[testid]` or `tag.class`. */
  wide: string[];
}

/** `document.documentElement.scrollWidth` against `clientWidth`, and who sticks out. */
export async function sideScroll(page: Page): Promise<SideScroll> {
  return page.evaluate(() => {
    const doc = (globalThis as unknown as { document: Doc }).document;
    const cw = doc.documentElement.clientWidth;
    const over = Array.from(doc.querySelectorAll('body *')).filter((e) => e.getBoundingClientRect().right > cw + 1);
    const inner = over.filter((e) => !over.some((o) => o !== e && e.contains(o)));
    const name = (e: El) => {
      const id = e.getAttribute('data-testid');
      const cls = typeof e.className === 'string' && e.className ? `.${e.className.trim().split(/\s+/).join('.')}` : '';
      return `${e.tagName.toLowerCase()}${id ? `[${id}]` : cls}`;
    };
    return { scrollWidth: doc.documentElement.scrollWidth, clientWidth: cw, wide: inner.slice(0, 5).map(name) };
  });
}

export function isNarrow(page: Page): boolean {
  return (page.viewportSize()?.width ?? 1280) <= 400;
}

export async function assertNoSideScroll(page: Page, where: string): Promise<void> {
  const o = await sideScroll(page);
  expect(o.scrollWidth, `${where} at ${o.clientWidth} px scrolls sideways; widest: ${o.wide.join(', ')}`).toBeLessThanOrEqual(o.clientWidth);
}

/** A portal path for a message: long tokens in it (reset, confirmation links) shortened. */
function shownPath(url: string): string {
  return url.replace(PORTAL, '').replace(/[A-Za-z0-9_-]{20,}/g, '…');
}

/**
 * `test` for every spec: every portal page that loads while the viewport is at most 400 px
 * wide (project `de-360`, or a test that narrows the window) is checked for sideways
 * scrolling; the test fails at its end with the list of such pages.
 */
export const test = base.extend<{ narrowPagesDoNotScrollSideways: void }>({
  narrowPagesDoNotScrollSideways: [
    async ({ page }, use) => {
      const checks: Array<Promise<string | null>> = [];
      page.on('load', (p) => {
        if (!isNarrow(p) || !p.url().startsWith(PORTAL)) return;
        const where = shownPath(p.url());
        checks.push(
          sideScroll(p).then(
            (o) => (o.scrollWidth > o.clientWidth ? `${where}: ${o.scrollWidth} > ${o.clientWidth} px (widest: ${o.wide.join(', ')})` : null),
            () => null, // the page went on before the check ran
          ),
        );
      });
      await use();
      const wrong = (await Promise.all(checks)).filter((x): x is string => x !== null);
      expect(wrong, 'portal pages at 360 px that scroll sideways').toEqual([]);
    },
    { auto: true },
  ],
});

/* ------------------------------------------------------------------ a long address */

/**
 * A send-only mailbox with a realistic long address (local part of 40 characters) in
 * kappa.test (catch-all → first@kappa.test). Made once per stack; the mailbox list test and
 * the screenshot of the catch-all list both show it.
 */
export const LONG_SENDONLY = 'rechnungseingang.niederlassung-wien-2026@kappa.test';

export async function ensureLongSendOnly(): Promise<string> {
  const got = await callWorker('mailbox.get', serverAdmin, { address: LONG_SENDONLY });
  if (!got.ok) {
    const info = ok(await callWorker('mailbox.create', serverAdmin, { address: LONG_SENDONLY, password: newPassword() }));
    expect(info.redirectedTo, 'created under the catch-all, so send-only').toEqual(['first@kappa.test']);
    await applied();
  }
  return LONG_SENDONLY;
}

/* ------------------------------------------------------------------ mail proofs */

const subjectFor = (what: string) => `${what} ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

/**
 * Delivers a message to `to` from outside (port 25) and returns where it landed: waits for
 * it in `expectAt` and then checks that none of `notAt` got it.
 */
export async function deliverAndFind(to: string, expectAt: string, notAt: string[] = []): Promise<void> {
  const subject = subjectFor('f5-proof');
  const r = await deliver('someone@outside.test', to, subject);
  expect(r.accepted, r.reply).toBe(true);
  await waitForMail(expectAt, (m) => m.subject === subject, 60_000);
  for (const other of notAt) {
    const there = (await readMailbox(other)).some((m) => m.subject === subject);
    expect(there, `the mail to ${to} also landed in ${other}`).toBe(false);
  }
}
