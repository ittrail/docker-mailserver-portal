/**
 * POST /setup/apple. The same neutral
 * answer for every refusal, never a word about mailboxes, no cookie on the profile.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type Client, type TestApp } from '../helpers.js';
import { fakeSignature, unwrapFakeSignature, type FakeOptions } from '../fake-worker.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(env: Record<string, string> = {}, fake: FakeOptions = {}): Promise<TestApp> {
  const a = await startApp({ env, fake });
  apps.push(a);
  return a;
}

async function ask(c: Client, address: string, displayName = ''): Promise<Response> {
  return c.submit('/setup', '/setup/apple', { address, displayName });
}

function plistText(bytes: Buffer): string {
  return unwrapFakeSignature(bytes) ?? bytes.toString('utf8');
}

/** What came back: the fake worker's signature, or the plain XML. */
async function kindOf(res: Response): Promise<'signed' | 'unsigned' | 'other'> {
  const bytes = Buffer.from(await res.arrayBuffer());
  if (res.headers.get('content-type') !== 'application/x-apple-aspen-config') return 'other';
  if (unwrapFakeSignature(bytes) !== null) return 'signed';
  return bytes.toString('utf8').startsWith('<?xml version="1.0" encoding="UTF-8"?>') ? 'unsigned' : 'other';
}

test('a hosted domain gets a signed profile: the headers of a download, no cookie, the address in mixed case and with spaces', async () => {
  const a = await app({ OPERATOR_NAME: 'Example Hosting' });
  const c = a.client();
  const res = await ask(c, '  Carl@Alpha.TEST ', 'Carl Beispiel');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/x-apple-aspen-config');
  assert.equal(res.headers.get('content-disposition'), 'attachment; filename="carl@alpha.test.mobileconfig"');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.getSetCookie().length, 0, 'no cookie on the profile answer');
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.ok(unwrapFakeSignature(bytes) !== null, 'the bytes the worker signed');
  const xml = plistText(bytes);
  assert.ok(bytes.equals(fakeSignature(xml)), 'delivered exactly as the worker signed it');
  assert.match(xml, /<string>com\.apple\.mail\.managed<\/string>/);
  assert.match(xml, /<key>EmailAddress<\/key>\s*<string>carl@alpha\.test<\/string>/);
  assert.match(xml, /<key>EmailAccountName<\/key>\s*<string>Carl Beispiel<\/string>/);
  assert.match(xml, /<key>PayloadOrganization<\/key>\s*<string>Example Hosting<\/string>/);
  assert.match(xml, /<key>IncomingMailServerHostName<\/key>\s*<string>mx1\.central\.test<\/string>/);
  const sign = a.fake.callsOf('profile.sign');
  assert.equal(sign.length, 1);
  assert.deepEqual(sign[0]!.actor, { kind: 'system', id: 'portal' });
  assert.equal(sign[0]!.params.profile, xml, 'the worker got exactly the unsigned profile');
  assert.deepEqual(a.fake.callsOf('domains.list').map((x) => x.actor.kind), ['system']);
  assert.equal(a.fake.writeCalls().length, 0);
  for (const line of a.rawLogs) assert.ok(!line.includes('carl@alpha.test'), `the address is not logged: ${line}`);
});

test('every refusal: the same neutral message, status 200, and no worker call that names a mailbox', async () => {
  const a = await app();
  const c = a.client();
  const inputs: Array<[string, string]> = [
    ['carl@nowhere.test', ''],
    ['a@b', ''],
    [`${'x'.repeat(290)}@alpha.test`, ''],
    ['Name <carl@alpha.test>', ''],
    ['carl@alpha.test, dora@alpha.test', ''],
    ['', ''],
    ['carl', ''],
    ['carl@alpha.test', 'x'.repeat(101)],
    ['carl@alpha.test', 'Carl\u0007'],
    ['carl@alpha.test', 'Carl\nBcc: x'],
  ];
  const messages = new Set<string>();
  for (const [address, displayName] of inputs) {
    const res = await ask(c, address, displayName);
    const body = await res.text();
    assert.equal(res.status, 200, JSON.stringify(address));
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
    const m = /data-testid="setup-apple-refused"><p>([^<]*)<\/p>/.exec(body);
    assert.ok(m, `refused: ${JSON.stringify([address, displayName])}`);
    messages.add(m[1]!);
    assert.doesNotMatch(body, /Postfach (gibt es|existiert)|unbekannt/i);
    assert.match(body, /data-testid="setup-apple-form"/, 'the form stays');
  }
  assert.equal(messages.size, 1, 'one message for all');
  assert.equal(a.fake.callsOf('profile.sign').length, 0);
  for (const call of a.fake.calls) {
    assert.ok(['domains.list', 'status.get'].includes(call.task), call.task);
    assert.doesNotMatch(JSON.stringify(call.params), /@/);
  }
});

test('the 31st request in the window gets 429 with Retry-After; another client address does not', async () => {
  const a = await app({ TRUSTED_PROXIES: '127.0.0.1' });
  const c = a.client({ 'x-forwarded-for': '203.0.113.50' });
  const token = await c.csrf('/setup');
  for (let i = 0; i < 30; i++) {
    const res = await c.post('/setup/apple', { _csrf: token, address: 'carl@nowhere.test', displayName: '' });
    assert.equal(res.status, 200, `request ${i + 1}`);
    await res.text();
  }
  const limited = await c.post('/setup/apple', { _csrf: token, address: 'carl@alpha.test', displayName: '' });
  assert.equal(limited.status, 429);
  const wait = Number(limited.headers.get('retry-after'));
  assert.ok(wait > 0 && wait <= 900, `Retry-After ${wait}`);
  const body = await limited.text();
  assert.match(body, /data-testid="setup-limited"/);
  assert.match(body, /15 Minuten/);
  assert.equal(a.fake.callsOf('profile.sign').length, 0);
  a.clock.advance(901);
  const later = await c.post('/setup/apple', { _csrf: token, address: 'carl@alpha.test', displayName: '' });
  assert.equal(later.status, 200);
  assert.equal(later.headers.get('content-type'), 'application/x-apple-aspen-config');
  const other = a.client({ 'x-forwarded-for': '203.0.113.51' });
  assert.equal((await ask(other, 'carl@alpha.test')).status, 200);
});

test('worker down and no domain list yet: the "try again later" answer, not a 500; a cached list keeps working', async () => {
  const a = await app();
  a.fake.unreachable = true;
  const c = a.client();
  const res = await ask(c, 'carl@alpha.test');
  assert.equal(res.status, 503);
  const body = await res.text();
  assert.match(body, /data-testid="setup-apple-later"/);
  assert.match(body, /data-testid="setup-imap"/, 'the manual settings are still on the page');
  a.fake.unreachable = false;
  assert.equal((await ask(c, 'carl@alpha.test')).status, 200);
  a.clock.advance(400);
  a.fake.unreachable = true;
  const stale = await ask(c, 'carl@alpha.test');
  assert.equal(stale.status, 200, 'the last list is used while the worker is down');
  assert.equal(stale.headers.get('content-type'), 'application/x-apple-aspen-config');
});

test('APPLE_PROFILE_SIGNING=off: unsigned, and the worker is never asked to sign', async () => {
  const a = await app({ APPLE_PROFILE_SIGNING: 'off' });
  const res = await ask(a.client(), 'carl@alpha.test');
  assert.equal(res.status, 200);
  const text = Buffer.from(await res.arrayBuffer()).toString('utf8');
  assert.ok(text.startsWith('<?xml version="1.0" encoding="UTF-8"?>'), 'plain XML');
  assert.equal(a.fake.callsOf('profile.sign').length, 0);
  assert.equal(a.fake.callsOf('status.get').length, 0);
});

test('when the worker cannot sign, or signing fails, the profile goes out unsigned with one warn line', async () => {
  const cannot = await app({}, { signing: { possible: false, signer: null, validUntil: null, reason: 'expired' } });
  const r1 = await ask(cannot.client(), 'carl@alpha.test');
  assert.ok(Buffer.from(await r1.arrayBuffer()).toString('utf8').startsWith('<?xml'));
  assert.equal(cannot.fake.callsOf('profile.sign').length, 0, 'the cached status says no');

  const fails = await app();
  const c = fails.client();
  await c.get('/setup'); // the status is cached as "possible"
  fails.fake.failNext('profile.sign', { code: 'CONFLICT', message: 'certificate gone', details: { reason: 'no_certificate' } });
  const r2 = await ask(c, 'carl@alpha.test');
  assert.equal(r2.status, 200);
  assert.equal(r2.headers.get('content-type'), 'application/x-apple-aspen-config');
  assert.ok(Buffer.from(await r2.arrayBuffer()).toString('utf8').startsWith('<?xml'), 'unsigned');
  const warns = fails.logs.filter((l) => l.level === 'warn' && /unsigned/.test(l.msg));
  assert.equal(warns.length, 1);
  assert.ok(!JSON.stringify(warns[0]).includes('carl@alpha.test'), 'no address in the log line');

  fails.fake.failNext('profile.sign', 'unreachable');
  const r3 = await ask(c, 'dora@alpha.test');
  assert.ok(Buffer.from(await r3.arrayBuffer()).toString('utf8').startsWith('<?xml'));
  assert.equal(fails.logs.filter((l) => l.level === 'warn' && /unsigned/.test(l.msg)).length, 2);
});

test('the profile route needs the CSRF token like /forgot', async () => {
  const a = await app();
  const res = await a.client().post('/setup/apple', { address: 'carl@alpha.test', displayName: '' });
  assert.equal(res.status, 403);
  assert.match(await res.text(), /data-testid="error-csrf"/);
  assert.equal(a.fake.calls.length, 0);
});

test('an answer that is no signature of this profile goes out unsigned, one warn line each', async () => {
  const a = await app({ RL_SETUP_PER_IP: '1000' });
  const c = a.client();
  const answers: Array<[string, (profile: string) => unknown]> = [
    ['no base64', () => '!!!!'],
    ['empty', () => ''],
    ['PEM text', () => '-----BEGIN PKCS7-----\nAAAA\n-----END PKCS7-----'],
    ['a number', () => 42],
    ['null', () => null],
    ['the plain profile', (p) => Buffer.from(p, 'utf8').toString('base64')],
    ['a DER head without the profile', () => Buffer.from([0x30, 0x80, 1, 2, 3, 0, 0]).toString('base64')],
    ['a signature of another profile', (p) => fakeSignature(p.replace(/carl@alpha\.test/g, 'dora@alpha.test')).toString('base64')],
  ];
  let warns = 0;
  for (const [label, answer] of answers) {
    a.fake.signAnswer = answer;
    const res = await ask(c, 'carl@alpha.test');
    assert.equal(res.status, 200, label);
    assert.equal(await kindOf(res), 'unsigned', label);
    const now = a.logs.filter((l) => l.level === 'warn' && l.msg === 'apple profile sent unsigned').length;
    assert.equal(now, warns + 1, `one warn line: ${label}`);
    warns = now;
  }
  assert.equal(a.logs.filter((l) => l.level === 'warn').length, warns, 'no other warn line');
  a.fake.signAnswer = null;
  assert.equal(await kindOf(await ask(c, 'carl@alpha.test')), 'signed', 'a real signature still goes out');
});

test('a failed sign ends the claim on /setup; it comes back only with a fresh status that says possible', async () => {
  const a = await app();
  const c = a.client();
  const hint = async (): Promise<string> => {
    const body = await (await c.get('/setup')).text();
    return /data-testid="setup-apple-signed"/.test(body) ? 'signed' : /data-testid="setup-apple-unsigned"/.test(body) ? 'unsigned' : 'none';
  };
  assert.equal(await hint(), 'signed');
  assert.equal(a.fake.callsOf('status.get').length, 1);
  // the certificate expired after the status was cached
  a.fake.signing = { possible: false, signer: null, validUntil: null, reason: 'expired' };
  assert.equal(await kindOf(await ask(c, 'carl@alpha.test')), 'unsigned');
  assert.equal(await hint(), 'unsigned', 'the cached "possible" is gone; a fresh status says no');
  assert.equal(a.fake.callsOf('status.get').length, 2);
  a.fake.signing = { possible: true, signer: 'mail.host.test', validUntil: '2027-02-25T12:00:00.000Z', reason: null };
  a.clock.advance(301);
  assert.equal(await hint(), 'signed', 'a fresh status that says possible claims again');
  // a sign that fails while the status still says possible: the page reads the status afresh
  a.fake.failNext('profile.sign', 'unreachable');
  const before = a.fake.callsOf('status.get').length;
  assert.equal(await kindOf(await ask(c, 'carl@alpha.test')), 'unsigned');
  await hint();
  assert.equal(a.fake.callsOf('status.get').length, before + 1, 'not the cached claim');
});

test('a limited POST asks the worker nothing, even when the caches have run out', async () => {
  const a = await app({ RL_SETUP_PER_IP: '1' });
  const c = a.client();
  const token = await c.csrf('/setup');
  await (await c.post('/setup/apple', { _csrf: token, address: 'x@nowhere.test', displayName: '' })).text();
  a.clock.advance(301);
  const before = a.fake.calls.length;
  const res = await c.post('/setup/apple', { _csrf: token, address: 'carl@alpha.test', displayName: '' });
  assert.equal(res.status, 429);
  assert.match(await res.text(), /data-testid="setup-limited"/);
  assert.deepEqual(a.fake.calls.slice(before).map((x) => x.task), []);
});

test('a display name counts characters, not UTF-16 units; characters a device rejects or that turn text around are refused', async () => {
  const a = await app({ RL_SETUP_PER_IP: '1000', APPLE_PROFILE_SIGNING: 'off' });
  const c = a.client();
  const ok = await ask(c, 'carl@alpha.test', '\u{1F600}'.repeat(100));
  assert.equal(await kindOf(ok), 'unsigned', '100 characters (200 UTF-16 units) are fine');
  const bidi = ['‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩'];
  for (const name of ['\u{1F600}'.repeat(101), 'Carl￾', 'Carl￿', ...bidi.map((ch) => `Carl${ch}X`)]) {
    const res = await ask(c, 'carl@alpha.test', name);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /data-testid="setup-apple-refused"/, JSON.stringify(name));
    assert.doesNotMatch(body, /[￾￿‪-‮⁦-⁩]/, 'not echoed into the form either');
  }
});

test('signing as a whole: at most 60 profiles a minute go to profile.sign; beyond that unsigned, one warn line a minute', async () => {
  const a = await app({ RL_SETUP_PER_IP: '1000' });
  const c = a.client();
  const token = await c.csrf('/setup');
  const post = async () => kindOf(await c.post('/setup/apple', { _csrf: token, address: 'carl@alpha.test', displayName: '' }));
  for (let i = 0; i < 60; i++) assert.equal(await post(), 'signed', `profile ${i + 1}`);
  assert.equal(await post(), 'unsigned');
  assert.equal(await post(), 'unsigned');
  assert.equal(a.fake.callsOf('profile.sign').length, 60, 'the worker is not asked beyond the limit');
  const warns = a.logs.filter((l) => l.level === 'warn');
  assert.equal(warns.length, 1, JSON.stringify(warns));
  assert.equal(warns[0]!.msg, 'apple profile sent unsigned');
  assert.equal(warns[0]!.reason, 'sign_limit');
  a.clock.advance(61);
  assert.equal(await post(), 'signed', 'a minute later there is room again');
});
