/**
 * Signing end to end, through the edge as a
 * device downloads it:
 *   - `portal` (APPLE_PROFILE_SIGNING=auto): the profile is signed with the stack's certificate
 *     and verifies against the test CA with the chain it carries; /setup names the signer;
 *   - `portal-ro` (APPLE_PROFILE_SIGNING=off): the plain XML, /setup says "not signed", and the
 *     worker behind it signs nothing;
 *   - with a certificate variant active (the live/ switch of contract/18-profile): the portal
 *     sends the profile unsigned with one warn line, and /setup stops naming a signer after
 *     that failed attempt.
 *
 * For the variant case the main portal is restarted first (its signing status cache, 300 s,
 * starts empty and is filled by one GET /setup), then the live/ links are switched and the
 * main worker is restarted (its own signing status cache starts empty, so it reports what is
 * there now). The live/ switch does not wait for Postfix and Dovecot here: the worker reads
 * the certificate Postfix names at sign time. after() switches back, waits until 993 and 465
 * serve the stack's own chain, and restarts the main worker and the main portal again, so the
 * next file finds both with the stack's certificate and fresh caches.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../lib/env.js';
import { logs } from '../lib/docker.js';
import { must } from '../lib/mailserver.js';
import { has, PORTAL_CONTAINER, PORTAL_RO_URL, restartPortal, section, text } from '../lib/portal.js';
import { newSession } from '../lib/signin.js';
import { appleProfile } from '../lib/setup.js';
import { assertSignatureOf, LIVE, NAME, readLinks, restartWorker, STACK_LINKS, VARIANT, waitStackChain, pointLiveToStack } from '../lib/certs.js';

const ADDRESS = 'carl@alpha.test';

interface Line { msg: string; level?: string; [k: string]: unknown }
async function portalLog(container: string, sinceSec: number): Promise<{ raw: string; lines: Line[] }> {
  const raw = await logs(container, { since: sinceSec });
  const lines = raw.split('\n').filter((l) => l.startsWith('{')).flatMap((l) => {
    try {
      return [JSON.parse(l) as Line];
    } catch {
      return [];
    }
  });
  return { raw, lines };
}

/** What /setup says about signing: the signer named, "not signed", or nothing. */
async function signingClaim(base: string): Promise<{ signed: string | null; unsigned: boolean }> {
  const r = await newSession(base).get('/setup');
  assert.equal(r.status, 200);
  const signed = has(r.body, 'setup-apple-signed') ? text(section(r.body, 'setup-apple-signed') ?? '') : null;
  return { signed, unsigned: has(r.body, 'setup-apple-unsigned') };
}

const signedCount = async (container: string) => ((await logs(container)).match(/"profile signed"/g) ?? []).length;

let variantUsed = false;

after(async () => {
  if (!variantUsed) return;
  if ((await readLinks()).join('\n') !== STACK_LINKS.join('\n')) await pointLiveToStack();
  assert.deepEqual(await readLinks(), STACK_LINKS);
  await waitStackChain();
  await restartWorker(ENV.workerContainer, ENV.workerUrl);
  await restartPortal(PORTAL_CONTAINER, ENV.portalUrl);
  const claim = await signingClaim(ENV.portalUrl);
  assert.ok(claim.signed?.includes(NAME), `after the restore /setup does not name the signer: ${JSON.stringify(claim)}`);
});

test('portal: /setup names the signer; the downloaded profile is signed with the stack\'s certificate and verifies against the test CA with the chain it carries', async () => {
  const claim = await signingClaim(ENV.portalUrl);
  assert.ok(claim.signed, '/setup names no signer');
  assert.ok(claim.signed.includes(NAME), `the signer named: ${claim.signed}`);
  assert.equal(claim.unsigned, false);

  const r = await appleProfile({ address: ADDRESS, displayName: 'Carl Beispiel' });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/x-apple-aspen-config');
  assert.equal(r.headers.get('content-disposition'), `attachment; filename="${ADDRESS}.mobileconfig"`);
  assert.equal(r.kind, 'signed', `the profile is not signed (first byte 0x${r.bytes[0]?.toString(16)})`);
  assert.ok(r.plist, 'no profile inside the signature');
  await assertSignatureOf(r.bytes, r.plist);
  assert.match(r.plist, new RegExp(`<key>EmailAddress</key>\\s*<string>${ADDRESS}</string>`));
  assert.match(r.plist, /<key>IncomingMailServerHostName<\/key>\s*<string>mx1\.example\.test<\/string>/);
  assert.match(r.plist, /<key>PayloadOrganization<\/key>\s*<string>Example Hosting<\/string>/);
  assert.equal(/password/i.test(r.plist.replace(/EmailAuthPassword|OutgoingPasswordSameAsIncomingPassword/g, '')), false, 'the profile carries a password key');
});

test('portal-ro (APPLE_PROFILE_SIGNING=off): /setup says "not signed"; the profile is the plain XML, the same bytes each time; the worker behind it signs nothing', async () => {
  const claim = await signingClaim(PORTAL_RO_URL);
  assert.equal(claim.signed, null, `portal-ro names a signer: ${claim.signed}`);
  assert.equal(claim.unsigned, true);
  const before = await signedCount(ENV.workerReadOnlyContainer);
  const a = await appleProfile({ address: ADDRESS, displayName: 'Carl Beispiel' }, { base: PORTAL_RO_URL });
  const b = await appleProfile({ address: ADDRESS, displayName: 'Carl Beispiel' }, { base: PORTAL_RO_URL });
  for (const r of [a, b]) {
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/x-apple-aspen-config');
    assert.equal(r.kind, 'plain');
    assert.ok(r.bytes.toString('utf8').startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist'), 'not the plain XML');
  }
  assert.ok(a.bytes.equals(b.bytes), 'the same input gave other bytes');
  assert.equal(await signedCount(ENV.workerReadOnlyContainer), before, 'worker-ro signed although signing is off');
});

test('self-signed certificate active: the portal sends the profile unsigned (one warn line, CONFLICT self_signed, no address in it) and /setup stops naming a signer after that failed attempt', async () => {
  variantUsed = true;
  // A fresh portal: its signing status is read by the next GET /setup and kept 300 s.
  await restartPortal(PORTAL_CONTAINER, ENV.portalUrl);
  const since = Math.floor(Date.now() / 1000) - 1;
  const t0 = Date.now();
  const before = await signingClaim(ENV.portalUrl);
  assert.ok(before.signed?.includes(NAME), `before the switch /setup names no signer: ${JSON.stringify(before)}`);

  // The variant, by atomic renames (not waiting for Postfix/Dovecot), and a worker with an empty signing cache.
  await must([
    'sh', '-c',
    'set -e; cd "$1"; ln -sfn "$2/fullchain.pem" .fullchain.tmp-test; ln -sfn "$2/privkey.pem" .privkey.tmp-test; mv -fT .fullchain.tmp-test fullchain.pem; mv -fT .privkey.tmp-test privkey.pem',
    'sh', LIVE, VARIANT('self-signed'),
  ]);
  await restartWorker(ENV.workerContainer, ENV.workerUrl);
  const signedBefore = await signedCount(ENV.workerContainer);

  const r = await appleProfile({ address: ADDRESS, displayName: 'Carl Beispiel' });
  assert.ok(Date.now() - t0 < 280_000, `the portal's cached status may have expired before the download (${Date.now() - t0} ms): the case did not test a failed attempt`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'application/x-apple-aspen-config');
  assert.equal(r.kind, 'plain', 'a profile signed with a self-signed certificate went out');
  assert.ok(r.plist?.includes(`<string>${ADDRESS}</string>`));
  assert.equal(await signedCount(ENV.workerContainer), signedBefore, 'the worker signed with the self-signed certificate');

  const { raw, lines } = await portalLog(PORTAL_CONTAINER, since);
  const warns = lines.filter((l) => l.msg === 'apple profile sent unsigned');
  assert.equal(warns.length, 1, `warn lines: ${JSON.stringify(warns)}`);
  assert.equal(warns[0]!.level, 'warn');
  assert.equal(warns[0]!.errorCode, 'CONFLICT');
  assert.equal(warns[0]!.reason, 'self_signed');
  assert.equal(raw.includes(ADDRESS), false, 'the portal log names the address');

  const afterwards = await signingClaim(ENV.portalUrl);
  assert.equal(afterwards.signed, null, `/setup still names a signer after the failed attempt: ${afterwards.signed}`);
  assert.equal(afterwards.unsigned, true, '/setup does not say "not signed"');
  // and the next download goes out unsigned without asking the worker to sign
  const again = await appleProfile({ address: ADDRESS });
  assert.equal(again.kind, 'plain');
  assert.equal(await signedCount(ENV.workerContainer), signedBefore);
  assert.equal((await portalLog(PORTAL_CONTAINER, since)).lines.filter((l) => l.msg === 'apple profile sent unsigned').length, 1, 'a second sign was tried while the status says not possible');
});
