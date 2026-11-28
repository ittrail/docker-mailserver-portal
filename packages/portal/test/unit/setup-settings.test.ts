/**
 * What the portal tells mail apps, and the two short caches behind the public
 * setup routes: the hosted domains and the signing status.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientSettings, createHostedDomains, createSigningStatus, SETUP_CACHE_SECONDS, SIGN_PER_MINUTE, SIGNING_FAILURE_SECONDS, SIGNING_STATUS_TIMEOUT_MS } from '../../src/setup/settings.js';
import { FakeWorker } from '../fake-worker.js';
import { TestClock, testConfig } from '../helpers.js';

test('clientSettings: the server name and the endpoints in their configured order', () => {
  const plain = clientSettings(testConfig());
  assert.deepEqual(plain, {
    server: 'mx1.central.test',
    imap: [{ port: 993, security: 'tls' }, { port: 143, security: 'starttls' }],
    pop3: [],
    smtp: [{ port: 465, security: 'tls' }, { port: 587, security: 'starttls' }],
    sieve: [],
  });
  const full = clientSettings(testConfig({ MAIL_SERVER_NAME: 'MX.Host.Test.', CLIENT_IMAP: '143/starttls', CLIENT_POP3: '995/tls', CLIENT_SMTP: '587/starttls,465/tls', CLIENT_SIEVE: '4190/starttls' }));
  assert.deepEqual(full, {
    server: 'mx.host.test',
    imap: [{ port: 143, security: 'starttls' }],
    pop3: [{ port: 995, security: 'tls' }],
    smtp: [{ port: 587, security: 'starttls' }, { port: 465, security: 'tls' }],
    sieve: [{ port: 4190, security: 'starttls' }],
  });
  assert.equal(SETUP_CACHE_SECONDS, 300);
});

function setup() {
  const clock = new TestClock(Date.parse('2026-11-27T10:00:00Z'));
  const fake = new FakeWorker({ clock: clock.now });
  return { clock, fake, hosted: createHostedDomains(fake, clock.now), signing: createSigningStatus(fake, clock.now) };
}

test('hosted domains: asked as the system, once per 300 s, any case and a trailing dot', async () => {
  const { clock, fake, hosted } = setup();
  assert.equal(await hosted.has('alpha.test'), true);
  assert.equal(await hosted.has('ALPHA.Test.'), true);
  assert.equal(await hosted.has('zeta.test'), true, 'a domain with only aliases is hosted too');
  assert.equal(await hosted.has('nowhere.test'), false);
  assert.equal(await hosted.has(''), false);
  assert.equal(fake.callsOf('domains.list').length, 1);
  assert.deepEqual(fake.callsOf('domains.list')[0]!.actor, { kind: 'system', id: 'portal' });
  assert.ok(fake.callsOf('domains.list')[0]!.timeoutMs! <= 10_000, 'a public page does not wait 70 s');
  clock.advance(299);
  await hosted.has('alpha.test');
  assert.equal(fake.callsOf('domains.list').length, 1);
  clock.advance(2);
  fake.state.mailboxes.push({ ...fake.state.mailboxes[0]!, address: 'new@new.test' });
  assert.equal(await hosted.has('new.test'), true, 'read again after 300 s');
  assert.equal(fake.callsOf('domains.list').length, 2);
});

test('hosted domains: parallel requests share one worker call', async () => {
  const { fake, hosted } = setup();
  fake.taskLatencyMs['domains.list'] = 30;
  const answers = await Promise.all([hosted.has('alpha.test'), hosted.has('beta.test'), hosted.has('nowhere.test')]);
  assert.deepEqual(answers, [true, true, false]);
  assert.equal(fake.callsOf('domains.list').length, 1);
});

test('hosted domains: a failing worker keeps the last list; with nothing cached the call throws', async () => {
  const { clock, fake, hosted } = setup();
  fake.failNext('domains.list', 'unreachable');
  await assert.rejects(hosted.has('alpha.test'), /unreachable/);
  assert.equal(await hosted.has('alpha.test'), true, 'the next request asks again');
  clock.advance(301);
  fake.unreachable = true;
  assert.equal(await hosted.has('alpha.test'), true, 'stale list rather than no answer');
  assert.equal(await hosted.has('nowhere.test'), false);
  fake.unreachable = false;
  const before = fake.callsOf('domains.list').length;
  await hosted.has('alpha.test');
  assert.equal(fake.callsOf('domains.list').length, before + 1, 'a stale list is refreshed on the next request');
  await hosted.has('alpha.test');
  assert.equal(fake.callsOf('domains.list').length, before + 1);
});

test('signing status: from status.get as the system, cached 300 s, null when unknown', async () => {
  const { clock, fake, signing } = setup();
  assert.deepEqual(await signing.get(), { possible: true, signer: 'mail.host.test', validUntil: '2027-02-25T12:00:00.000Z', reason: null });
  fake.signing = { possible: false, signer: null, validUntil: null, reason: 'self_signed' };
  clock.advance(100);
  assert.equal((await signing.get())?.possible, true, 'still cached');
  assert.equal(fake.callsOf('status.get').length, 1);
  assert.deepEqual(fake.callsOf('status.get')[0]!.actor, { kind: 'system', id: 'portal' });
  clock.advance(201);
  assert.equal((await signing.get())?.possible, false);
  const fresh = setup();
  fresh.fake.unreachable = true;
  assert.equal(await fresh.signing.get(), null, 'never throws');
});

test('the status read has a short timeout, and a failed read is remembered 30 s', async () => {
  const { clock, fake, signing } = setup();
  fake.unreachable = true;
  assert.equal(await signing.get(), null);
  assert.ok(fake.callsOf('status.get')[0]!.timeoutMs! <= SIGNING_STATUS_TIMEOUT_MS, 'the overview pattern: 1500 ms');
  assert.equal(SIGNING_STATUS_TIMEOUT_MS, 1500);
  assert.equal(SIGNING_FAILURE_SECONDS, 30);
  fake.unreachable = false;
  clock.advance(29);
  assert.equal(await signing.get(), null, 'still remembered as failed');
  assert.equal(fake.callsOf('status.get').length, 1);
  clock.advance(2);
  assert.equal((await signing.get())?.possible, true, 'asked again after 30 s');
  assert.equal(fake.callsOf('status.get').length, 2);
});

test('forget() drops the cached status; peek() never asks the worker', async () => {
  const { fake, signing } = setup();
  assert.equal(signing.peek(), null, 'nothing read yet');
  assert.equal(fake.callsOf('status.get').length, 0);
  await signing.get();
  assert.equal(signing.peek()?.signer, 'mail.host.test');
  signing.forget();
  assert.equal(signing.peek(), null, 'a failed sign ends the claim');
  fake.signing = { possible: false, signer: null, validUntil: null, reason: 'expired' };
  assert.equal((await signing.get())?.possible, false, 'the next read is a fresh one');
  assert.equal(fake.callsOf('status.get').length, 2);
});

test('the signing budget: at most 60 signs a minute across all clients; one warning a minute at most', () => {
  const { clock, signing } = setup();
  assert.equal(SIGN_PER_MINUTE, 60);
  for (let i = 0; i < 60; i++) assert.deepEqual(signing.takeSign(), { ok: true }, `sign ${i + 1}`);
  assert.deepEqual(signing.takeSign(), { ok: false, warn: true });
  assert.deepEqual(signing.takeSign(), { ok: false, warn: false }, 'no second warning in the same minute');
  clock.advance(30);
  assert.deepEqual(signing.takeSign(), { ok: false, warn: false });
  clock.advance(31);
  assert.deepEqual(signing.takeSign(), { ok: true }, 'a minute after the first signs, there is room again');
  for (let i = 0; i < 59; i++) signing.takeSign();
  assert.deepEqual(signing.takeSign(), { ok: false, warn: true }, 'a new minute, a new warning');
});
