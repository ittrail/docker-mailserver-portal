/**
 * The public page `/setup` and the start page's fourth way.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, type TestApp } from '../helpers.js';
import type { FakeOptions } from '../fake-worker.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(env: Record<string, string> = {}, fake: FakeOptions = {}): Promise<TestApp> {
  const a = await startApp({ env, fake });
  apps.push(a);
  return a;
}

/** The markup of the element with this testid up to the end of its section. */
function section(body: string, testid: string): string {
  const i = body.indexOf(`data-testid="${testid}"`);
  if (i < 0) return '';
  const end = body.indexOf('</section>', i);
  return body.slice(i, end < 0 ? undefined : end);
}

function text(markup: string): string {
  return markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

test('the start page has a fourth way to /setup, with a second link straight to the Apple profile', async () => {
  const a = await app();
  const res = await a.client().get('/');
  const body = await res.text();
  assert.equal(res.headers.getSetCookie().length, 0, 'the start page still opens no session');
  const ways = body.slice(body.indexOf('data-testid="start-ways"'), body.indexOf('</ul>', body.indexOf('data-testid="start-ways"')));
  assert.equal((ways.match(/<li[ >]/g) ?? []).length, 4);
  assert.match(ways, /<a href="\/setup" data-testid="start-setup">[\s\S]*Mailprogramm einrichten/);
  assert.match(ways, /<a [^>]*href="\/setup#apple"[^>]*data-testid="start-setup-apple"/);
  assert.ok(ways.indexOf('start-setup') > ways.indexOf('start-admin-login'), 'the fourth card');
  assert.doesNotMatch(body, /data-testid="start-webmail"/, 'no webmail link without WEBMAIL_URL');
  const withWebmail = await app({ WEBMAIL_URL: 'https://webmail.host.test' });
  assert.match(await (await withWebmail.client().get('/')).text(), /<a href="https:\/\/webmail\.host\.test" data-testid="start-webmail">Webmail im Browser öffnen<\/a>/);
});

test('/setup needs no session: user name rule, IMAP and SMTP with the recommended entry first; no POP3, no filters by default', async () => {
  const a = await app();
  const res = await a.client().get('/setup');
  const body = await res.text();
  assert.equal(res.status, 200);
  assert.match(body, /<h1>Mailprogramm einrichten<\/h1>/);
  assert.match(text(section(body, 'setup-account')), /Benutzername ist immer die ganze Mailadresse/);
  const imap = section(body, 'setup-imap');
  assert.match(text(imap), /Posteingang \(IMAP\)/);
  const imapEntries = [...imap.matchAll(/data-testid="setup-imap-(\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(imapEntries, ['993', '143']);
  assert.match(text(section(body, 'setup-imap-993')), /Server mx1\.central\.test Port 993 Verschlüsselung SSL\/TLS Anmeldung Passwort, normal Benutzername deine ganze Mailadresse/);
  assert.match(text(section(body, 'setup-imap-143')), /Port 143 Verschlüsselung STARTTLS/);
  assert.match(imap, /data-testid="setup-imap-recommended"/);
  assert.equal((imap.match(/-recommended"/g) ?? []).length, 1, 'one recommended entry');
  assert.ok(imap.indexOf('setup-imap-recommended') < imap.indexOf('setup-imap-143'), 'the recommended entry is the first');
  const smtp = section(body, 'setup-smtp');
  assert.deepEqual([...smtp.matchAll(/data-testid="setup-smtp-(\d+)"/g)].map((m) => m[1]), ['465', '587']);
  assert.match(text(smtp), /Anmeldung/);
  assert.doesNotMatch(body, /data-testid="setup-pop3"|data-testid="setup-sieve"/);
  assert.doesNotMatch(body, /data-testid="setup-webmail"/, 'no webmail link without WEBMAIL_URL');
  assert.match(body, /<a href="\/forgot" data-testid="setup-forgot">/);
  assert.match(text(section(body, 'setup-other')), /Thunderbird/);
  assert.match(body, /<section class="panel" id="apple" data-testid="setup-apple">/);
  assert.match(body, /<form method="post" action="\/setup\/apple" class="form" data-testid="setup-apple-form">/);
  assert.match(body, /name="_csrf" value="[^"]+"/);
  assert.match(body, /name="address"[^>]*data-testid="setup-apple-address"/);
  assert.match(body, /name="displayName"[^>]*maxlength="100"[^>]*data-testid="setup-apple-name"/);
  assert.match(body, /data-testid="setup-apple-submit"/);
  // no fixed widths in the markup (the 360 px check itself is a browser test)
  const main = body.slice(body.indexOf('<main'), body.indexOf('</main>'));
  assert.doesNotMatch(main, /\sstyle=|\swidth=|<table|<pre/);
});

test('POP3, filters and webmail appear when configured, in the configured order', async () => {
  const a = await app({ CLIENT_POP3: '995/tls,110/starttls', CLIENT_SIEVE: '4190/starttls', CLIENT_IMAP: '143/starttls,993/tls', WEBMAIL_URL: 'https://webmail.host.test/' });
  const body = await (await a.client().get('/setup')).text();
  const imap = section(body, 'setup-imap');
  assert.deepEqual([...imap.matchAll(/data-testid="setup-imap-(\d+)"/g)].map((m) => m[1]), ['143', '993']);
  assert.ok(imap.indexOf('setup-imap-recommended') < imap.indexOf('setup-imap-993'));
  const pop3 = section(body, 'setup-pop3');
  assert.match(text(pop3), /Posteingang \(POP3\)/);
  assert.deepEqual([...pop3.matchAll(/data-testid="setup-pop3-(\d+)"/g)].map((m) => m[1]), ['995', '110']);
  const sieve = section(body, 'setup-sieve');
  assert.match(text(sieve), /Filter/);
  assert.match(text(section(body, 'setup-sieve-4190')), /Port 4190 Verschlüsselung STARTTLS/);
  assert.match(body, /<a href="https:\/\/webmail\.host\.test" data-testid="setup-webmail">/);
  assert.ok(body.indexOf('setup-imap"') < body.indexOf('setup-pop3"') && body.indexOf('setup-pop3"') < body.indexOf('setup-smtp"') && body.indexOf('setup-smtp"') < body.indexOf('setup-sieve"'));
});

test('the signer hint: the signer by name when the worker can sign, else "not signed"; never "verified"', async () => {
  const signed = await app();
  const de = await (await signed.client().get('/setup')).text();
  assert.match(text(section(de, 'setup-apple-signed')), /von mail\.host\.test signiert/);
  assert.doesNotMatch(de, /data-testid="setup-apple-unsigned"/);
  assert.deepEqual(signed.fake.callsOf('status.get').map((c) => c.actor.kind), ['system']);
  const enClient = signed.client();
  enClient.cookies.set('lang', 'en');
  const en = await (await enClient.get('/setup')).text();
  assert.match(text(section(en, 'setup-apple-signed')), /signed by mail\.host\.test/);
  assert.equal(signed.fake.callsOf('status.get').length, 1, 'the status is cached');

  const off = await app({ APPLE_PROFILE_SIGNING: 'off' });
  const offBody = await (await off.client().get('/setup')).text();
  assert.match(text(section(offBody, 'setup-apple-unsigned')), /nicht signiert/);
  assert.equal(off.fake.callsOf('status.get').length, 0, 'with off the worker is not asked');

  const cannot = await app({}, { signing: { possible: false, signer: null, validUntil: null, reason: 'self_signed' } });
  assert.match(await (await cannot.client().get('/setup')).text(), /data-testid="setup-apple-unsigned"/);

  const down = await app();
  down.fake.unreachable = true;
  const downRes = await down.client().get('/setup');
  assert.equal(downRes.status, 200, 'the page works without the worker');
  assert.match(await downRes.text(), /data-testid="setup-apple-unsigned"/);

  for (const body of [de, en, offBody]) assert.doesNotMatch(body, /überprüft|verified/i);
});

test('/setup reads correctly in English and with an operator name', async () => {
  const a = await app({ OPERATOR_NAME: 'Example Hosting' });
  const c = a.client();
  c.cookies.set('lang', 'en');
  const body = await (await c.get('/setup')).text();
  assert.match(body, /<h1>Set up a mail app<\/h1>/);
  assert.match(text(section(body, 'setup-imap-993')), /Server mx1\.central\.test Port 993 Encryption SSL\/TLS Authentication Normal password User name your whole mail address/);
  assert.match(body, /data-testid="footer-operator"/);
});

test('without a signer reported by the worker the page names none and claims nothing; the profile is still signed', async () => {
  const a = await app({}, { signing: { possible: true, signer: null, validUntil: null, reason: null } });
  const c = a.client();
  const body = await (await c.get('/setup')).text();
  const apple = section(body, 'setup-apple');
  assert.doesNotMatch(apple, /data-testid="setup-apple-signed"|data-testid="setup-apple-unsigned"/);
  assert.doesNotMatch(text(apple), /signiert|mx1\.central\.test/, 'no guess from MAIL_SERVER_NAME');
  const res = await c.submit('/setup', '/setup/apple', { address: 'carl@alpha.test', displayName: '' });
  assert.equal(res.headers.get('content-type'), 'application/x-apple-aspen-config');
  assert.equal(Buffer.from(await res.arrayBuffer())[0], 0x30, 'signed all the same');
});

test('with the worker down, GET /setup waits at most 1.5 s for the status and asks again only after 30 s', async () => {
  const a = await app();
  a.fake.unreachable = true;
  for (let i = 0; i < 3; i++) {
    const res = await a.client().get('/setup');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /data-testid="setup-apple-unsigned"/);
  }
  const reads = a.fake.callsOf('status.get');
  assert.equal(reads.length, 1, 'the failure is remembered');
  assert.ok(reads[0]!.timeoutMs! <= 1500, `timeout ${reads[0]!.timeoutMs}`);
  a.fake.unreachable = false;
  a.clock.advance(31);
  assert.match(await (await a.client().get('/setup')).text(), /data-testid="setup-apple-signed"/);
  assert.equal(a.fake.callsOf('status.get').length, 2);
});

test('"empfohlen" only where a service offers more than one entry', async () => {
  const a = await app({ CLIENT_POP3: '995/tls', CLIENT_SIEVE: '4190/starttls', CLIENT_SMTP: '587/starttls' });
  const body = await (await a.client().get('/setup')).text();
  assert.match(section(body, 'setup-imap'), /data-testid="setup-imap-recommended"/, 'IMAP has two');
  for (const service of ['pop3', 'smtp', 'sieve']) {
    assert.match(body, new RegExp(`data-testid="setup-${service}-\\d+"`), service);
    assert.doesNotMatch(body, new RegExp(`data-testid="setup-${service}-recommended"`), service);
  }
});
