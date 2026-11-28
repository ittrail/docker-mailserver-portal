/**
 * The origin check in front of the CSRF token. With `Referrer-Policy:
 * no-referrer` a browser sends the literal `Origin: null` on every form POST, also on a
 * same-origin one; then `Sec-Fetch-Site` decides. The token is checked after this in any case.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { originAllowed } from '../../src/http/csrf.js';

const PUBLIC = 'https://mailadmin.test';
const req = (headers: Record<string, string>) => ({ headers });
const allowed = (headers: Record<string, string>) => originAllowed(req(headers), PUBLIC);

test('Origin equal to the public origin is allowed, whatever Sec-Fetch-Site says', () => {
  assert.equal(allowed({ origin: PUBLIC }), true);
  assert.equal(allowed({ origin: PUBLIC, 'sec-fetch-site': 'same-origin' }), true);
});

test('any other Origin is refused: foreign, sibling host, other scheme or port, a list, other spellings of null', () => {
  for (const origin of [
    'https://evil.example',
    'https://webmail.mailadmin.test',
    'https://roundcube.test',
    'http://mailadmin.test',
    'https://mailadmin.test:8443',
    `${PUBLIC}/`,
    `null, ${PUBLIC}`,
    `${PUBLIC}, null`,
    'NULL',
    ' null',
    '',
  ]) {
    assert.equal(allowed({ origin, 'sec-fetch-site': 'same-origin' }), false, JSON.stringify(origin));
  }
});

test('Origin: null (what Chromium sends under no-referrer) is decided by Sec-Fetch-Site', () => {
  // Chromium's real same-origin form POST: allowed
  assert.equal(allowed({ origin: 'null', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }), true);
  // a browser without Fetch Metadata (Safari before 16.4 and similar): the token decides
  assert.equal(allowed({ origin: 'null' }), true);
  // everything else is refused; same-site too, because Roundcube lives on a sibling host
  for (const site of ['cross-site', 'same-site', 'none', 'SAME-ORIGIN', 'same-origin, cross-site', '']) {
    assert.equal(allowed({ origin: 'null', 'sec-fetch-site': site }), false, site);
  }
});

test('no Origin header at all: absent, same-origin and none are allowed; cross-site and same-site are not', () => {
  assert.equal(allowed({}), true);
  assert.equal(allowed({ 'sec-fetch-site': 'same-origin' }), true);
  assert.equal(allowed({ 'sec-fetch-site': 'none' }), true);
  assert.equal(allowed({ 'sec-fetch-site': 'cross-site' }), false);
  assert.equal(allowed({ 'sec-fetch-site': 'same-site' }), false);
});
