/**
 * Busy forms (portal 0.1.1, public/app.js): on a real server "create mailbox" took almost 5 s at the
 * worker and a second click sent a second POST, whose CONFLICT the browser then showed.
 * Proven here on the real create form:
 * - after one click the form is busy: buttons locked, spinner on the pressed one, nothing
 *   moves, the status line says so, reduced motion stops the spinner; pageshow from the
 *   back/forward cache releases it;
 * - a second click and Enter in two fields send no second POST while the first one runs
 *   (the browser's own request count); the first POST is held at the browser (page.route)
 *   until then, however fast the stack is;
 * - a value that only the pressed button carries still reaches the server;
 * - after going back in history the form works again and sends exactly one more POST.
 */
import { expect, type Page, type Request, type Route } from '@playwright/test';
import { freshLocal } from '../../lib/fixtures.js';
import { applied, callWorker, ok, serverAdmin } from '../../lib/worker.js';
import { adminSignIn, fillPassword, langOf, newPassword, test } from '../helpers.js';

const DOMAIN = 'gamma.test';
const LIST = `/admin/domains/${DOMAIN}/mailboxes`;

// Playwright starts Chromium with --disable-back-forward-cache; this file wants the cache as
// a person's browser has it (whether a page goes into it is then up to the browser).
test.use({ launchOptions: { ignoreDefaultArgs: ['--disable-back-forward-cache'] } });

/* ------------------------------------------------------------------ reading the page */

/** The DOM bits the checks read (the tests compile without the DOM library). */
interface El {
  getAttribute(name: string): string | null;
  classList: { contains(c: string): boolean };
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
  textContent: string | null;
}
interface Dom {
  document: { querySelector(s: string): El };
  getComputedStyle(e: El, pseudo: string): { content: string; animationName: string; position: string };
}

/** The create form as the person sees it, read in one go (runs in the page). */
function readForm() {
  const g = globalThis as unknown as Dom;
  const form = g.document.querySelector('[data-testid="create-form"]');
  const button = g.document.querySelector('[data-testid="create-submit"]');
  const s = g.getComputedStyle(button, '::after');
  const box = (e: El) => {
    const r = e.getBoundingClientRect();
    return [r.x, r.y, r.width, r.height] as [number, number, number, number];
  };
  return {
    busy: form.getAttribute('aria-busy'),
    locked: button.getAttribute('aria-disabled'),
    isBusy: button.classList.contains('is-busy'),
    spinner: { content: s.content, animation: s.animationName, position: s.position },
    button: box(button),
    form: box(form),
    status: g.document.querySelector('[data-testid="busy-status"]').textContent ?? '',
  };
}
/* ------------------------------------------------------------------ helpers */

type Listener = (e: { preventDefault(): void }) => void;
interface Win {
  keepPage: Listener;
  addEventListener(type: string, f: Listener): void;
  removeEventListener(type: string, f: Listener): void;
  dispatchEvent(e: unknown): boolean;
  PageTransitionEvent: new (type: string, init: { persisted: boolean }) => unknown;
}

function postsTo(page: Page, path: string): Request[] {
  const seen: Request[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === path) seen.push(r);
  });
  return seen;
}

async function fillCreate(page: Page, local: string): Promise<void> {
  const form = page.getByTestId('create-form');
  await page.getByTestId('create-local').fill(local);
  await form.getByTestId('mode-password').check();
  await fillPassword(form, newPassword());
}

/** Holds every POST to `path` at the browser until `release()`; `then` decides what follows. */
async function holdPosts(page: Page, path: string, then: (route: Route) => Promise<void>) {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let arrived!: () => void;
  const first = new Promise<void>((r) => (arrived = r));
  await page.route(`**${path}`, async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    arrived();
    await held;
    await then(route).catch(() => undefined); // a POST the browser itself dropped meanwhile
  });
  return { first, release };
}

/** Centres of the button and the two fields, for raw mouse input (the form centred in view). */
async function targets(page: Page) {
  await page.getByTestId('create-form').evaluate((f: { scrollIntoView(o: { block: string }): void }) => f.scrollIntoView({ block: 'center' }));
  const height = page.viewportSize()?.height ?? 0;
  const centre = async (testid: string) => {
    const b = await page.getByTestId(testid).boundingBox();
    if (!b) throw new Error(`${testid} has no box`);
    const c = [b.x + b.width / 2, b.y + b.height / 2] as const;
    expect(c[1] > 0 && c[1] < height, `${testid} is in view for a raw click`).toBe(true);
    return c;
  };
  return { button: await centre('create-submit'), local: await centre('create-local'), password: await centre('password-new') };
}

/**
 * A second click, then Enter in two fields, while the first POST is held. Playwright's own
 * calls (locators, evaluate) and every DevTools command to the page wait while a navigation
 * is held; mouse and keyboard input go through, as a person's would.
 */
async function hammer(page: Page, t: Awaited<ReturnType<typeof targets>>): Promise<void> {
  await page.mouse.click(...t.button);
  await page.mouse.click(...t.local);
  await page.keyboard.press('Enter');
  await page.mouse.click(...t.password);
  await page.keyboard.press('Enter');
  await new Promise((r) => setTimeout(r, 1500));
}

/* ------------------------------------------------------------------ the tests */

test('one click locks the form (spinner, status, no layout shift); a second click and Enter send nothing; the pressed button’s value arrives', async ({ page }, info) => {
  await adminSignIn(page, 'root@ops.test');
  await page.goto(LIST);
  const posts = postsTo(page, LIST);
  const local = freshLocal('busy');
  await fillCreate(page, local);
  const form = page.getByTestId('create-form');
  const submit = page.getByTestId('create-submit');
  await submit.scrollIntoViewIfNeeded(); // the clicks below scroll nothing, so the boxes compare

  // `local` travels only as the pressed button's name/value: the field gives up its name, so
  // the mailbox can only be created if the submitter is part of the form data
  await form.evaluate((f: { querySelector(s: string): { name: string; value: string } }, l: string) => {
    f.querySelector('[data-testid="create-local"]').name = 'local-not-sent';
    const b = f.querySelector('[data-testid="create-submit"]');
    b.name = 'local';
    b.value = l;
  }, local);

  // 1. The look of the busy state. A click that app.js locks, while a listener of the test
  //    (on window, so it runs after app.js) keeps this one submit from leaving the page.
  const idle = await page.evaluate(readForm);
  expect(idle).toMatchObject({ busy: null, locked: null, isBusy: false, spinner: { content: 'none' }, status: '' });
  await page.evaluate(() => {
    const w = globalThis as unknown as Win;
    w.keepPage = (e) => e.preventDefault();
    w.addEventListener('submit', w.keepPage);
  });
  await submit.click();
  const busy = await page.evaluate(readForm);
  expect(busy, 'busy: form and buttons locked, spinner on the pressed button, status line').toMatchObject({
    busy: 'true',
    locked: 'true',
    isBusy: true,
    spinner: { content: '""', animation: 'busy-spin', position: 'absolute' },
    status: langOf(info) === 'en' ? 'Sending …' : 'Wird gesendet …',
  });
  await expect(submit).toBeDisabled(); // Playwright counts aria-disabled as disabled
  expect({ button: busy.button, form: busy.form }, 'no layout shift').toEqual({ button: idle.button, form: idle.form });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect((await page.evaluate(readForm)).spinner.animation, 'reduced motion: the spinner stands still').toBe('none');
  await page.emulateMedia({ reducedMotion: null });
  // the event a browser fires when it restores the page from the back/forward cache
  await page.evaluate(() => {
    const w = globalThis as unknown as Win;
    w.removeEventListener('submit', w.keepPage);
    w.dispatchEvent(new w.PageTransitionEvent('pageshow', { persisted: true }));
  });
  expect(await page.evaluate(readForm), 'pageshow (persisted) releases the form').toMatchObject({ busy: null, locked: null, isBusy: false, status: '' });
  expect(posts.length, 'nothing sent so far').toBe(0);

  // 2. The real submit, held at the browser; a second click and Enter in two fields meanwhile
  const t = await targets(page);
  const { first, release } = await holdPosts(page, LIST, (route) => route.continue());
  await page.mouse.click(...t.button);
  await first;
  await hammer(page, t);
  expect(posts.length, 'POSTs after a second click and Enter in two fields, while the first one runs').toBe(1);

  release();
  await expect(page.getByTestId('flash-created')).toBeVisible();
  await page.unroute(`**${LIST}`);
  expect(posts.length, 'POSTs in all').toBe(1);
  const sent = new URLSearchParams(posts[0]!.postData() ?? '');
  expect(sent.get('local'), 'the pressed button’s value is in the form data').toBe(local);
  expect(sent.get('local-not-sent'), 'the field went under its other name').toBe(local);
  await applied();
  ok(await callWorker('mailbox.get', serverAdmin, { address: `${local}@${DOMAIN}` }));
});

test('control: the same clicks without app.js send several POSTs (what happened on a real server), so the count above can see them', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  // with or without the version query (0.3.0 loads /assets/app.js?v=0.3.0; a glob is matched
  // against the whole URL, so '**/assets/app.js' would no longer block it)
  await page.route(/\/assets\/app\.js(\?[^#]*)?$/, (route) => route.abort());
  await page.goto(LIST);
  const posts = postsTo(page, LIST);
  await fillCreate(page, freshLocal('busy'));
  const t = await targets(page);
  // answered by the browser itself: nothing of this reaches the portal
  const { first, release } = await holdPosts(page, LIST, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p data-testid="control-answer">held</p>' }));
  await page.mouse.click(...t.button);
  await first;
  await hammer(page, t);
  expect(posts.length, 'POSTs without app.js').toBeGreaterThan(1);
  release();
  await expect(page.getByTestId('control-answer')).toBeVisible();
});

test('back in history after a submit: the form is usable again and sends exactly one more POST', async ({ page }) => {
  await adminSignIn(page, 'root@ops.test');
  await page.goto(LIST);
  const posts = postsTo(page, LIST);
  const first = freshLocal('busy');
  await fillCreate(page, first);
  await page.getByTestId('create-submit').click();
  await expect(page.getByTestId('flash-created')).toBeVisible();

  // The page left behind is the busy one. Whether Chromium keeps it in the back/forward
  // cache (then pageshow releases it) or loads it again, the form must work.
  await page.goBack();
  const form = page.getByTestId('create-form');
  const submit = page.getByTestId('create-submit');
  await expect(form).toBeVisible();
  await expect(form).not.toHaveAttribute('aria-busy', 'true');
  await expect(submit).toBeEnabled();
  await expect(submit).not.toHaveClass(/\bis-busy\b/);
  await expect(page.getByTestId('busy-status')).toHaveText('');

  const second = freshLocal('busy');
  await fillCreate(page, second);
  await submit.click();
  await expect(page.getByTestId('flash-created')).toBeVisible();
  expect(posts.length, 'one POST per submit').toBe(2);
  await applied();
  for (const l of [first, second]) ok(await callWorker('mailbox.get', serverAdmin, { address: `${l}@${DOMAIN}` }));
});
