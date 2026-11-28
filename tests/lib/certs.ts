/**
 * The mailserver's certificate in certbot's layout and Apple profile
 * signatures: shared by contract/18-profile (the worker) and security/85-signing (the portal).
 *
 * live/{fullchain,privkey}.pem are symlinks into archive/; the test-only variants
 * (self-signed, expired) lie beside them under /etc/letsencrypt/mailadmin-test/.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import type { SigningStatus } from '@mailadmin/contract';
import { ENV } from './env.js';
import { exec, restart } from './docker.js';
import { must, waitUntilApplied } from './mailserver.js';

export const NAME = ENV.mailserverTlsName;
export const LIVE = ENV.mailCertLiveDir;
const ARCHIVE = `../../archive/${NAME}`;
export type Variant = 'self-signed' | 'expired';
/** A variant's directory, relative to live/<name>/ (what the symlinks hold). */
export const VARIANT = (v: Variant) => `../../${ENV.mailCertVariantsDir.replace(/^\/etc\/letsencrypt\//, '')}/${v}`;
const CA_B64 = fs.readFileSync(ENV.caFile).toString('base64');

export const pkiCert = (file: string) => new X509Certificate(fs.readFileSync(file));
export const validUntil = (c: X509Certificate) => new Date(c.validTo).toISOString();
export const LEAF = pkiCert(ENV.mailCertFile);
/** The signing status with the stack's own certificate. */
export const NORMAL: SigningStatus = { possible: true, signer: NAME, validUntil: validUntil(LEAF), reason: null };
/** The runner's copy of a variant's certificate. */
export const variantCert = (v: Variant) => pkiCert(`/pki/mailserver-${v}.crt`);

/* ---------------------------------------------------------------- signatures */

/**
 * A shell script in the mailserver with the signature (DER) in "$d/sig" and the test root,
 * and only the root, in "$d/ca.pem". stdout comes back as bytes.
 */
export async function withSignature(der: Buffer, script: string): Promise<{ exitCode: number; stdout: Buffer; stderr: string }> {
  const sh = ['d=$(mktemp -d)', 'trap \'rm -rf "$d"\' EXIT', 'printf %s "$CA_B64" | base64 -d > "$d/ca.pem"', 'cat > "$d/sig"', script].join('\n');
  const r = await exec(ENV.mailserverContainer, ['sh', '-c', sh], { stdin: der, env: [`CA_B64=${CA_B64}`], timeoutMs: 60_000 });
  return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr.toString('utf8') };
}

/**
 * A signature (DER) of `profile`, checked the way a device would, but against the test root
 * alone: it verifies with the chain it carries (leaf, intermediate), the content is the
 * profile byte for byte and lies in the DER as one unbroken run, signed attributes, SHA-256,
 * and a strict S/MIME verifier refuses it (serverAuth-only certificate).
 */
export async function assertSignatureOf(der: Buffer, profile: string | Buffer): Promise<{ certificates: number }> {
  const content = typeof profile === 'string' ? Buffer.from(profile, 'utf8') : profile;
  assert.equal(der[0], 0x30, 'not DER');
  // The portal sends a profile signed only when the answer holds the profile's bytes as one
  // unbroken run (one primitive OCTET STRING). `openssl smime -sign -stream` would cut it
  // into chunks, and every profile would then go out unsigned without an error.
  assert.ok(der.includes(content), 'the profile is not one unbroken run of bytes in the signature');

  const v = await withSignature(der, 'openssl smime -verify -binary -inform der -purpose any -CAfile "$d/ca.pem" -in "$d/sig"');
  assert.equal(v.exitCode, 0, v.stderr);
  assert.match(v.stderr, /Verification successful/);
  assert.ok(v.stdout.equals(content), 'the signed content differs from the profile');

  // The chain travels in the signature (contract: "carries … the certificate chain"): the CA
  // file holds only the root. The leaf first, the intermediate, nothing else. The worker 0.2.0
  // carries the leaf twice (-certfile is the fullchain, which holds the signer again):
  // counted and returned, not refused, since the contract asks for the chain only.
  const certs = await withSignature(der, 'openssl pkcs7 -inform der -in "$d/sig" -print_certs -noout');
  assert.equal(certs.exitCode, 0, certs.stderr);
  const subjects = certs.stdout.toString('utf8').split('\n').filter((l) => l.startsWith('subject='));
  const leafRe = new RegExp(`^subject=CN ?= ?${NAME.replace(/\./g, '\\.')}$`);
  const interRe = /^subject=CN ?= ?mailadmin-test Intermediate/;
  assert.match(subjects[0] ?? '', leafRe, subjects.join(' | '));
  assert.ok(subjects.some((s) => interRe.test(s)), `no intermediate: ${subjects.join(' | ')}`);
  assert.deepEqual(subjects.filter((s) => !leafRe.test(s) && !interRe.test(s)), [], 'a certificate that is neither the leaf nor the intermediate');
  assert.equal(subjects.filter((s) => interRe.test(s)).length, 1, `the intermediate more than once: ${subjects.join(' | ')}`);

  // The signer is the stack's own leaf (not just any certificate with that name).
  const signer = await withSignature(der, 'openssl pkcs7 -inform der -in "$d/sig" -print_certs | openssl x509 -noout -fingerprint -sha256');
  assert.equal(signer.exitCode, 0, signer.stderr);
  assert.equal(signer.stdout.toString('utf8').replace(/^.*=/, '').trim().toUpperCase(), LEAF.fingerprint256.toUpperCase(), 'signed with another certificate than the stack\'s');

  // Signed attributes (never -noattr), digest SHA-256.
  const print = await withSignature(der, 'openssl cms -cmsout -print -inform der -in "$d/sig"');
  assert.equal(print.exitCode, 0, print.stderr);
  const text = print.stdout.toString('utf8');
  assert.match(text, /signedAttrs:/);
  assert.match(text, /messageDigest/);
  assert.match(text, /sha256/);

  // A strict verifier (purpose S/MIME signing) refuses the server-only certificate, which is
  // why the portal promises no "verified" badge.
  const strict = await withSignature(der, 'openssl smime -verify -binary -inform der -CAfile "$d/ca.pem" -in "$d/sig" -out /dev/null');
  assert.notEqual(strict.exitCode, 0, 'a strict S/MIME verifier accepted a serverAuth-only certificate');
  return { certificates: subjects.length };
}

/** profile.sign's answer (base64 of DER): canonical base64, then assertSignatureOf. */
export async function assertSignedProfile(signed: string, profile: string): Promise<{ certificates: number }> {
  const der = Buffer.from(signed, 'base64');
  assert.equal(der.toString('base64'), signed, 'not canonical base64');
  return assertSignatureOf(der, profile);
}

/* ---------------------------------------------------------------- switching the certificate */

export const readLinks = async () => (await must(['sh', '-c', 'cd "$1" && readlink fullchain.pem && readlink privkey.pem', 'sh', LIVE])).trim().split('\n');
export const STACK_LINKS = [`${ARCHIVE}/fullchain1.pem`, `${ARCHIVE}/privkey1.pem`];

/**
 * Point live/fullchain.pem and live/privkey.pem elsewhere, each by an atomic rename, and wait
 * until the change detector has applied both (it reloads Postfix and Dovecot on a change).
 */
export async function pointLiveTo(fullchain: string, privkey: string): Promise<void> {
  await must([
    'sh', '-c',
    'set -e; cd "$1"; ln -sfn "$2" .fullchain.tmp-test; ln -sfn "$3" .privkey.tmp-test; mv -fT .fullchain.tmp-test fullchain.pem; mv -fT .privkey.tmp-test privkey.pem',
    'sh', LIVE, fullchain, privkey,
  ]);
  await waitUntilApplied(`${LIVE}/fullchain.pem`, 120_000);
  await waitUntilApplied(`${LIVE}/privkey.pem`, 120_000);
}

export const pointLiveToVariant = (v: Variant) => pointLiveTo(`${VARIANT(v)}/fullchain.pem`, `${VARIANT(v)}/privkey.pem`);
export const pointLiveToStack = () => pointLiveTo(STACK_LINKS[0]!, STACK_LINKS[1]!);

/** The certificate chain a port presents, or the TLS error (verified against the test root only). */
export async function presented(port: number): Promise<{ fingerprint: string; issuer: string; root: string } | { error: string }> {
  const ca = fs.readFileSync(ENV.caFile);
  return new Promise((resolve) => {
    const s = tls.connect({ host: ENV.mailserverHost, port, servername: NAME, ca, timeout: 10_000 }, () => {
      const c = s.getPeerCertificate(true);
      s.end();
      resolve({ fingerprint: new X509Certificate(c.raw).fingerprint256, issuer: String(c.issuerCertificate?.subject.CN), root: String(c.issuerCertificate?.issuer.CN) });
    });
    s.on('timeout', () => s.destroy(new Error('timeout')));
    s.on('error', (e) => resolve({ error: e.message }));
  });
}

/** Until 993 (Dovecot) and 465 (Postfix) both serve the stack's own chain again. */
export async function waitStackChain(timeoutMs = 120_000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const got = { 993: await presented(993), 465: await presented(465) };
    const good = (p: (typeof got)[993]) => 'fingerprint' in p && p.fingerprint === LEAF.fingerprint256 && /mailadmin-test Intermediate/.test(p.issuer) && /mailadmin-test CA/.test(p.root);
    if (good(got[993]) && good(got[465])) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`993/465 do not serve the stack's chain after ${timeoutMs} ms: ${JSON.stringify(got)}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** Restart a worker container and wait until its /healthz answers (its caches start empty). */
export async function restartWorker(container: string, url: string): Promise<void> {
  await restart(container, 30);
  const t0 = Date.now();
  for (;;) {
    try {
      if ((await fetch(`${url}/healthz`)).ok) return;
    } catch {
      /* starting */
    }
    if (Date.now() - t0 > 60_000) throw new Error(`${container} did not answer within 60 s of its restart`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}
