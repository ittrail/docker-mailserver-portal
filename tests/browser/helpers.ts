/**
 * Shared steps of the browser flows: sign-in through the stand-in's page, a fresh mailbox,
 * screenshots, and the mail proofs. Everything a test reads back as proof comes from the
 * mailserver (IMAP, the Maildir), not from the portal's own pages.
 */
import { expect, test as base, type Locator, type Page, type TestInfo } from '@playwright/test';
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

/**
 * The admin sign-in a person does: start page → stand-in → pick the person → back on the
 * portal. `portal` is the origin of another instance in front of the same stand-in
 * (portal-ro); the default is the main portal.
 */
export async function adminSignIn(page: Page, email: string, portal: string = PORTAL): Promise<void> {
  await page.goto(`${portal}/`);
  await page.getByTestId('start-admin-login').click();
  await page.waitForURL((u) => u.origin === SIGNIN, { timeout: 30_000 });
  await page.locator(`a[data-email="${email}"]`).click();
  await page.waitForURL((u) => u.origin === portal, { timeout: 30_000 });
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
  return namedMailbox(`${freshLocal(prefix)}@${domain}`);
}

/** The same with a given address, for the pictures (`PICTURE`). The address must be free. */
export async function namedMailbox(address: string): Promise<Box> {
  const box = { address, password: `Dummy-${address.split('@')[0]}-0001` };
  recordSecret(box.password);
  ok(await callWorker('mailbox.create', serverAdmin, box));
  await applied();
  return box;
}

/* ------------------------------------------------------------------ names in the pictures */

/**
 * What the picture tests create themselves (99-screenshots and the picture steps of 13-v03),
 * under names a reader takes for an example: a first name for a mailbox, a small workshop
 * for the domain. Fixed, so a picture looks the same in every run. The mailboxes differ in
 * the two languages, because the projects "de" and "en" run one after the other on one
 * stack and each creates its own. tests/run.sh starts every run from fresh volumes; on a
 * kept stack a second run finds the mailboxes taken and fails when it creates them. The
 * long address of pictures 08 and 09 is `LONG_SENDONLY` below, one for both languages.
 *
 * Kept true by hand:
 * - No address here ends with another address of its domain, seeded ones (stack/seed)
 *   included, and none is the end of another: the mailserver finds accounts, alias logins
 *   and quota lines by an unanchored search (docs/dms-notes.md F11, F16), and tests rely on
 *   which addresses form such a pair.
 * - `PICTURE_DOMAIN` contains `PICTURE_DOMAIN_FILTER`, and so do four seeded domains.
 */
export const PICTURE = {
  en: {
    /** 03, the form behind a reset link */
    reset: 'oscar@gamma.test',
    /** 04, the mailbox owner's page (and a row of 21) */
    owner: 'sophie@alpha.test',
    /** v03-quota-*, the title of the mailbox page */
    quota: 'olivia@gamma.test',
    /** v03-release-dialog */
    release: 'henry@gamma.test',
    /** v03-owner-usage */
    usage: 'grace@gamma.test',
    /** 09, typed into the form for a new mailbox */
    newLocal: 'new',
    /** 15, the note of a permanent exception */
    ignoreNote: 'Office router (test)',
  },
  de: {
    reset: 'paula@gamma.test',
    owner: 'clara@alpha.test',
    quota: 'jonas@gamma.test',
    release: 'marie@gamma.test',
    usage: 'felix@gamma.test',
    newLocal: 'neu',
    ignoreNote: 'Büro-Router (Test)',
  },
} as const;

/**
 * The domain of pictures 06, 07, 12 and 13. One for both languages: the project that comes
 * first adds it, the other finds it. A second one would be a row of the other language in
 * the domain list of picture 07.
 */
export const PICTURE_DOMAIN = 'metal-workshop.test';

/**
 * Picture 07 is the domain list with this in its filter "name contains". It leaves
 * `PICTURE_DOMAIN` and beta.test, eta.test, theta.test and zeta.test. The domains other
 * specs added before have random names (a letter prefix, then 14 letters and digits), which
 * hold these three letters in about one run of a thousand.
 */
export const PICTURE_DOMAIN_FILTER = 'eta';

/** The names for the language of the running project. */
export function pictureNames(): (typeof PICTURE)['de' | 'en'] {
  return PICTURE[langOf(base.info())];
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

/** Width and height of a PNG file, from its header. */
function pngSize(file: string): { width: number; height: number } {
  const head = fs.readFileSync(file).subarray(16, 24);
  return { width: head.readUInt32BE(0), height: head.readUInt32BE(4) };
}

/** Moves the window over the page at once, without animation, and returns where it was. */
async function scrollWindow(page: Page, to: { x: number; y: number }): Promise<{ x: number; y: number }> {
  return page.evaluate((t) => {
    const w = globalThis as unknown as { scrollX: number; scrollY: number; scrollTo(o: { left: number; top: number; behavior: string }): void };
    const was = { x: w.scrollX, y: w.scrollY };
    w.scrollTo({ left: t.x, top: t.y, behavior: 'instant' });
    return was;
  }, to);
}

/** The window of every 1280 px picture; `<name>-<lang>-1280-top.png` has exactly this size. */
const WIDE = { width: 1280, height: 900 };

/**
 * PNG `<name>-<lang>-1280.png`, and `<name>-<lang>-360.png` too when `mobile`: the full page,
 * or with `only` just that part of it with a margin of 16 px around. Every full page at
 * 1280 px also leaves `<name>-<lang>-1280-top.png`: the window at the top of the page, 1280
 * by 900 px, for places where pictures of one size stand side by side. `lang` is the
 * language of the running project, and the page must say it is in that language: a German
 * page under an English name would be a wrong picture.
 */
export async function shot(page: Page, name: string, opts: { mobile?: boolean; only?: Locator } = {}): Promise<void> {
  const lang = langOf(base.info());
  await expect(page.locator('html'), `${name}: the page is not in the language of the project (${lang})`).toHaveAttribute('lang', lang);
  fs.mkdirSync(SHOTS, { recursive: true });
  const take = async (width: number): Promise<void> => {
    const file = path.join(SHOTS, `${name}-${lang}-${width}.png`);
    if (!opts.only) {
      await page.screenshot({ path: file, fullPage: true });
      return;
    }
    // with fullPage the clip counts from the top of the document and is cut at its edges
    const at = await opts.only.evaluate((e) => {
      const r = (e as unknown as { getBoundingClientRect(): { x: number; y: number; width: number; height: number } }).getBoundingClientRect();
      const w = globalThis as unknown as { scrollX: number; scrollY: number };
      return { x: r.x + w.scrollX, y: r.y + w.scrollY, width: r.width, height: r.height };
    });
    const m = 16;
    const x = Math.max(0, at.x - m);
    const y = Math.max(0, at.y - m);
    await page.screenshot({ path: file, fullPage: true, clip: { x, y, width: at.x + at.width + m - x, height: at.y + at.height + m - y } });
  };
  const before = page.viewportSize();
  await page.setViewportSize(WIDE);
  await take(1280);
  if (!opts.only) {
    const top = path.join(SHOTS, `${name}-${lang}-1280-top.png`);
    const was = await scrollWindow(page, { x: 0, y: 0 });
    await page.screenshot({ path: top });
    await scrollWindow(page, was); // a test goes on where it was
    expect(pngSize(top), `${name}: the picture of the top of the page`).toEqual(WIDE);
  }
  if (opts.mobile) {
    await page.setViewportSize({ width: 360, height: 780 });
    await take(360);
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
 * the screenshot of the catch-all list both show it, in both languages: an English name,
 * because the English pictures are the ones the documentation shows.
 */
export const LONG_SENDONLY = 'accounts-payable.branch-office-york-2026@kappa.test';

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
