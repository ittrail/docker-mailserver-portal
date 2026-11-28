/**
 * Forms lock while their request runs. The lock itself lives in /assets/app.js
 * (public/app.js) and is proven in a real browser (tests/browser/specs/10-busy-forms.spec.ts).
 * These tests keep its frame in place: the script on every HTML page exactly once, the CSP
 * as it was, the status line that announces the busy state in both languages, the spinner
 * rules, and the script's own fallback.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { startApp, samplePath, manifest, type Client, type TestApp } from '../helpers.js';
import { seedPassword } from '../fake-worker.js';
import * as admins from '../../src/db/admins.js';
import { WORKER_TIMEOUT_MS } from '../../src/worker/client.js';
import { PORTAL_VERSION } from '../../src/version.js';

const PUBLIC = path.resolve(__dirname, '../../../public');
// the URL carries the version, so an update arrives without a hard reload
const SCRIPT_TAG = `<script src="/assets/app.js?v=${PORTAL_VERSION}" defer></script>`;

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

function count(body: string, needle: string | RegExp): number {
  return typeof needle === 'string' ? body.split(needle).length - 1 : [...body.matchAll(needle)].length;
}

/** What is wrong with one HTML page, or null. */
function pageProblem(body: string, lang: 'de' | 'en'): string | null {
  if (count(body, /<script\b/g) !== 1) return `${count(body, /<script\b/g)} script tags`;
  if (count(body, SCRIPT_TAG) !== 1) return 'not the app.js tag';
  const status = [...body.matchAll(/<p id="busy-status"[^>]*><\/p>/g)].map((m) => m[0]);
  if (status.length !== 1) return `${status.length} busy status lines`;
  const text = lang === 'de' ? 'Wird gesendet …' : 'Sending …';
  if (!status[0]!.includes(`data-busy-text="${text}"`) || !status[0]!.includes('role="status"') || !status[0]!.includes('data-testid="busy-status"')) {
    return `busy status line ${status[0]}`;
  }
  return null;
}

test('every HTML page the portal answers (every route, every kind of visitor, GET and POST) carries app.js exactly once and the busy status line', async () => {
  const a = await startApp();
  apps.push(a);
  const now = a.clock.now();
  admins.addServerAdmin(a.deps.db, 'root@ops.test', 'test', now);
  admins.addDomainAdmin(a.deps.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', now);

  const mailbox = a.client();
  const login = await mailbox.submit('/mailbox/login', '/mailbox/login', { address: 'carl@alpha.test', password: seedPassword('carl@alpha.test') });
  assert.equal(login.status, 303, 'mailbox signed in');
  const callers: Array<{ name: string; client: Client; csrf: string | null }> = [
    { name: 'no session', client: a.client(), csrf: null },
    { name: 'mailbox', client: mailbox, csrf: await mailbox.csrf('/mailbox') },
    { name: 'domain admin', client: await a.signIn('anna@alpha.test'), csrf: null },
    { name: 'server admin', client: await a.signIn('root@ops.test'), csrf: null },
  ];
  for (const c of callers.slice(2)) c.csrf = await c.client.csrf('/admin');

  // signing out last, so the other POSTs still run signed in
  const entries = manifest().sort((x, y) => Number(x.path.includes('logout')) - Number(y.path.includes('logout')));
  const fields = { address: 'carl@alpha.test', email: 'x@example.test', domain: 'alpha.test', local: 'probe', mode: 'password', password: 'whatever long enough 2026', password2: 'whatever long enough 2026' };
  const problems: string[] = [];
  let pages = 0;
  const check = async (res: Response, what: string, lang: 'de' | 'en' = 'de') => {
    const body = await res.text();
    if (!/^text\/html/.test(res.headers.get('content-type') ?? '')) return;
    pages += 1;
    const why = pageProblem(body, lang);
    if (why) problems.push(`${what} (${res.status}): ${why}`);
  };
  for (const c of callers) {
    for (const e of entries.filter((x) => x.method === 'GET')) await check(await c.client.get(samplePath(e)), `GET ${e.path} as ${c.name}`);
    await check(await c.client.get('/does-not-exist'), `GET /does-not-exist as ${c.name}`);
    await check(await c.client.get('/', { 'accept-language': 'en' }), `GET / in English as ${c.name}`, 'en');
  }
  for (const c of [callers[0]!, callers[3]!]) {
    for (const e of entries.filter((x) => x.method === 'POST')) {
      await check(await c.client.post(samplePath(e), { ...(c.csrf ? { _csrf: c.csrf } : {}), ...fields }), `POST ${e.path} as ${c.name}`);
    }
  }
  assert.deepEqual(problems, []);
  assert.ok(pages > 100, `${pages} HTML pages checked`);
});

test('the Content-Security-Policy is as it was before the form lock, nonce aside', async () => {
  const a = await startApp();
  apps.push(a);
  const issuer = new URL(a.config.oidcIssuer).origin;
  const expected = [
    "default-src 'self'",
    "script-src 'self' 'nonce-N'",
    "style-src 'self' 'nonce-N'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'self'",
    `form-action 'self' ${issuer}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "object-src 'none'",
  ].join('; ');
  for (const p of ['/', '/mailbox/login', '/forgot', '/assets/app.js', '/does-not-exist']) {
    const res = await fetch(a.url + p);
    await res.arrayBuffer();
    const csp = res.headers.get('content-security-policy') ?? '';
    const nonce = /'nonce-([A-Za-z0-9+/=]{16,})'/.exec(csp)?.[1];
    assert.ok(nonce, `a nonce on ${p}`);
    assert.equal(csp.split(nonce).join('N'), expected, p);
  }
});

test('app.js: the busy lock is there, uses no disabled flag, and its fallback outlasts the longest portal answer', () => {
  const js = readFileSync(path.join(PUBLIC, 'app.js'), 'utf8').replace(/\r\n/g, '\n'); // a Windows checkout has CRLF
  assert.match(js, /addEventListener\('submit'/, 'a submit listener');
  assert.match(js, /addEventListener\('pageshow'/, 'released again on pageshow (back/forward cache)');
  assert.match(js, /aria-busy/);
  // a button disabled during the submit is left out of the form data, and Firefox keeps a
  // script-set disabled flag across reloads: the busy code locks with aria-disabled instead
  const from = js.indexOf('function setupBusyForms');
  const to = js.indexOf('\n  }\n', from);
  assert.ok(from > 0 && to > from, 'setupBusyForms exists');
  assert.doesNotMatch(js.slice(from, to), /\.disabled\s*=|setAttribute\('disabled'/);
  // a request can make two worker calls one after the other before the page comes back
  const after = Number(/UNLOCK_AFTER_MS = ([\d_]+);/.exec(js)?.[1]?.replace(/_/g, ''));
  assert.ok(after >= 2 * WORKER_TIMEOUT_MS + 5_000, `fallback ${after} ms against worker timeout ${WORKER_TIMEOUT_MS} ms`);
});

test('style.css: the spinner sits on top of the pressed button (no layout shift) and stands still for reduced motion', () => {
  const css = readFileSync(path.join(PUBLIC, 'style.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const after = /\.is-busy::after\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  assert.match(after, /position:\s*absolute/);
  assert.match(after, /animation:\s*busy-spin/);
  assert.match(css, /@keyframes busy-spin/);
  const reduced = [...css.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?\})\s*\}/g)].map((m) => m[1]!).join('\n');
  assert.match(reduced, /\.is-busy::after\s*\{[^}]*animation:\s*none/);
  assert.match(css, /\.visually-hidden\s*\{[^}]*position:\s*absolute/);
});
