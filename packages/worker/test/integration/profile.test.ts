import test from 'node:test';
import assert from 'node:assert/strict';
import type { Actor, WorkerStatus } from '@mailadmin/contract';
import { TaskError } from '../../src/http/errors.js';
import { integration, type Integration } from './helpers.js';

/**
 * Signing with the stack's certificate: a throw-away root CA → intermediate → leaf
 * `mail.wdev.test` (server authentication only, like a public certificate), made by the
 * seed in the config volume and wired in with SSL_TYPE=manual. The worker runs read-only:
 * signing changes nothing, so it must work there.
 */
const i = integration({ WORKER_READ_ONLY: 'true' });
const system: Actor = { kind: 'system', id: 'portal' };
const CA = '/tmp/docker-mailserver/ssl/ca.pem';
/** Where the image puts the key and the chain for SSL_TYPE=manual (smtpd_tls_chain_files). */
const KEY = '/etc/dms/tls/key';
const CHAIN = '/etc/dms/tls/cert';

/** LF and one CRLF line, a tab, non-ASCII text: every byte must come back as it went in. */
const PROFILE = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">',
  '<dict>',
  '\t<key>PayloadType</key>',
  '\t<string>Configuration</string>\r',
  '\t<key>PayloadDisplayName</key>',
  '\t<string>Grüße – kai@kappa.test</string>',
  '\t<key>PayloadIdentifier</key>',
  '\t<string>test.wdev.mail.kai</string>',
  '</dict>',
  '</plist>',
  '',
].join('\n');

/** openssl inside the mailserver with binary stdin and stdout. */
function openssl(it: Integration, args: string[], der: Buffer) {
  return it.shell.exec(['openssl', ...args], { stdin: der.toString('latin1'), encoding: 'latin1', timeoutMs: 60_000 });
}

test('signing with the mailserver certificate', { timeout: 300_000 }, async (t) => {
  await t.test('Postfix names key and chain; status.get reports signer and end of validity', async () => {
    assert.equal((await i.sh(['postconf', '-xh', 'smtpd_tls_chain_files'])).stdout.trim(), `${KEY} ${CHAIN}`);
    const end = (await i.sh(['openssl', 'x509', '-in', CHAIN, '-noout', '-enddate', '-dateopt', 'iso_8601'])).stdout.trim();
    const m = /^notAfter=(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)Z$/.exec(end);
    assert.ok(m, end);
    const st = (await i.run('status.get', system)) as WorkerStatus;
    assert.deepEqual(st.mailserver.signing, { possible: true, signer: 'mail.wdev.test', validUntil: `${m[1]}T${m[2]}.000Z`, reason: null });
  });

  await t.test('profile.sign: verifies against the test CA with the chain it carries; the content is byte-identical', async () => {
    const { signed } = (await i.run('profile.sign', system, { profile: PROFILE })) as { signed: string };
    const der = Buffer.from(signed, 'base64');
    assert.equal(der.toString('base64'), signed);
    assert.equal(der[0], 0x30);

    const v = await openssl(i, ['smime', '-verify', '-inform', 'der', '-purpose', 'any', '-CAfile', CA], der);
    assert.equal(v.exitCode, 0, v.stderr);
    assert.match(v.stderr, /Verification successful/);
    assert.ok(Buffer.from(v.stdout, 'latin1').equals(Buffer.from(PROFILE, 'utf8')), 'the signed content differs from the profile');

    // The intermediate travels in the signature (only the root is in the CA file).
    const certs = await openssl(i, ['pkcs7', '-inform', 'der', '-print_certs', '-noout'], der);
    assert.equal(certs.exitCode, 0, certs.stderr);
    assert.match(certs.stdout, /subject=.*CN ?= ?mail\.wdev\.test/);
    assert.match(certs.stdout, /subject=.*CN ?= ?Wdev Test Intermediate/);

    // Signed attributes are there (never -noattr), and the digest is SHA-256.
    const print = await openssl(i, ['cms', '-cmsout', '-print', '-inform', 'der'], der);
    assert.equal(print.exitCode, 0, print.stderr);
    assert.match(print.stdout, /signedAttrs:/);
    assert.match(print.stdout, /messageDigest/);
    assert.match(print.stdout, /sha256/);

    // A strict verifier (purpose S/MIME signing) refuses a server-only certificate: the
    // reason the portal promises no "verified" badge.
    const strict = await openssl(i, ['smime', '-verify', '-inform', 'der', '-CAfile', CA], der);
    assert.notEqual(strict.exitCode, 0);
  });

  await t.test('the private key is only ever a path for openssl smime -inkey, and never in a log line', async () => {
    const withKey = i.argvs.filter((a) => a.some((x) => x.includes(KEY)));
    assert.ok(withKey.length > 0);
    for (const argv of withKey) {
      assert.deepEqual(argv.slice(0, 2), ['openssl', 'smime'], argv.join(' '));
      assert.equal(argv[argv.indexOf(KEY) - 1], '-inkey');
      assert.ok(!argv.includes('-noattr'));
    }
    assert.ok(!i.lines.some((l) => /PRIVATE KEY|BEGIN PKCS7/.test(l)));
  });

  await t.test('what is no profile → INVALID_INPUT; nothing reaches openssl', async () => {
    const before = i.argvs.length;
    for (const profile of ['-----BEGIN PKCS7-----', PROFILE.replace('<key>PayloadType</key>', ''), PROFILE + 'x'.repeat(32_768)]) {
      await assert.rejects(i.run('profile.sign', system, { profile }), (e: unknown) => e instanceof TaskError && e.code === 'INVALID_INPUT');
    }
    assert.equal(i.argvs.length, before);
  });
});
