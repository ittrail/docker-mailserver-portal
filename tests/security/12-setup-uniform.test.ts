/**
 * Uniform answers of the public setup routes:
 * whether a mailbox exists is neither checked nor told. On a hosted domain an existing
 * mailbox, a missing one and a deactivated one get the same status, the same headers and,
 * apart from the address, the same profile (autoconfig: the same bytes; autodiscover: the
 * same XML apart from the address). A domain not on this server and a malformed address get
 * the same refusal as each other. Only "hosted or not" is visible.
 *
 * Main portal (its setup limit is raised in compose.yaml; the limit is 22-setup-limits).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { freshLocal } from '../lib/fixtures.js';
import { HttpClient } from '../lib/http.js';
import { ENV } from '../lib/env.js';
import { callWorker, ok, serverAdmin } from '../lib/worker.js';
import { has } from '../lib/portal.js';
import { recordSecret } from '../lib/secrets.js';
import {
  appleProfile, AUTOCONFIG, AUTOCONFIG_WELL_KNOWN, AUTODISCOVER, autodiscoverRequest, headerList, hostClient, withoutAddress,
} from '../lib/setup.js';

const EXISTING = 'carl@alpha.test';
const MISSING = 'nobody-setup@alpha.test';
let deactivated = '';

before(async () => {
  const local = freshLocal('setupuni');
  deactivated = `${local}@alpha.test`;
  const pw = `Dummy-${local}-0001`;
  recordSecret(pw);
  ok(await callWorker('mailbox.create', serverAdmin, { address: deactivated, password: pw }));
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: deactivated }));
  const got = ok(await callWorker('mailbox.get', serverAdmin, { address: deactivated }));
  assert.equal(got.status, 'deactivated', 'the deactivated mailbox for this file');
  assert.equal((await callWorker('mailbox.get', serverAdmin, { address: MISSING })).ok, false, `${MISSING} must not exist`);
});

after(async () => {
  if (deactivated) await callWorker('mailbox.delete', serverAdmin, { address: deactivated });
});

/** The refusal page without what differs per request by design (CSRF field, CSP nonce) and the typed address. */
function refusalPage(body: string): string {
  return body
    .replace(/(name="_csrf"\s+value=")[^"]*"/g, '$1"')
    .replace(/nonce="[^"]*"/g, 'nonce=""')
    .replace(/'nonce-[^']*'/g, "'nonce-'")
    .replace(/(id="apple-address"[^>]*\bvalue=")[^"]*"/g, '$1"');
}

test('POST /setup/apple: an existing, a missing and a deactivated mailbox of alpha.test get the same status, headers and profile (apart from the address)', async (t) => {
  const cases = { existing: EXISTING, missing: MISSING, deactivated };
  const got = new Map<string, { status: number; headers: string[]; kind: string; profile: string }>();
  for (const [name, address] of Object.entries(cases)) {
    const r = await appleProfile({ address, displayName: 'Carl Beispiel' });
    assert.ok(r.plist, `${name}: no profile (status ${r.status}, ${r.headers.get('content-type')})`);
    assert.ok(r.plist.includes(`<string>${address}</string>`), `${name}: the profile does not name the address`);
    got.set(name, {
      status: r.status,
      headers: headerList(r.headers, { address, drop: ['set-cookie'] }),
      kind: r.kind,
      profile: withoutAddress(r.plist, address),
    });
    // a profile download sets no cookie of its own beyond the session the page opened
    assert.equal(r.headers.getSetCookie().length, 0, `${name}: the download sets a cookie`);
  }
  const [first, ...rest] = [...got.entries()];
  for (const [name, g] of rest) {
    assert.equal(g.status, first![1].status, `${name}: status`);
    assert.deepEqual(g.headers, first![1].headers, `${name}: headers`);
    assert.equal(g.kind, first![1].kind, `${name}: signed or not`);
    assert.equal(g.profile, first![1].profile, `${name}: the profile differs beyond the address`);
  }
  assert.equal(first![1].status, 200);
  assert.ok(first![1].headers.includes('content-type: application/x-apple-aspen-config'), first![1].headers.join(' | '));
  assert.ok(first![1].headers.includes('content-disposition: attachment; filename="ADDRESS.mobileconfig"'), first![1].headers.join(' | '));
  t.diagnostic(`three profiles, ${first![1].kind}; headers: ${first![1].headers.filter((h) => !h.startsWith('content-security-policy')).join(' | ')}`);
});

test('POST /setup/apple: a domain not on this server and a malformed address get the same refusal (status 200, setup-apple-refused, same page)', async () => {
  const cases = { unhosted: 'carl@not-hosted.test', malformed: 'carl@@alpha.test', 'no address': 'not an address' };
  const pages = new Map<string, { status: number; type: string; page: string }>();
  for (const [name, address] of Object.entries(cases)) {
    const r = await appleProfile({ address, displayName: 'Carl Beispiel' });
    assert.equal(r.kind, 'page', `${name}: a profile came back`);
    const body = r.bytes.toString('utf8');
    assert.ok(has(body, 'setup-apple-refused'), `${name}: no refusal message`);
    pages.set(name, { status: r.status, type: r.headers.get('content-type') ?? '', page: refusalPage(body) });
  }
  const [first, ...rest] = [...pages.entries()];
  assert.equal(first![1].status, 200);
  for (const [name, p] of rest) {
    assert.equal(p.status, first![1].status, `${name}: status`);
    assert.equal(p.type, first![1].type, `${name}: content type`);
    assert.equal(p.page, first![1].page, `${name}: the refusal page differs`);
  }
});

test('autoconfig (both paths, ?emailaddress= and the autoconfig host name): the same bytes for an existing, a missing and a deactivated mailbox; a foreign domain and a malformed address the same plain 404', async () => {
  const c = new HttpClient(ENV.portalUrl);
  const answers = new Map<string, { status: number; headers: string[]; body: string }>();
  for (const path of [AUTOCONFIG, AUTOCONFIG_WELL_KNOWN]) {
    for (const address of [EXISTING, MISSING, deactivated]) {
      const r = await c.raw('GET', `${path}?emailaddress=${encodeURIComponent(address)}`);
      answers.set(`${path} ${address}`, { status: r.status, headers: headerList(r.headers), body: r.body });
    }
  }
  // the name a domain's CNAME points at the portal, without emailaddress (Thunderbird's first try)
  const byHost = await hostClient(ENV.autoconfigHost).raw('GET', AUTOCONFIG);
  answers.set(`${ENV.autoconfigHost}${AUTOCONFIG}`, { status: byHost.status, headers: headerList(byHost.headers), body: byHost.body });
  const [first, ...rest] = [...answers.entries()];
  assert.equal(first![1].status, 200);
  assert.match(first![1].body, /<domain>alpha\.test<\/domain>/);
  assert.equal(first![1].body.includes('carl'), false, 'the answer names the mailbox');
  for (const [name, a] of rest) {
    assert.equal(a.status, 200, name);
    assert.equal(a.body, first![1].body, `${name}: other bytes`);
  }
  // the headers: the same under the portal's name for every case (the autoconfig host leaves out HSTS/CORP: 52-setup-host)
  for (const [name, a] of rest.filter(([n]) => !n.startsWith(ENV.autoconfigHost))) assert.deepEqual(a.headers, first![1].headers, `${name}: headers`);

  const refused = new Map<string, { status: number; headers: string[]; body: string }>();
  for (const address of ['carl@not-hosted.test', 'carl@@alpha.test', 'not an address', 'carl@alpha.test..']) {
    const r = await c.raw('GET', `${AUTOCONFIG}?emailaddress=${encodeURIComponent(address)}`);
    refused.set(address, { status: r.status, headers: headerList(r.headers), body: r.body });
  }
  const [r0, ...rRest] = [...refused.entries()];
  assert.equal(r0![1].status, 404);
  assert.equal(r0![1].body, '404');
  for (const [name, a] of rRest) assert.deepEqual(a, r0![1], `${name}: another refusal`);
});

test('autodiscover: an existing, a missing and a deactivated mailbox get the same answer apart from the address; a foreign domain and a malformed address the same plain 404', async () => {
  const c = new HttpClient(ENV.portalUrl);
  const post = (body: string) => c.raw('POST', AUTODISCOVER, { body, headers: { 'content-type': 'text/xml' } });
  const answers = new Map<string, { status: number; headers: string[]; body: string }>();
  for (const address of [EXISTING, MISSING, deactivated]) {
    const r = await post(autodiscoverRequest(address));
    assert.ok(r.body.includes(`<LoginName>${address}</LoginName>`), `${address}: the login name`);
    answers.set(address, { status: r.status, headers: headerList(r.headers, { address }), body: r.body.split(address).join('ADDRESS') });
  }
  const [first, ...rest] = [...answers.entries()];
  assert.equal(first![1].status, 200);
  for (const [name, a] of rest) assert.deepEqual(a, first![1], `${name}: another answer`);

  const refused = new Map<string, { status: number; headers: string[]; body: string }>();
  for (const address of ['carl@not-hosted.test', 'carl@@alpha.test', 'notanaddress']) {
    const r = await post(autodiscoverRequest(address));
    refused.set(address, { status: r.status, headers: headerList(r.headers), body: r.body });
  }
  const [r0, ...rRest] = [...refused.entries()];
  assert.equal(r0![1].status, 404);
  for (const [name, a] of rRest) assert.deepEqual(a, r0![1], `${name}: another refusal`);
});
