/**
 * The mailserver in a box: the real image, seeded like a server in use, reachable
 * over IMAP/SMTP, with the accounts file in the exact shape found there.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { imapLogin, smtpAuth, deliver, waitForMail, mailserverFile } from '../lib/probes.js';
import { MAILBOXES, MS, passwordOf } from '../lib/fixtures.js';
import { health, must, supervisorStatus, waitReady } from '../lib/mailserver.js';
import { exec } from '../lib/docker.js';
import { ENV } from '../lib/env.js';

const CARL = 'carl@alpha.test';

before(async () => {
  await waitReady();
});

test('the mailserver container is healthy', async () => {
  assert.equal(await health(), 'healthy');
});

test('IMAP login works for a seeded mailbox and fails with a wrong password', async () => {
  assert.equal(await imapLogin(CARL, passwordOf(CARL)), true);
  assert.equal(await imapLogin(CARL, 'Wrong-password-0000'), false);
});

test('SMTP AUTH on 587 works for a seeded mailbox and fails with a wrong password', async () => {
  assert.equal(await smtpAuth(CARL, passwordOf(CARL)), true);
  assert.equal(await smtpAuth(CARL, 'Wrong-password-0000'), false);
});

test('every seeded mailbox can log in over IMAP', async () => {
  const failed: string[] = [];
  for (const mb of MAILBOXES) {
    if (!(await imapLogin(mb.address, mb.password))) failed.push(mb.address);
  }
  assert.deepEqual(failed, []);
});

test('a message delivered on port 25 to a seeded mailbox is readable in its Maildir', async () => {
  const subject = `stack-00 ${Date.now()}`;
  const r = await deliver('probe@outside.test', 'dana@alpha.test', subject);
  assert.equal(r.accepted, true, r.reply);
  const m = await waitForMail('dana@alpha.test', (x) => x.subject === subject);
  assert.equal(m.subject, subject);
});

// The seed writes it WITHOUT final newline, as a real server's file can be. The image appends
// one at start-up (docs/dms-notes.md F2), so after start exactly one trailing \n is expected.
test('the accounts file has production shape: LF only, one | per line, no blank lines (final newline added by the image, F2)', async () => {
  const text = await mailserverFile(MS.accounts);
  assert.equal(text.includes('\r'), false, 'CR found');
  assert.equal(text.endsWith('\n'), true, 'the image should have appended the final newline (F2)');
  assert.equal(text.endsWith('\n\n'), false, 'blank line at end');
  const lines = text.slice(0, -1).split('\n');
  assert.equal(lines.length, MAILBOXES.length);
  for (const [i, line] of lines.entries()) {
    assert.equal(line.split('|').length, 2, `line ${i + 1}`);
    assert.match(line, /^[a-z0-9._-]+@[a-z0-9.-]+\|\{SHA512-CRYPT\}\$6\$/);
    assert.equal(line.split('|')[0], MAILBOXES[i]?.address);
  }
});

test('the alias file has LF line endings and single-space separators', async () => {
  const text = await mailserverFile(MS.virtual);
  assert.equal(text.includes('\r'), false);
  assert.equal(text.includes('\t'), false);
  assert.match(text, /^@zeta\.test carl@alpha\.test\n/);
  assert.match(text, /\nsales@beta\.test dora@beta\.test,emil@beta\.test\n/);
});

test('test-only override: Postfix holds a failing service 5 s, not 60 s (postfix-main.cf, F15)', async () => {
  const r = await exec(ENV.mailserverContainer, ['postconf', '-h', 'service_throttle_time']);
  assert.equal(r.exitCode, 0);
  assert.equal(r.stdout.toString().trim(), '5s');
});

// ---------------------------------------------------------------- certificate
// The seed's throw-away CA: root (the only thing clients trust) -> intermediate -> the mail
// certificate, in certbot's layout. The worker finds the files through postconf
// and signs Apple profiles with them.

test('TLS: Postfix names certbot\'s live files in smtpd_tls_chain_files, key first, symlinks into archive/', async () => {
  const live = ENV.mailCertLiveDir;
  assert.equal((await must(['postconf', '-h', 'smtpd_tls_chain_files'])).trim(), `${live}/privkey.pem ${live}/fullchain.pem`);
  const out = await must(['sh', '-c', 'cd "$1" && for f in cert chain fullchain privkey; do printf "%s %s\\n" "$f" "$(readlink "$f.pem")"; done; stat -c "%a %n" . ../../archive/"$2" "$(readlink -f privkey.pem)"', 'sh', live, ENV.mailserverTlsName]);
  const name = ENV.mailserverTlsName;
  assert.deepEqual(out.trim().split('\n'), [
    `cert ../../archive/${name}/cert1.pem`,
    `chain ../../archive/${name}/chain1.pem`,
    `fullchain ../../archive/${name}/fullchain1.pem`,
    `privkey ../../archive/${name}/privkey1.pem`,
    '700 .',
    `700 ../../archive/${name}`,
    `600 /etc/letsencrypt/archive/${name}/privkey1.pem`,
  ]);
});

for (const [service, port] of [['IMAPS (Dovecot)', 993], ['submissions (Postfix)', 465]] as const) {
  test(`${service} on ${port} presents ${ENV.mailserverTlsName}, issued by the intermediate, trusted through the test root alone`, async () => {
    const ca = fs.readFileSync(ENV.caFile);
    const peer = await new Promise<tls.DetailedPeerCertificate>((resolve, reject) => {
      const s = tls.connect({ host: ENV.mailserverHost, port, servername: ENV.mailserverTlsName, ca }, () => {
        const c = s.getPeerCertificate(true);
        s.end();
        resolve(c);
      });
      s.on('error', reject);
    });
    assert.equal(peer.subject.CN, ENV.mailserverTlsName);
    assert.match(String(peer.subjectaltname), new RegExp(`DNS:${ENV.mailserverTlsName.replace(/\./g, '\\.')}`));
    assert.match(String(peer.issuer.CN), /mailadmin-test Intermediate/);
    assert.match(String(peer.issuerCertificate?.subject.CN), /mailadmin-test Intermediate/);
    assert.match(String(peer.issuerCertificate?.issuer.CN), /mailadmin-test CA/);
    assert.equal(new X509Certificate(peer.raw).fingerprint256, new X509Certificate(fs.readFileSync(ENV.mailCertFile)).fingerprint256);
  });
}

// The worker's signing command with the files Postfix names, verified the strict way:
// against the root only, so the intermediate must travel inside the signature.
test('the mail certificate signs a profile that verifies against the test root with the chain from the signature; content byte-identical', async () => {
  const script = [
    'set -e',
    'd=$(mktemp -d)',
    'trap \'rm -rf "$d"\' EXIT',
    'cat > "$d/ca.pem"',
    'set -- $(postconf -h smtpd_tls_chain_files)',
    'printf \'<?xml version="1.0"?>\\r\\n<plist version="1.0">\\n<dict/>\\n</plist>\\r\\n\' > "$d/in"',
    'openssl smime -sign -binary -nodetach -md sha256 -outform DER -signer "$2" -inkey "$1" -certfile "$2" -in "$d/in" -out "$d/sig"',
    'openssl smime -verify -binary -inform der -purpose any -CAfile "$d/ca.pem" -in "$d/sig" -out "$d/out" 2>"$d/err"',
    'cat "$d/err"',
    'cmp "$d/in" "$d/out" && echo identical',
    'openssl pkcs7 -inform der -in "$d/sig" -print_certs -noout | grep "^subject"',
  ].join('\n');
  const out = await must(['sh', '-c', script], { stdin: fs.readFileSync(ENV.caFile, 'utf8') });
  assert.match(out, /Verification successful/);
  assert.match(out, /^identical$/m);
  assert.match(out, new RegExp(`^subject=CN ?= ?${ENV.mailserverTlsName.replace(/\./g, '\\.')}$`, 'm'));
  assert.match(out, /^subject=CN ?= ?mailadmin-test Intermediate/m);
});

test('test-only certificate variants for the signing cases: self-signed (subject = issuer) and expired (same intermediate); each key fits its certificate', async () => {
  const script = [
    'set -e',
    'for v in self-signed expired; do',
    '  f="$1/$v/fullchain.pem"; k="$1/$v/privkey.pem"',
    '  printf "%s subject=%s\\n" "$v" "$(openssl x509 -in "$f" -noout -subject -nameopt RFC2253 | cut -d= -f2-)"',
    '  printf "%s issuer=%s\\n" "$v" "$(openssl x509 -in "$f" -noout -issuer -nameopt RFC2253 | cut -d= -f2-)"',
    '  if openssl x509 -in "$f" -noout -checkend 0 >/dev/null; then echo "$v valid-now"; else echo "$v expired-now"; fi',
    '  [ "$(openssl x509 -in "$f" -noout -pubkey)" = "$(openssl pkey -in "$k" -pubout)" ] && echo "$v key-fits"',
    '  echo "$v certs=$(grep -c "BEGIN CERTIFICATE" "$f")"',
    'done',
    'readlink "$2/fullchain.pem"',
  ].join('\n');
  const out = (await must(['sh', '-c', script, 'sh', ENV.mailCertVariantsDir, ENV.mailCertLiveDir])).trim().split('\n');
  const name = ENV.mailserverTlsName;
  assert.deepEqual(out, [
    `self-signed subject=CN=${name}`,
    `self-signed issuer=CN=${name}`,
    'self-signed valid-now',
    'self-signed key-fits',
    'self-signed certs=1',
    `expired subject=CN=${name}`,
    'expired issuer=CN=mailadmin-test Intermediate (dummy\\, tests only)',
    'expired expired-now',
    'expired key-fits',
    'expired certs=2',
    // the live files are untouched by the variants
    `../../archive/${name}/fullchain1.pem`,
  ]);
});

test('supervisor lists OpenDKIM and fail2ban (state recorded)', async (t) => {
  const s = await supervisorStatus();
  t.diagnostic(`supervisor: ${[...s.entries()].map(([k, v]) => `${k}=${v}`).join(' ')}`);
  assert.ok(s.has('opendkim'), 'opendkim not listed');
  assert.ok(s.has('fail2ban'), 'fail2ban not listed');
  assert.equal(s.get('opendkim'), 'RUNNING');
  assert.equal(s.get('fail2ban'), 'RUNNING');
  assert.equal(s.get('postfix'), 'RUNNING');
  assert.equal(s.get('dovecot'), 'RUNNING');
});
