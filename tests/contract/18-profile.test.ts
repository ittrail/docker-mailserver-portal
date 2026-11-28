/**
 * Worker contract 1.2.0: profile.sign and the signing part of status.get, with the stack's
 * certificate in certbot's layout (test root → intermediate → mx1.example.test;
 * smtpd_tls_chain_files = live/privkey.pem live/fullchain.pem, symlinks into archive/).
 *
 * The variant cases come last and need no fourth worker: Postfix is made to
 * name no certificate (`postconf -e`, undone byte for byte), or the live/ symlinks are
 * switched to a test-only variant (self-signed, expired) and back. Before each variant's
 * checks and again after switching back, worker-ro is restarted, so its signing status is
 * fresh whether or not profile.sign looks at the certificate afresh; the main worker and the
 * portals are not touched. after() restores everything, also when a case failed, and the
 * file ends only when 993 and 465 serve the stack's own chain again.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../lib/env.js';
import { logs } from '../lib/docker.js';
import { must, readText, writeInPlace } from '../lib/mailserver.js';
import { annaAlphaBeta, callWorker, err, mailboxOf, ok, serverAdmin, system } from '../lib/worker.js';
import {
  assertSignedProfile, LIVE, NAME, NORMAL, pointLiveToStack, pointLiveToVariant, readLinks, restartWorker, STACK_LINKS,
  validUntil, variantCert, waitStackChain,
} from '../lib/certs.js';
import type { SigningStatus } from '@mailadmin/contract';

const RO = { url: ENV.workerReadOnlyUrl };
const MAIN_CF = '/etc/postfix/main.cf';

/** LF and one CRLF line, a tab, non-ASCII text: every byte must come back as it went in. */
const MARKER = 'test.mailadmin.profile.carl';
const PROFILE = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">',
  '<dict>',
  '\t<key>PayloadType</key>',
  '\t<string>Configuration</string>\r',
  '\t<key>PayloadDisplayName</key>',
  '\t<string>Grüße – carl@alpha.test</string>',
  '\t<key>PayloadIdentifier</key>',
  `\t<string>${MARKER}</string>`,
  '</dict>',
  '</plist>',
  '',
].join('\n');

/** The profile padded with spaces before `</plist>` to exactly `bytes` UTF-8 bytes. */
function profileOf(bytes: number): string {
  const pad = bytes - Buffer.byteLength(PROFILE, 'utf8');
  assert.ok(pad >= 0);
  return PROFILE.replace('</plist>', `${' '.repeat(pad)}</plist>`);
}

/** About 30 KB: the profile with an XML comment of `bytes` inside the plist (still signable). */
function profileWithComment(bytes: number): string {
  const line = 'padding for the size case, no meaning. ';
  const text = line.repeat(Math.ceil(bytes / line.length)).slice(0, bytes);
  return PROFILE.replace('</dict>', `\t<!-- ${text} -->\n</dict>`);
}

/* ---------------------------------------------------------------- helpers */

const sign = (profile: string, opts: { url?: string } = {}) => callWorker('profile.sign', system, { profile }, opts);
const signingOf = async (opts: { url?: string } = {}) => ok(await callWorker('status.get', system, {}, opts)).mailserver.signing;

let workerRoRestarted = false;

/** Restart worker-ro (read-only: profile.sign and status.get are not writes) and wait for it. */
async function freshWorkerRo(): Promise<void> {
  workerRoRestarted = true;
  await restartWorker(ENV.workerReadOnlyContainer, ENV.workerReadOnlyUrl);
}

let mainCf0: string | null = null;

after(async () => {
  // Restore whatever a variant case left, whether it passed or not.
  if (mainCf0 !== null && (await readText(MAIN_CF)) !== mainCf0) await writeInPlace(MAIN_CF, mainCf0);
  if ((await readLinks()).join('\n') !== STACK_LINKS.join('\n')) await pointLiveToStack();
  if (mainCf0 !== null) assert.equal(await readText(MAIN_CF), mainCf0, 'main.cf not restored');
  assert.deepEqual(await readLinks(), STACK_LINKS);
  if (workerRoRestarted) {
    await freshWorkerRo();
    assert.deepEqual(await signingOf(RO), NORMAL, 'worker-ro after the restore');
  }
  await waitStackChain();
});

/* ---------------------------------------------------------------- with the stack's certificate */

test('status.get (main worker and worker-ro): signing possible, signer mx1.example.test, validUntil the leaf\'s notAfter, reason null', async () => {
  assert.equal((await must(['postconf', '-h', 'smtpd_tls_chain_files'])).trim(), `${LIVE}/privkey.pem ${LIVE}/fullchain.pem`);
  assert.match(NORMAL.validUntil ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/);
  assert.deepEqual(await signingOf(), NORMAL);
  assert.deepEqual(await signingOf(RO), NORMAL);
  // server_admin sees the same
  assert.deepEqual(ok(await callWorker('status.get', serverAdmin, {})).mailserver.signing, NORMAL);
});

test('profile.sign (system, main worker): base64 DER that verifies against the test root alone with the chain it carries (signed by the stack\'s leaf); the content byte for byte, as one unbroken run; signed attributes, SHA-256; a strict S/MIME verifier refuses it', async (t) => {
  const { signed } = ok(await sign(PROFILE));
  const { certificates } = await assertSignedProfile(signed, PROFILE);
  t.diagnostic(`certificates in the signature: ${certificates} (leaf, intermediate${certificates > 2 ? ', the leaf again' : ''})`);
});

test('profile.sign on the read-only worker works (not a write) and gives the same kind of signature', async () => {
  const { signed } = ok(await sign(PROFILE, RO));
  await assertSignedProfile(signed, PROFILE);
});

test('profile.sign: about 30 KB with a comment inside the plist, and exactly 32768 bytes (UTF-8, not characters), are signed with the profile as one unbroken run; what is no Apple profile → INVALID_INPUT; only the system actor may sign → FORBIDDEN_SCOPE', async () => {
  const large = profileWithComment(30_000);
  assert.ok(Buffer.byteLength(large, 'utf8') > 30_000 && Buffer.byteLength(large, 'utf8') < 32768);
  await assertSignedProfile(ok(await sign(large)).signed, large);
  const max = profileOf(32768);
  assert.ok(max.length < 32768, 'the boundary profile must hold multi-byte characters');
  await assertSignedProfile(ok(await sign(max)).signed, max);
  for (const profile of [
    profileOf(32769),
    PROFILE + 'x'.repeat(32768),
    '-----BEGIN PKCS7-----\nMIIB\n-----END PKCS7-----\n',
    PROFILE.replace('<key>PayloadType</key>', '<key>PayloadKind</key>'),
    PROFILE.replace('<plist version="1.0">', '<list>').replace('</plist>', '</list>'),
    ` ${PROFILE}`,
    PROFILE.replace('Configuration', 'Config\u0000uration'),
    '',
  ]) {
    err(await sign(profile), 'INVALID_INPUT');
  }
  err(await callWorker('profile.sign', system, { profile: 42 as unknown as string }), 'INVALID_INPUT');
  err(await callWorker('profile.sign', system, {} as { profile: string }), 'INVALID_INPUT');
  for (const actor of [serverAdmin, annaAlphaBeta, mailboxOf('carl@alpha.test')]) {
    err(await callWorker('profile.sign', actor, { profile: PROFILE }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  }
});

test('the key and the signature stay out of the worker logs; the profile\'s content too', async () => {
  const { signed } = ok(await sign(PROFILE));
  for (const container of [ENV.workerContainer, ENV.workerReadOnlyContainer]) {
    const text = await logs(container);
    assert.ok(text.length > 0, `${container}: empty log`);
    assert.equal(/BEGIN (RSA |EC )?PRIVATE KEY|BEGIN PKCS7/.test(text), false, `${container}: a key or a signature in the log`);
    assert.equal(text.includes(signed.slice(0, 64)), false, `${container}: the signature in the log`);
    assert.equal(text.includes(MARKER), false, `${container}: the profile in the log`);
  }
});

/* ---------------------------------------------------------------- variants (last; restored in after()) */

test('Postfix names no certificate (smtpd_tls_chain_files emptied with postconf -e): a fresh worker-ro reports no_certificate without signer and end; profile.sign → CONFLICT no_certificate; main.cf back byte for byte', async () => {
  mainCf0 = await readText(MAIN_CF);
  assert.equal((await must(['postconf', '-h', 'smtpd_tls_cert_file'])).trim(), '', 'smtpd_tls_cert_file is set: emptying the chain alone would not leave Postfix without a certificate');
  try {
    await must(['postconf', '-e', 'smtpd_tls_chain_files =']);
    assert.equal((await must(['postconf', '-h', 'smtpd_tls_chain_files'])).trim(), '');
    await freshWorkerRo();
    assert.deepEqual(await signingOf(RO), { possible: false, signer: null, validUntil: null, reason: 'no_certificate' });
    err(await sign(PROFILE, RO), 'CONFLICT', { reason: 'no_certificate' });
  } finally {
    await writeInPlace(MAIN_CF, mainCf0);
  }
  assert.equal(await readText(MAIN_CF), mainCf0);
  await freshWorkerRo();
  assert.deepEqual(await signingOf(RO), NORMAL);
});

for (const variant of ['self-signed', 'expired'] as const) {
  const reason = variant === 'self-signed' ? 'self_signed' : 'expired';
  const cert = variantCert(variant);
  test(`${variant} certificate (live/ symlinks switched to the test variant): a fresh worker-ro reports ${reason} with its signer and end; profile.sign → CONFLICT ${reason}; switched back, signing works again`, async () => {
    const want: SigningStatus = { possible: false, signer: NAME, validUntil: validUntil(cert), reason };
    if (variant === 'expired') assert.equal(want.validUntil, '2025-12-31T23:59:59.000Z');
    try {
      await pointLiveToVariant(variant);
      await freshWorkerRo();
      // Postfix itself now names the variant (the worker reads the certificate through postconf).
      const fp = await must(['sh', '-c', 'set -- $(postconf -h smtpd_tls_chain_files); openssl x509 -in "$2" -noout -fingerprint -sha256', 'sh']);
      assert.match(fp.replace(/^.*=/, '').trim(), new RegExp(`^${cert.fingerprint256}$`, 'i'));
      assert.deepEqual(await signingOf(RO), want);
      err(await sign(PROFILE, RO), 'CONFLICT', { reason });
    } finally {
      await pointLiveToStack();
    }
    await freshWorkerRo();
    assert.deepEqual(await signingOf(RO), NORMAL);
    await assertSignedProfile(ok(await sign(PROFILE, RO)).signed, PROFILE);
  });
}

test('switched back for good: the live/ links and main.cf as the seed left them; 993 and 465 serve the stack\'s chain', async () => {
  assert.deepEqual(await readLinks(), STACK_LINKS);
  if (mainCf0 !== null) assert.equal(await readText(MAIN_CF), mainCf0);
  await waitStackChain();
});
