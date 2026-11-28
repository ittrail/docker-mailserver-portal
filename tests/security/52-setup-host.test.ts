/**
 * The host rule through the edge: under a domain's
 * autoconfig name (autoconfig.alpha.test, a proxy host the operator adds, ending at the main
 * portal) only the three files mail apps fetch and /healthz answer. Everything else is a plain
 * 404 with no cookie, before any session code. Answers under that name carry no HSTS and no
 * CORP header (the operator's certificate for that name is not the portal's concern, and the
 * files are fetched cross-origin by nobody but mail apps); under the portal's own name they do.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../lib/env.js';
import { HttpClient } from '../lib/http.js';
import { AUTOCONFIG, AUTOCONFIG_WELL_KNOWN, AUTODISCOVER, autodiscoverRequest, hostClient } from '../lib/setup.js';

const HOST = ENV.autoconfigHost;

function noHstsNoCorp(h: Headers, where: string, wrong: string[]): void {
  if (h.get('strict-transport-security') !== null) wrong.push(`${where}: HSTS ${h.get('strict-transport-security')}`);
  if (h.get('cross-origin-resource-policy') !== null) wrong.push(`${where}: CORP ${h.get('cross-origin-resource-policy')}`);
  if (h.getSetCookie().length > 0) wrong.push(`${where}: Set-Cookie ${h.getSetCookie().map((c) => c.split('=')[0]).join(', ')}`);
}

test(`under ${HOST}: the autoconfig files (alpha.test from the host name), autodiscover and /healthz answer; no HSTS, no CORP, no cookie`, async () => {
  const c = hostClient(HOST);
  const wrong: string[] = [];
  for (const path of [AUTOCONFIG, AUTOCONFIG_WELL_KNOWN]) {
    const r = await c.raw('GET', path);
    if (r.status !== 200) wrong.push(`GET ${path}: ${r.status}`);
    if (!/^text\/xml/.test(r.headers.get('content-type') ?? '')) wrong.push(`GET ${path}: ${r.headers.get('content-type')}`);
    if (!r.body.includes('<domain>alpha.test</domain>')) wrong.push(`GET ${path}: not alpha.test's settings`);
    if (r.headers.get('cache-control') !== 'no-store') wrong.push(`GET ${path}: Cache-Control ${r.headers.get('cache-control')}`);
    noHstsNoCorp(r.headers, `GET ${path}`, wrong);
  }
  const ad = await c.raw('POST', AUTODISCOVER, { body: autodiscoverRequest('carl@alpha.test'), headers: { 'content-type': 'text/xml' } });
  if (ad.status !== 200 || !ad.body.includes('<LoginName>carl@alpha.test</LoginName>')) wrong.push(`POST ${AUTODISCOVER}: ${ad.status}`);
  noHstsNoCorp(ad.headers, `POST ${AUTODISCOVER}`, wrong);
  const hz = await c.raw('GET', '/healthz');
  if (hz.status !== 200) wrong.push(`GET /healthz: ${hz.status}`);
  noHstsNoCorp(hz.headers, 'GET /healthz', wrong);
  assert.deepEqual(wrong, []);
});

test(`under ${HOST}: /, /setup, /admin, /assets/app.js and the rest of the portal are a plain 404 with no cookie, no HSTS, no CORP`, async () => {
  const c = hostClient(HOST);
  const wrong: string[] = [];
  const cases: Array<[string, string, string?]> = [
    ['GET', '/'],
    ['GET', '/setup'],
    ['POST', '/setup/apple', 'address=carl%40alpha.test&displayName='],
    ['GET', '/admin'],
    ['GET', '/admin/login'],
    ['GET', '/admin/fail2ban/settings'],
    ['GET', '/forgot'],
    ['GET', '/mailbox/login'],
    ['GET', '/assets/app.js'],
    ['GET', '/assets/style.css'],
    ['GET', '/?lang=en'],
    ['GET', '/does-not-exist'],
  ];
  for (const [method, path, body] of cases) {
    const r = await c.raw(method, path, body ? { body, headers: { 'content-type': 'application/x-www-form-urlencoded', origin: `https://${HOST}` } } : {});
    const where = `${method} ${path}`;
    if (r.status !== 404) wrong.push(`${where}: ${r.status}`);
    if (!/^text\/plain/.test(r.headers.get('content-type') ?? '')) wrong.push(`${where}: ${r.headers.get('content-type')}`);
    if (r.body !== '404') wrong.push(`${where}: body ${JSON.stringify(r.body.slice(0, 60))}`);
    if (r.headers.get('location') !== null) wrong.push(`${where}: redirects to ${r.headers.get('location')}`);
    noHstsNoCorp(r.headers, where, wrong);
  }
  assert.deepEqual(wrong, []);
});

test('under the portal\'s own name the same paths keep HSTS and CORP (the host rule leaves them out only for a foreign name)', async () => {
  const c = new HttpClient(ENV.portalUrl);
  const wrong: string[] = [];
  for (const path of ['/', '/setup', `${AUTOCONFIG}?emailaddress=carl%40alpha.test`, '/healthz']) {
    const r = await c.raw('GET', path);
    if (r.status !== 200) wrong.push(`GET ${path}: ${r.status}`);
    if (!/max-age=\d{7,}/.test(r.headers.get('strict-transport-security') ?? '')) wrong.push(`GET ${path}: HSTS ${r.headers.get('strict-transport-security')}`);
    if (r.headers.get('cross-origin-resource-policy') === null) wrong.push(`GET ${path}: no CORP`);
  }
  assert.deepEqual(wrong, []);
});
