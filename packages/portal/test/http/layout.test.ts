import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp } from '../helpers.js';
import { sendPage } from '../../src/pages/render.js';
import { html } from '../../src/views/html.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(env: Record<string, string> = {}): Promise<TestApp> {
  const a = await startApp({
    env,
    extraRoutes: [
      {
        method: 'GET',
        path: '/__test/echo',
        role: 'public',
        handler: (ctx) => sendPage(ctx, 200, ctx.query('v'), html`<p data-testid="echo">${ctx.query('v')}</p>`),
      },
    ],
  });
  apps.push(a);
  return a;
}

test('a value <script> interpolated into a page arrives escaped', async () => {
  const a = await app();
  const res = await fetch(a.url + '/__test/echo?v=' + encodeURIComponent('<script>alert(1)</script>'));
  const body = await res.text();
  assert.ok(body.includes('<p data-testid="echo">&lt;script&gt;alert(1)&lt;/script&gt;</p>'));
  assert.ok(!body.includes('<script>alert(1)'));
});

test('the layout has a viewport meta tag, the header text, and references only /assets/ URLs', async () => {
  const a = await app();
  const de = await (await fetch(a.url + '/__test/echo?v=x', { headers: { 'accept-language': 'de' } })).text();
  assert.match(de, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.ok(de.includes('<title>x – Mail-Verwaltung · mx1</title>'));
  const en = await (await fetch(a.url + '/__test/echo?v=x', { headers: { 'accept-language': 'en' } })).text();
  assert.ok(en.includes('<title>x – Mail administration · mx1</title>'));
  for (const body of [de, en]) {
    const resources = [...body.matchAll(/<(?:script|img|link)\b[^>]*\s(?:src|href)="([^"]*)"/g)].map((m) => m[1]!);
    assert.ok(resources.length >= 3);
    for (const r of resources) assert.match(r, /^\/assets\//, r);
    assert.doesNotMatch(body, /(src|href)="(https?:)?\/\//);
    assert.doesNotMatch(body, /<script>|<style>|\sstyle="|\son[a-z]+="/i, 'no inline script or style');
  }
});

test('OPERATOR_NAME: in the title and the header, and a footer line "Betrieben von …" only when set', async () => {
  const plain = await app();
  const without = await (await fetch(plain.url + '/__test/echo?v=x', { headers: { 'accept-language': 'de' } })).text();
  assert.ok(without.includes('<span>Mail-Verwaltung · mx1</span>'));
  assert.doesNotMatch(without, /footer-operator|Betrieben von/);
  assert.match(without, /<footer[^>]*>[\s\S]*Fragen zu deinem Postfach beantwortet dein Administrator\.[\s\S]*<\/footer>/);
  const named = await app({ OPERATOR_NAME: 'Example Hosting' });
  const de = await (await fetch(named.url + '/__test/echo?v=x', { headers: { 'accept-language': 'de' } })).text();
  assert.ok(de.includes('<title>x – Example Hosting Mail-Verwaltung · mx1</title>'));
  assert.ok(de.includes('<span>Example Hosting Mail-Verwaltung · mx1</span>'));
  assert.ok(de.includes('<span data-testid="footer-operator">Betrieben von Example Hosting.</span> Fragen zu deinem Postfach'));
  const en = await (await fetch(named.url + '/__test/echo?v=x', { headers: { 'accept-language': 'en' } })).text();
  assert.ok(en.includes('<span>Example Hosting mail administration · mx1</span>'));
  assert.ok(en.includes('<span data-testid="footer-operator">Run by Example Hosting.</span> Your administrator'));
});

test('SIGNIN_NAME names the admin sign-in on the start page; without it the default', async () => {
  const plain = await app();
  assert.match(await (await fetch(plain.url + '/', { headers: { 'accept-language': 'de' } })).text(), /mit Anmeldung beim Anmeldedienst./);
  assert.match(await (await fetch(plain.url + '/', { headers: { 'accept-language': 'en' } })).text(), /signing in at the sign-in service./);
  const named = await app({ SIGNIN_NAME: 'Example Login' });
  assert.match(await (await fetch(named.url + '/', { headers: { 'accept-language': 'de' } })).text(), /mit Anmeldung beim Example Login./);
  assert.match(await (await fetch(named.url + '/', { headers: { 'accept-language': 'en' } })).text(), /signing in at the Example Login./);
});

test('?lang=en sets the cookie and redirects to the same page without the parameter', async () => {
  const a = await app();
  const res = await fetch(a.url + '/__test/echo?v=1&lang=en', { redirect: 'manual' });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), '/__test/echo?v=1');
  const cookie = res.headers.get('set-cookie') ?? '';
  assert.match(cookie, /^lang=en;/);
  const page = await (await fetch(a.url + '/__test/echo?v=1', { headers: { cookie: 'lang=en', 'accept-language': 'de' } })).text();
  assert.match(page, /<html lang="en"/);
});

test('every page offers the language switch to the other language', async () => {
  const a = await app();
  const body = await (await fetch(a.url + '/__test/echo?v=1', { headers: { 'accept-language': 'de' } })).text();
  assert.match(body, /href="\/__test\/echo\?lang=en"[^>]*data-testid="lang-en"/);
});

/** The plain rules of a stylesheet (those inside @media too), as selector list and declarations. */
function cssRules(css: string): Array<{ selectors: string[]; decls: Map<string, string> }> {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    selectors: m[1]!.trim().split(/,(?![^(]*\))/).map((s) => s.trim().replace(/\s+/g, ' ')),
    decls: new Map(
      m[2]!.split(';').map((d) => d.trim()).filter(Boolean).map((d) => {
        const i = d.indexOf(':');
        return [d.slice(0, i).trim(), d.slice(i + 1).trim()] as const;
      }),
    ),
  }));
}

test('stylesheet: the content area starts 1.5rem under the header, and one rule spaces cards and lists from what is above', async () => {
  const a = await app();
  const rules = cssRules(await (await fetch(`${a.url}/assets/style.css`)).text());
  // <main> carries class "wrap": a padding shorthand on .wrap would wipe main's top padding
  for (const r of rules.filter((x) => x.selectors.includes('.wrap'))) {
    for (const p of ['padding', 'padding-top', 'padding-block']) assert.equal(r.decls.has(p), false, `.wrap sets ${p}`);
  }
  const mainTop = rules.filter((x) => x.selectors.some((s) => /^main(\.wrap)?$/.test(s)) && x.decls.has('padding-top')).map((x) => x.decls.get('padding-top'));
  assert.ok(mainTop.length > 0 && mainTop.every((v) => v === '1.5rem'), `main padding-top ${mainTop.join(', ')}`);

  const spacing = rules.filter((x) => x.decls.get('margin-top') === '1.25rem' && x.selectors.some((s) => /\.panel\b/.test(s) && /\.check-list\b/.test(s)));
  assert.equal(spacing.length, 1, 'one rule');
  const sel = spacing[0]!.selectors.join(',');
  for (const block of ['.panel', '.rows', '.check-list', '.banner', '.flash', '.form', '.check-result']) assert.ok(sel.includes(block), block);
});

test('stylesheet: nothing that can carry an address refuses to wrap (360 px with a 40-character local part)', async () => {
  const a = await app();
  const rules = cssRules(await (await fetch(`${a.url}/assets/style.css`)).text());
  const carriers = /(^|[\s>+~])(\.badge|\.mono|code|\.row-title|\.row-meta|\.targets|\.reception|\.ban-logins|\.addr span|\.who-name)\b/;
  for (const r of rules) {
    if (r.decls.get('white-space') !== 'nowrap') continue;
    for (const s of r.selectors) assert.doesNotMatch(s, carriers, `${s} is nowrap`);
  }
  const of = (selector: string) => rules.filter((x) => x.selectors.includes(selector));
  assert.ok(of('main').some((x) => x.decls.get('overflow-wrap') === 'anywhere'), 'main: overflow-wrap anywhere (it reaches flex items and badges too)');
  assert.ok(of('.badge').some((x) => x.decls.get('max-width') === '100%' && x.decls.get('white-space') === 'normal'), '.badge wraps');
  assert.ok(of('.addr input').some((x) => x.decls.get('min-width') === '0'), 'the address input may shrink beside a long domain');
});

test('the stylesheet, script and icon are served from /assets', async () => {
  const a = await app();
  for (const [file, type] of [['style.css', /text\/css/], ['app.js', /javascript/], ['icon.svg', /image\/svg\+xml/]] as const) {
    const res = await fetch(`${a.url}/assets/${file}`);
    assert.equal(res.status, 200, file);
    assert.match(res.headers.get('content-type') ?? '', type);
    const text = await res.text();
    assert.ok(text.length > 50, `${file} has content`);
    assert.doesNotMatch(text, /https?:\/\/(?!www\.w3\.org)/, `${file} references nothing external`);
  }
});

test('every page links app.js and style.css with ?v=<version>, so an update arrives without a hard reload; both URLs answer 200', async () => {
  const { PORTAL_VERSION } = await import('../../src/version.js');
  assert.equal(PORTAL_VERSION, '0.3.1');
  const a = await app();
  for (const path of ['/', '/forgot', '/mailbox/login', '/does-not-exist']) {
    const body = await (await fetch(a.url + path)).text();
    assert.match(body, /<link rel="stylesheet" href="\/assets\/style\.css\?v=0\.3\.1">/, path);
    assert.match(body, /<script src="\/assets\/app\.js\?v=0\.3\.1" defer><\/script>/, path);
    assert.doesNotMatch(body, /href="\/assets\/style\.css"|src="\/assets\/app\.js"/, `${path}: no unversioned URL`);
  }
  for (const [file, type] of [['style.css', /text\/css/], ['app.js', /javascript/]] as const) {
    const res = await fetch(`${a.url}/assets/${file}?v=0.3.1`);
    assert.equal(res.status, 200, file);
    assert.match(res.headers.get('content-type') ?? '', type);
    assert.ok((await res.text()).length > 50);
  }
});
