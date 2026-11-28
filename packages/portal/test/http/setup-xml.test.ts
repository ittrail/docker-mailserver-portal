/**
 * Autoconfig and autodiscover over HTTP, and the host rule.
 * Requests go out with rawRequest, which sends the Host header as given.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { gzipSync } from 'node:zlib';
import { startApp, rawRequest, manifest, type RawResponse, type TestApp } from '../helpers.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(env: Record<string, string> = {}): Promise<TestApp> {
  const a = await startApp({ env });
  apps.push(a);
  return a;
}

const AUTOCONFIG = '/mail/config-v1.1.xml';
const WELL_KNOWN = '/.well-known/autoconfig/mail/config-v1.1.xml';
const AUTODISCOVER = '/autodiscover/autodiscover.xml';

function pox(address: string): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006">
  <Request>
    <EMailAddress>${address}</EMailAddress>
    <AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema>
  </Request>
</Autodiscover>`;
}

function discover(a: TestApp, host: string, body: string, path = AUTODISCOVER): Promise<RawResponse> {
  return rawRequest(a.url, path, { method: 'POST', host, headers: { 'content-type': 'text/xml; charset=utf-8' }, body });
}

function sessions(a: TestApp): number {
  return (a.deps.db.prepare('SELECT count(*) AS n FROM sessions').get() as { n: number }).n;
}

test('under a foreign host name every page is a plain 404 without a cookie; the XML answers', async () => {
  const a = await app();
  const host = 'autoconfig.customer.test';
  for (const [method, path] of [['GET', '/'], ['GET', '/admin'], ['GET', '/admin/login'], ['GET', '/setup'], ['GET', '/forgot'], ['GET', '/mailbox'], ['GET', '/assets/style.css'], ['GET', '/admin/callback?code=x&state=y'], ['POST', '/forgot'], ['POST', '/setup/apple'], ['POST', AUTOCONFIG], ['GET', '/?lang=en']] as const) {
    const res = await rawRequest(a.url, path, { method, host, ...(method === 'POST' ? { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'address=carl%40alpha.test' } : {}) });
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.match(String(res.headers['content-type']), /^text\/plain/, `${method} ${path}`);
    assert.equal(res.headers['set-cookie'], undefined, `${method} ${path}: no cookie`);
    assert.doesNotMatch(res.text, /<html|location/i);
  }
  assert.equal(sessions(a), 0, 'no session was opened');
  assert.equal(a.fake.calls.length, 0);
  // the same paths under the portal's own host name are the portal
  assert.equal((await rawRequest(a.url, '/', { host: 'mailadmin.test' })).status, 200);
  assert.equal((await rawRequest(a.url, '/', { host: 'MAILADMIN.TEST.:443' })).status, 200, 'case, trailing dot and port do not matter');
  assert.equal((await rawRequest(a.url, '/admin', { host: 'mailadmin.test' })).status, 303);
  // healthz and the XML answer under any host name
  assert.equal((await rawRequest(a.url, '/healthz', { host })).status, 200);
  const xml = await rawRequest(a.url, AUTOCONFIG, { host: 'autoconfig.alpha.test' });
  assert.equal(xml.status, 200);
  assert.equal(xml.headers['set-cookie'], undefined);
  assert.equal((await discover(a, 'autodiscover.alpha.test', pox('carl@alpha.test'))).status, 200);
});

test('autoconfig: the domain from emailaddress, else the host without autoconfig.; 200 for a hosted domain, else 404', async () => {
  const a = await app({ OPERATOR_NAME: 'Example Hosting' });
  const fromHost = await rawRequest(a.url, AUTOCONFIG, { host: 'autoconfig.alpha.test' });
  assert.equal(fromHost.status, 200);
  assert.match(String(fromHost.headers['content-type']), /^text\/xml/);
  assert.equal(fromHost.headers['cache-control'], 'no-store');
  assert.match(fromHost.text, /<emailProvider id="alpha\.test">\s*<domain>alpha\.test<\/domain>\s*<displayName>Example Hosting<\/displayName>/);
  assert.match(fromHost.text, /<hostname>mx1\.central\.test<\/hostname>\s*<port>993<\/port>\s*<socketType>SSL<\/socketType>/);
  assert.match(fromHost.text, /<documentation url="https:\/\/mailadmin\.test\/setup">/);
  const byAddress = await rawRequest(a.url, `${AUTOCONFIG}?emailaddress=carl%40beta.test`, { host: 'autoconfig.mx1.central.test' });
  assert.equal(byAddress.status, 200, 'Thunderbird 125+ asks the MX host with the address');
  assert.match(byAddress.text, /<domain>beta\.test<\/domain>/);
  const wellKnown = await rawRequest(a.url, `${WELL_KNOWN}?emailaddress=carl%40alpha.test`, { host: 'alpha.test' });
  assert.equal(wellKnown.status, 200);
  assert.match(wellKnown.text, /<domain>alpha\.test<\/domain>/);
  assert.equal((await rawRequest(a.url, WELL_KNOWN, { host: 'Alpha.Test' })).status, 200);
  assert.equal((await rawRequest(a.url, AUTOCONFIG, { host: 'autoconfig.nowhere.test' })).status, 404);
  assert.equal((await rawRequest(a.url, AUTOCONFIG, { host: 'mailadmin.test' })).status, 404, 'the portal host is no hosted domain');
  assert.deepEqual(a.fake.callsOf('domains.list').map((c) => c.actor.kind), ['system'], 'one cached domain list');
});

test('autoconfig: odd addresses get 200 or the same 404, never a 500, never a mailbox lookup', async () => {
  const a = await app();
  const host = 'autoconfig.customer.test';
  const cases: Array<[string, number]> = [
    ['Carl%40Alpha.TEST', 200],
    ['%20carl%40alpha.test%20', 200],
    ['ghost%40alpha.test', 200],
    ['Name%20%3Ccarl%40alpha.test%3E', 404],
    [`${'x'.repeat(290)}%40alpha.test`, 404],
    ['a%40b', 404],
    ['carl%40nowhere.test', 404],
    ['', 404],
    ['%40alpha.test', 404],
    ['carl%40alpha.test&emailaddress=dora%40beta.test', 200],
    ['%E0%A4%A', 404],
  ];
  const bodies404 = new Set<string>();
  for (const [q, status] of cases) {
    const res = await rawRequest(a.url, `${AUTOCONFIG}?emailaddress=${q}`, { host });
    assert.equal(res.status, status, q);
    if (status === 404) bodies404.add(res.text);
  }
  assert.equal(bodies404.size, 1, 'one neutral 404');
  for (const c of a.fake.calls) assert.equal(c.task, 'domains.list');
});

test('autoconfig with the worker down and nothing cached: 503; with a cached list it keeps answering', async () => {
  const a = await app();
  a.fake.unreachable = true;
  assert.equal((await rawRequest(a.url, AUTOCONFIG, { host: 'autoconfig.alpha.test' })).status, 503);
  a.fake.unreachable = false;
  assert.equal((await rawRequest(a.url, AUTOCONFIG, { host: 'autoconfig.alpha.test' })).status, 200);
  a.clock.advance(600);
  a.fake.unreachable = true;
  assert.equal((await rawRequest(a.url, AUTOCONFIG, { host: 'autoconfig.alpha.test' })).status, 200);
  assert.equal((await discover(a, 'autodiscover.alpha.test', pox('carl@alpha.test'))).status, 200);
});

test('autodiscover: IMAP and SMTP for a hosted address, POP3 only when offered; path in any case', async () => {
  const a = await app({ CLIENT_POP3: '995/tls' });
  const res = await discover(a, 'autodiscover.alpha.test', pox(' Carl@Alpha.TEST '));
  assert.equal(res.status, 200);
  assert.match(String(res.headers['content-type']), /^text\/xml/);
  assert.equal(res.headers['set-cookie'], undefined);
  assert.deepEqual([...res.text.matchAll(/<Type>(\w+)<\/Type>/g)].map((m) => m[1]), ['IMAP', 'POP3', 'SMTP']);
  assert.match(res.text, /<LoginName>carl@alpha\.test<\/LoginName>/);
  assert.match(res.text, /<Server>mx1\.central\.test<\/Server>/);
  const upper = await discover(a, 'autodiscover.alpha.test', pox('carl@alpha.test'), '/Autodiscover/Autodiscover.xml');
  assert.equal(upper.status, 200);
  const plainApp = await app();
  const noPop = await discover(plainApp, 'mailadmin.test', pox('carl@alpha.test'));
  assert.deepEqual([...noPop.text.matchAll(/<Type>(\w+)<\/Type>/g)].map((m) => m[1]), ['IMAP', 'SMTP']);
  for (const line of [...a.rawLogs, ...plainApp.rawLogs]) assert.ok(!/carl@alpha\.test/i.test(line), `no address in the log: ${line}`);
});

test('autodiscover: the same 404 for everything that is not a hosted address; 413 above 10 240 bytes; GET is 405', async () => {
  const a = await app();
  const host = 'autodiscover.customer.test';
  const bodies = [pox('carl@nowhere.test'), pox('Name &lt;carl@alpha.test&gt;'), pox(`${'x'.repeat(290)}@alpha.test`), pox('a@b'), pox(''), '', 'not xml at all', '<EMailAddress>', '\u0000\u0001'.repeat(100)];
  const seen = new Set<string>();
  for (const body of bodies) {
    const res = await discover(a, host, body);
    assert.equal(res.status, 404, JSON.stringify(body.slice(0, 60)));
    seen.add(res.text);
  }
  assert.equal(seen.size, 1);
  const pad = (n: number) => pox('carl@alpha.test') + ' '.repeat(n - Buffer.byteLength(pox('carl@alpha.test')));
  assert.equal((await discover(a, host, pad(10_240))).status, 200, 'exactly the limit is fine');
  const big = await discover(a, host, pad(10_241));
  assert.equal(big.status, 413);
  assert.match(String(big.headers['content-type']), /^text\/plain/);
  const get = await rawRequest(a.url, AUTODISCOVER, { host });
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, 'POST');
  assert.equal(a.fake.calls.filter((c) => c.task !== 'domains.list').length, 0);
});

test('RL_SETUP_*: the 31st autoconfig request gets 429 with Retry-After; autodiscover counts on its own', async () => {
  const a = await app();
  const host = 'autoconfig.alpha.test';
  for (let i = 0; i < 30; i++) assert.equal((await rawRequest(a.url, AUTOCONFIG, { host })).status, 200, `request ${i + 1}`);
  const limited = await rawRequest(a.url, AUTOCONFIG, { host });
  assert.equal(limited.status, 429);
  assert.equal(limited.headers['retry-after'], '900');
  assert.equal((await rawRequest(a.url, WELL_KNOWN, { host })).status, 429, 'both autoconfig paths share a bucket');
  assert.equal((await discover(a, 'autodiscover.alpha.test', pox('carl@alpha.test'))).status, 200);
  a.clock.advance(901);
  assert.equal((await rawRequest(a.url, AUTOCONFIG, { host })).status, 200);
});

test('the route manifest lists the setup routes as public, without CSRF only for the XML', () => {
  const entries = manifest();
  const find = (method: string, path: string) => entries.find((e) => e.method === method && e.path === path);
  assert.deepEqual(find('GET', '/setup'), { method: 'GET', path: '/setup', role: 'public', params: [], csrf: false });
  assert.deepEqual(find('POST', '/setup/apple'), { method: 'POST', path: '/setup/apple', role: 'public', params: [], csrf: true });
  assert.deepEqual(find('GET', AUTOCONFIG), { method: 'GET', path: AUTOCONFIG, role: 'public', params: [], csrf: false });
  assert.deepEqual(find('GET', WELL_KNOWN), { method: 'GET', path: WELL_KNOWN, role: 'public', params: [], csrf: false });
  assert.deepEqual(find('POST', AUTODISCOVER), { method: 'POST', path: AUTODISCOVER, role: 'public', params: [], csrf: false });
  assert.deepEqual(entries.filter((e) => e.method === 'POST' && !e.csrf).map((e) => e.path), [AUTODISCOVER], 'the only POST without CSRF');
});

/** HTTP/1.0 without any Host header, over a plain socket (http.request always adds one). */
function withoutHost(a: TestApp, path: string): Promise<{ head: string; body: string }> {
  const u = new URL(a.url);
  return new Promise((resolve, reject) => {
    const s = net.connect(Number(u.port), u.hostname, () => s.write(`GET ${path} HTTP/1.0\r\n\r\n`));
    let buf = '';
    s.on('data', (d: Buffer) => (buf += d.toString('utf8')));
    s.on('end', () => {
      const at = buf.indexOf('\r\n\r\n');
      resolve({ head: buf.slice(0, at), body: buf.slice(at + 4) });
    });
    s.on('error', reject);
  });
}

/** Every answer under a foreign host is plain, sets no cookie and carries no HSTS and no CORP header. */
function assertForeignAnswer(res: RawResponse, label: string): void {
  assert.match(String(res.headers['content-type']), /^text\/(plain|xml)/, label);
  assert.equal(res.headers['set-cookie'], undefined, `${label}: no cookie`);
  assert.equal(res.headers['strict-transport-security'], undefined, `${label}: no HSTS for the customer's host`);
  assert.equal(res.headers['cross-origin-resource-policy'], undefined, `${label}: no CORP`);
  assert.doesNotMatch(res.text, /<html/i, label);
}

test('review: the foreign-host table: methods, path variants, a missing Host; all plain, none with HSTS or CORP', async () => {
  const a = await app();
  const host = 'autoconfig.customer.test';
  const rows: Array<[string, string, number]> = [
    ['HEAD', '/admin', 404],
    ['OPTIONS', '/admin', 404],
    ['OPTIONS', AUTOCONFIG, 404],
    ['PUT', '/admin', 404],
    ['PUT', AUTODISCOVER, 404],
    ['DELETE', '/', 404],
    ['GET', '/admin/', 404],
    ['GET', '/ADMIN', 404],
    ['GET', '/Setup', 404],
    ['GET', '/setup/', 404],
    ['GET', '//admin', 404],
    ['GET', '//healthz', 404],
    ['GET', '/%61dmin', 404],
    ['GET', '/healthz%2f..%2fadmin', 404],
    ['GET', '/healthz/../admin', 404],
    ['GET', '/assets/../admin', 404],
    ['GET', '/assets/style.css', 404],
    ['GET', '/%E0%A4%A', 404],
    ['GET', `${AUTOCONFIG}%00`, 404],
    ['GET', '/healthz', 200],
    ['GET', '/healthz/', 200],
    ['GET', '/HEALTHZ', 200],
    ['GET', AUTOCONFIG, 404],
    ['GET', AUTODISCOVER, 405],
  ];
  for (const [method, path, status] of rows) {
    const res = await rawRequest(a.url, path, { method, host, verbatim: true });
    assert.equal(res.status, status, `${method} ${path}`);
    if (path.toLowerCase().startsWith('/healthz') && status === 200) {
      assert.equal(res.headers['set-cookie'], undefined);
      assert.equal(res.headers['strict-transport-security'], undefined, `${method} ${path}: no HSTS`);
      continue;
    }
    assertForeignAnswer(res, `${method} ${path}`);
  }
  // a hosted domain's autoconfig host: the XML, in any case of the path, also for HEAD
  for (const [method, path] of [['GET', '/MAIL/CONFIG-V1.1.XML'], ['GET', `${AUTOCONFIG}/`], ['HEAD', AUTOCONFIG], ['GET', '/.WELL-KNOWN/autoconfig/mail/config-v1.1.xml']] as const) {
    const res = await rawRequest(a.url, path, { method, host: 'autoconfig.alpha.test', verbatim: true });
    assert.equal(res.status, 200, `${method} ${path}`);
    assertForeignAnswer(res, `${method} ${path}`);
  }
  const bare = await withoutHost(a, '/admin');
  assert.match(bare.head, /^HTTP\/1\.1 404/);
  assert.equal(bare.body, '404');
  assert.doesNotMatch(bare.head, /set-cookie|strict-transport-security/i);
  assert.equal(sessions(a), 0);
  // under the portal's own host name the headers stay
  const own = await rawRequest(a.url, '/', { host: 'mailadmin.test' });
  assert.equal(own.headers['strict-transport-security'], 'max-age=31536000');
  assert.equal(own.headers['cross-origin-resource-policy'], 'same-origin');
});

test('a handler that throws under a foreign host answers a plain 500, never the portal page', async () => {
  const a = await app();
  const db = a.deps.db as unknown as { prepare: (...args: unknown[]) => unknown };
  const prepare = db.prepare;
  db.prepare = () => {
    throw new Error('disk gone');
  };
  try {
    const xml = await rawRequest(a.url, AUTOCONFIG, { host: 'autoconfig.alpha.test' });
    assert.equal(xml.status, 500);
    assertForeignAnswer(xml, 'autoconfig');
    assert.equal(xml.text, '500');
    const pox500 = await discover(a, 'autodiscover.alpha.test', pox('carl@alpha.test'));
    assert.equal(pox500.status, 500);
    assertForeignAnswer(pox500, 'autodiscover');
  } finally {
    db.prepare = prepare;
  }
  assert.ok(a.logs.some((l) => l.level === 'error'), 'the error is logged');
});

test('a Host with a trailing dot is the same name; two dots are no name; PUBLIC_URL with a trailing dot works', async () => {
  const a = await app();
  const dot = await rawRequest(a.url, AUTOCONFIG, { host: 'autoconfig.alpha.test.' });
  assert.equal(dot.status, 200);
  assert.match(dot.text, /<emailProvider id="alpha\.test">\s*<domain>alpha\.test<\/domain>/);
  for (const host of ['alpha.test..', 'autoconfig.alpha.test..', 'alpha..test']) {
    const res = await rawRequest(a.url, AUTOCONFIG, { host });
    assert.equal(res.status, 404, host);
    assert.doesNotMatch(res.text, /alpha\.test\./, host);
  }
  const dotted = await app({ PUBLIC_URL: 'https://mailadmin.test.' });
  assert.equal(dotted.config.publicUrl, 'https://mailadmin.test');
  assert.equal((await rawRequest(dotted.url, '/', { host: 'mailadmin.test' })).status, 200);
  assert.equal((await rawRequest(dotted.url, '/', { host: 'mailadmin.test.' })).status, 200);
  assert.match((await rawRequest(dotted.url, AUTOCONFIG, { host: 'autoconfig.alpha.test' })).text, /<documentation url="https:\/\/mailadmin\.test\/setup">/);
});

test('an empty emailaddress falls back to the Host, as if it were absent', async () => {
  const a = await app();
  const res = await rawRequest(a.url, `${AUTOCONFIG}?emailaddress=`, { host: 'autoconfig.alpha.test' });
  assert.equal(res.status, 200);
  assert.match(res.text, /<domain>alpha\.test<\/domain>/);
  assert.equal((await rawRequest(a.url, `${AUTOCONFIG}?emailaddress=%20`, { host: 'autoconfig.alpha.test' })).status, 200);
  assert.equal((await rawRequest(a.url, `${AUTOCONFIG}?emailaddress=`, { host: 'autoconfig.nowhere.test' })).status, 404);
});

test('autodiscover bodies: gzip is read, a chunked body over the limit is 413, an unknown charset is 400', async () => {
  const a = await app();
  const host = 'autodiscover.alpha.test';
  const gz = await rawRequest(a.url, AUTODISCOVER, { method: 'POST', host, headers: { 'content-type': 'text/xml', 'content-encoding': 'gzip' }, body: gzipSync(pox('carl@alpha.test')) });
  assert.equal(gz.status, 200);
  assert.match(gz.text, /<LoginName>carl@alpha\.test<\/LoginName>/);
  const bomb = await rawRequest(a.url, AUTODISCOVER, { method: 'POST', host, headers: { 'content-type': 'text/xml', 'content-encoding': 'gzip' }, body: gzipSync(Buffer.concat([Buffer.from(pox('carl@alpha.test')), Buffer.alloc(5_000_000, 0x20)])) });
  assert.equal(bomb.status, 413, 'the limit counts the inflated bytes');
  const chunked = await rawRequest(a.url, AUTODISCOVER, { method: 'POST', host, headers: { 'content-type': 'text/xml' }, chunks: [pox('carl@alpha.test'), ' '.repeat(6000), ' '.repeat(6000)] });
  assert.equal(chunked.status, 413);
  assertForeignAnswer(chunked, 'chunked');
  const small = await rawRequest(a.url, AUTODISCOVER, { method: 'POST', host, headers: { 'content-type': 'text/xml' }, chunks: [pox('carl@alpha.test'), ' '.repeat(100)] });
  assert.equal(small.status, 200, 'chunked within the limit');
  const charset = await rawRequest(a.url, AUTODISCOVER, { method: 'POST', host, headers: { 'content-type': 'text/xml; charset=klingon' }, body: pox('carl@alpha.test') });
  assert.equal(charset.status, 400);
  assertForeignAnswer(charset, 'charset');
  const encoding = await rawRequest(a.url, AUTODISCOVER, { method: 'POST', host, headers: { 'content-type': 'text/xml', 'content-encoding': 'br2' }, body: pox('carl@alpha.test') });
  assert.equal(encoding.status, 400);
});

test('IPv6 clients count per /64; an IPv4-mapped address counts as the IPv4 address', async () => {
  const a = await app({ TRUSTED_PROXIES: '127.0.0.1', RL_SETUP_PER_IP: '3' });
  const host = 'autoconfig.alpha.test';
  const from = (ip: string) => rawRequest(a.url, AUTOCONFIG, { host, headers: { 'x-forwarded-for': ip } });
  for (let i = 1; i <= 3; i++) assert.equal((await from(`2001:db8:1:1::${i}`)).status, 200);
  assert.equal((await from('2001:db8:1:1:ffff:ffff:ffff:ffff')).status, 429, 'the same /64');
  assert.equal((await from('2001:db8:1:2::1')).status, 200, 'the next /64 is another client');
  for (let i = 0; i < 3; i++) assert.equal((await from('::ffff:198.51.100.7')).status, 200);
  assert.equal((await from('198.51.100.7')).status, 429, 'mapped and plain are one client');
  const keys = (a.deps.db.prepare("SELECT DISTINCT key FROM rate_hits WHERE bucket = 'setup-autoconfig' ORDER BY key").all() as Array<{ key: string }>).map((r) => r.key);
  assert.deepEqual(keys, ['198.51.100.7', '2001:db8:1:1::/64', '2001:db8:1:2::/64']);
});
