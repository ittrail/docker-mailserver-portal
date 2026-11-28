import test from 'node:test';
import assert from 'node:assert/strict';
import type { SigningStatus, WorkerStatus } from '@mailadmin/contract';
import { findCertificate, signProfile } from '../../src/mailserver/certificate.js';
import { TaskError } from '../../src/http/errors.js';
import { fail, ok, type FakeShell } from '../fake-shell.js';
import type { ExecResult } from '../../src/mailserver/shell.js';
import { expectCode, harness, seededShell, serverAdmin, system } from '../helpers.js';

const KEY = '/etc/dms/tls/key';
const CHAIN = '/etc/dms/tls/cert';
/** The harness clock stands at 2026-11-25T10:00:00Z. */
const VALID_UNTIL = '2027-02-23T10:00:00.000Z';

const PROFILE = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">',
  '<dict>',
  '\t<key>PayloadType</key>',
  '\t<string>Configuration</string>',
  '\t<key>PayloadDisplayName</key>',
  '\t<string>Mail – kai@kappa.test</string>',
  '</dict>',
  '</plist>',
  '',
].join('\n');

/** What `openssl smime -outform PEM` prints, for some DER bytes. */
function pem(der: Buffer): string {
  const b64 = der.toString('base64').replace(/.{1,64}/g, '$&\n');
  return `-----BEGIN PKCS7-----\n${b64}-----END PKCS7-----\n`;
}

interface Tls {
  chain?: string;
  cert?: string;
  key?: string;
  subject?: string;
  issuer?: string;
  notAfter?: string;
  x509?: () => ExecResult;
  smime?: (argv: readonly string[], stdin?: string) => ExecResult;
}

/** A mailserver whose Postfix names a certificate; openssl answers like OpenSSL 3.5. */
function tlsShell(o: Tls = {}): FakeShell {
  const sh = seededShell();
  const chain = o.chain ?? `${KEY} ${CHAIN}`;
  sh.onPrefix(['postconf'], () =>
    ok(`smtpd_tls_chain_files =${chain ? ' ' + chain : ''}\nsmtpd_tls_cert_file =${o.cert ? ' ' + o.cert : ''}\nsmtpd_tls_key_file =${o.key ? ' ' + o.key : ''}\n`),
  );
  sh.onPrefix(['openssl', 'x509'], () =>
    o.x509 ? o.x509() : ok(`subject=${o.subject ?? 'CN=mail.wdev.test'}\nissuer=${o.issuer ?? 'CN=Wdev Test Intermediate,O=Wdev Test'}\nnotAfter=${o.notAfter ?? '2027-02-23 10:00:00Z'}\n`),
  );
  sh.onPrefix(['openssl', 'smime'], (argv, stdin) =>
    o.smime ? o.smime(argv, stdin) : ok(pem(Buffer.concat([Buffer.from([0x30, 0x80]), Buffer.from(stdin ?? '', 'utf8')]))),
  );
  return sh;
}

const X509_ARGS = (cert: string) => ['openssl', 'x509', '-in', cert, '-noout', '-subject', '-issuer', '-enddate', '-nameopt', 'RFC2253', '-dateopt', 'iso_8601'];

/** The key is only ever a path handed to openssl smime: never cat, never x509, never anything else. */
function keyNeverRead(sh: FakeShell, key: string): void {
  for (const c of sh.calls) {
    if (!c.argv.some((a) => a.includes(key))) continue;
    if (c.argv[0] === 'openssl' && c.argv[1] === 'smime') {
      assert.equal(c.argv[c.argv.indexOf(key) - 1], '-inkey', c.argv.join(' '));
      assert.equal(c.argv.filter((a) => a === key).length, 1, c.argv.join(' '));
      continue;
    }
    assert.fail(`the key path reached ${c.argv.join(' ')}`);
  }
}

test('findCertificate: smtpd_tls_chain_files (key first, then the chain); only the chain goes to openssl x509', async () => {
  const sh = tlsShell();
  const cert = await findCertificate(sh);
  assert.deepEqual(cert, { certFile: CHAIN, keyFile: KEY, subjectCn: 'mail.wdev.test', notAfter: new Date(VALID_UNTIL), selfSigned: false });
  assert.deepEqual(sh.callsTo('postconf').map((c) => c.argv), [['postconf', '-x', 'smtpd_tls_chain_files', 'smtpd_tls_cert_file', 'smtpd_tls_key_file']]);
  assert.deepEqual(sh.callsTo('openssl').map((c) => c.argv), [X509_ARGS(CHAIN)]);
  keyNeverRead(sh, KEY);
});

test('findCertificate: cert/key variant, one combined file, comma lists, a second (fallback) pair', async () => {
  const pair = await findCertificate(tlsShell({ chain: '', cert: '/etc/ssl/wdev/cert.pem', key: '/etc/ssl/wdev/key.pem' }));
  assert.equal(pair?.certFile, '/etc/ssl/wdev/cert.pem');
  assert.equal(pair?.keyFile, '/etc/ssl/wdev/key.pem');
  // Postfix's default: the key in the certificate file.
  const keyInCert = await findCertificate(tlsShell({ chain: '', cert: '/etc/ssl/wdev/both.pem' }));
  assert.deepEqual([keyInCert?.certFile, keyInCert?.keyFile], ['/etc/ssl/wdev/both.pem', '/etc/ssl/wdev/both.pem']);
  const combined = await findCertificate(tlsShell({ chain: '/etc/dms/tls/combined.pem' }));
  assert.deepEqual([combined?.certFile, combined?.keyFile], ['/etc/dms/tls/combined.pem', '/etc/dms/tls/combined.pem']);
  const commas = await findCertificate(tlsShell({ chain: `${KEY}, ${CHAIN}` }));
  assert.deepEqual([commas?.certFile, commas?.keyFile], [CHAIN, KEY]);
  const withAlt = await findCertificate(tlsShell({ chain: `${KEY} ${CHAIN} /etc/dms/tls/fallback_key /etc/dms/tls/fallback_cert` }));
  assert.deepEqual([withAlt?.certFile, withAlt?.keyFile], [CHAIN, KEY]);
  assert.equal(await findCertificate(tlsShell({ chain: '' })), null);
});

test('findCertificate: self-signed is subject = issuer; the CN is read from an RFC 2253 name', async () => {
  const self = await findCertificate(tlsShell({ subject: 'CN=localhost', issuer: 'CN=localhost', notAfter: '2036-09-01 09:41:31Z' }));
  assert.equal(self?.selfSigned, true);
  assert.equal(self?.subjectCn, 'localhost');
  assert.deepEqual(self?.notAfter, new Date('2036-09-01T09:41:31Z'));
  const escaped = await findCertificate(tlsShell({ subject: 'CN=mail.wdev.test,O=Wdev\\, Test,C=AT' }));
  assert.equal(escaped?.subjectCn, 'mail.wdev.test');
  const later = await findCertificate(tlsShell({ subject: 'O=Wdev Test,CN=Wdev \\C3\\A4 Mail' }));
  assert.equal(later?.subjectCn, 'Wdev ä Mail');
  // The classic date format is read too.
  const classic = await findCertificate(tlsShell({ notAfter: 'Feb 23 10:00:00 2027 GMT' }));
  assert.deepEqual(classic?.notAfter, new Date(VALID_UNTIL));
});

test('findCertificate: a path with a space or ";" or not absolute is refused before any openssl call', async () => {
  for (const tls of [
    { chain: `${KEY} /etc/dms/tls/my;cert` },
    { chain: `${KEY};reboot ${CHAIN}` },
    { chain: '', cert: '/etc/ssl/my cert.pem', key: '/etc/ssl/key.pem' },
    { chain: 'key.pem cert.pem' },
    { chain: `${KEY} $(id)` },
  ]) {
    const sh = tlsShell(tls);
    const e = await findCertificate(sh).then(() => null, (err: unknown) => err);
    assert.ok(e instanceof TaskError, JSON.stringify(tls));
    assert.equal(e.code, 'CONFLICT');
    assert.equal(e.details?.reason, 'unavailable');
    assert.equal(sh.callsTo('openssl').length, 0, JSON.stringify(tls));
  }
});

test('findCertificate: an unreadable certificate or unreadable output → CONFLICT unavailable', async () => {
  for (const x509 of [() => fail('Could not open file or uri for loading certificate', 1), () => ok('garbage\n'), () => ok('subject=CN=x\nissuer=CN=y\nnotAfter=soon\n')]) {
    const e = await findCertificate(tlsShell({ x509 })).then(() => null, (err: unknown) => err);
    assert.ok(e instanceof TaskError);
    assert.deepEqual([e.code, e.details?.reason], ['CONFLICT', 'unavailable']);
  }
});

test('signProfile: the measured command, the profile on stdin byte for byte, base64 DER out; never -noattr', async () => {
  const sh = tlsShell();
  const signed = await signProfile(sh, PROFILE, new Date('2026-11-25T10:00:00Z'));
  const der = Buffer.from(signed, 'base64');
  assert.equal(signed, der.toString('base64'));
  assert.deepEqual(der.subarray(2), Buffer.from(PROFILE, 'utf8'));
  const [call] = sh.callsTo('openssl', 'smime');
  assert.deepEqual(call!.argv, ['openssl', 'smime', '-sign', '-binary', '-nodetach', '-md', 'sha256', '-outform', 'PEM', '-signer', CHAIN, '-inkey', KEY, '-certfile', CHAIN]);
  assert.equal(call!.stdin, PROFILE);
  assert.ok(!sh.calls.some((c) => c.argv.includes('-noattr')));
  keyNeverRead(sh, KEY);
});

test('signProfile: each reason as CONFLICT details.reason', async () => {
  const at = new Date('2026-11-25T10:00:00Z');
  const reason = async (sh: FakeShell) => {
    const e = await signProfile(sh, PROFILE, at).then(() => null, (err: unknown) => err);
    assert.ok(e instanceof TaskError, 'expected a TaskError');
    assert.equal(e.code, 'CONFLICT');
    return e.details?.reason;
  };
  assert.equal(await reason(tlsShell({ chain: '' })), 'no_certificate');
  assert.equal(await reason(tlsShell({ subject: 'CN=localhost', issuer: 'CN=localhost' })), 'self_signed');
  assert.equal(await reason(tlsShell({ notAfter: '2026-11-25 09:59:59Z' })), 'expired');
  assert.equal(await reason(tlsShell({ x509: () => fail('Could not open file', 1) })), 'unavailable');
  assert.equal(await reason(tlsShell({ smime: () => fail('unable to load signing key file', 2) })), 'unavailable');
  assert.equal(await reason(tlsShell({ smime: () => ok('not a pem\n') })), 'unavailable');
  const stopped = tlsShell();
  stopped.running = false;
  assert.equal(await reason(stopped), 'unavailable');
});

test('profile.sign: system actor only; works in read-only mode; refuses what is no profile', async () => {
  const sh = tlsShell();
  const h = harness(sh, { WORKER_READ_ONLY: 'true' });
  const r = (await h.run('profile.sign', system, { profile: PROFILE })) as { signed: string };
  assert.deepEqual(Buffer.from(r.signed, 'base64').subarray(2), Buffer.from(PROFILE, 'utf8'));
  await expectCode(h.run('profile.sign', serverAdmin, { profile: PROFILE }), 'FORBIDDEN_SCOPE');
  const pad = (bytes: number) => PROFILE.replace('</dict>', `<!--${'x'.repeat(bytes - Buffer.byteLength(PROFILE, 'utf8') - 8)}-->\n</dict>`);
  assert.equal(Buffer.byteLength(pad(32_768), 'utf8'), 32_768);
  await h.run('profile.sign', system, { profile: pad(32_768) });
  const calls = sh.callsTo('openssl', 'smime').length;
  for (const profile of [
    pad(32_769),
    PROFILE.replace('<?xml', ' <?xml'),
    PROFILE.replace('<key>PayloadType</key>', '<key>Payload</key>'),
    PROFILE.replace('<plist version="1.0">', '<list>'),
    PROFILE.replace('Configuration', 'Config\u0000uration'),
    '',
    42,
    null,
  ]) {
    await expectCode(h.run('profile.sign', system, { profile }), 'INVALID_INPUT', { field: 'profile' });
  }
  await expectCode(h.run('profile.sign', system, {}), 'INVALID_INPUT', { field: 'profile' });
  await expectCode(h.run('profile.sign', system, { profile: PROFILE, extra: 1 }), 'INVALID_INPUT', { field: 'extra' });
  assert.equal(sh.callsTo('openssl', 'smime').length, calls);
});

test('profile.sign: CONFLICT with the reason when signing is not possible', async () => {
  const h = harness(tlsShell({ subject: 'CN=localhost', issuer: 'CN=localhost' }));
  await expectCode(h.run('profile.sign', system, { profile: PROFILE }), 'CONFLICT', { reason: 'self_signed' });
});

const signing = async (h: ReturnType<typeof harness>) => ((await h.run('status.get', system)) as WorkerStatus).mailserver.signing;

test('status.get: signing possible, with signer and end of validity', async () => {
  const h = harness(tlsShell());
  assert.deepEqual(await signing(h), { possible: true, signer: 'mail.wdev.test', validUntil: VALID_UNTIL, reason: null } satisfies SigningStatus);
});

test('status.get: each reason; signer and validity still named for self-signed and expired', async () => {
  assert.deepEqual(await signing(harness(tlsShell({ chain: '' }))), { possible: false, signer: null, validUntil: null, reason: 'no_certificate' });
  assert.deepEqual(await signing(harness(tlsShell({ subject: 'CN=localhost', issuer: 'CN=localhost', notAfter: '2036-09-01 09:41:31Z' }))), {
    possible: false, signer: 'localhost', validUntil: '2036-09-01T09:41:31.000Z', reason: 'self_signed',
  });
  assert.deepEqual(await signing(harness(tlsShell({ notAfter: '2026-11-01 00:00:00Z' }))), {
    possible: false, signer: 'mail.wdev.test', validUntil: '2026-11-01T00:00:00.000Z', reason: 'expired',
  });
  assert.deepEqual(await signing(harness(tlsShell({ x509: () => fail('Permission denied', 1) }))), { possible: false, signer: null, validUntil: null, reason: 'unavailable' });
  const stopped = tlsShell();
  stopped.running = false;
  assert.deepEqual(await signing(harness(stopped)), { possible: false, signer: null, validUntil: null, reason: 'unavailable' });
  assert.equal(stopped.calls.length, 0);
});

test('status.get never fails because of signing: postconf missing, garbage, a throwing shell', async () => {
  const garbage = seededShell();
  garbage.onPrefix(['postconf'], () => ok('\u0000\u0001 nonsense'));
  assert.equal((await signing(harness(garbage))).reason, 'unavailable');
  assert.equal((await signing(harness(seededShell()))).reason, 'unavailable');
  const throwing = seededShell();
  throwing.onPrefix(['postconf'], () => {
    throw new Error('socket hang up');
  });
  const st = (await harness(throwing).run('status.get', serverAdmin)) as WorkerStatus;
  assert.equal(st.mailserver.running, true);
  assert.equal(st.mailserver.signing.reason, 'unavailable');
});

test('status.get: the signing part is cached for 300 s; a stopped mailserver is not cached', async () => {
  const sh = tlsShell();
  const h = harness(sh);
  await signing(h);
  h.now.value = new Date(h.now.value.getTime() + 299_000);
  await signing(h);
  assert.equal(sh.callsTo('openssl', 'x509').length, 1);
  h.now.value = new Date(h.now.value.getTime() + 2_000);
  await signing(h);
  assert.equal(sh.callsTo('openssl', 'x509').length, 2);
  // A write task does not drop it: no task changes the certificate.
  await h.run('fail2ban.unban', serverAdmin, { ip: '192.0.2.1', mode: 'once' }).catch(() => undefined);
  await signing(h);
  assert.equal(sh.callsTo('openssl', 'x509').length, 2);
  // Not running: answered without asking, and the next answer after the start is fresh.
  const other = tlsShell();
  const h2 = harness(other);
  other.running = false;
  assert.equal((await signing(h2)).reason, 'unavailable');
  other.running = true;
  assert.equal((await signing(h2)).possible, true);
});
