/**
 * The mailserver's own TLS certificate as Postfix names it, and signing Apple profiles with
 * it inside the container (since contract 1.2.0). The private key is never read, copied or
 * logged: openssl in the mailserver container gets its path, nothing else.
 */
import { isSignableProfile, type SigningStatus, type SigningUnavailable } from '@mailadmin/contract';
import { TaskError, isTaskError } from '../http/errors.js';
import type { ExecOptions, ExecResult, MailserverShell } from './shell.js';

export interface CertificateInfo {
  /** The file with the certificate chain, leaf first. */
  certFile: string;
  /** The key's path; only ever handed to `openssl smime -inkey`. */
  keyFile: string;
  /** Common name of the leaf; '' when it has none. */
  subjectCn: string;
  notAfter: Date;
  /** Subject equals issuer. */
  selfSigned: boolean;
}

/** What may reach an argument list as a certificate or key path. */
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;
const TLS_PARAMS = ['smtpd_tls_chain_files', 'smtpd_tls_cert_file', 'smtpd_tls_key_file'] as const;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function cannotSign(reason: SigningUnavailable, message: string): TaskError {
  return new TaskError('CONFLICT', message, { reason });
}

/** A mailserver that is down or a command that could not run means: signing is unavailable now. */
async function run(shell: MailserverShell, argv: string[], options?: ExecOptions): Promise<ExecResult> {
  try {
    return await shell.exec(argv, options);
  } catch (err) {
    if (isTaskError(err) && (err.code === 'MAILSERVER_UNAVAILABLE' || err.code === 'COMMAND_FAILED')) {
      throw cannotSign('unavailable', err.code === 'MAILSERVER_UNAVAILABLE' ? 'The mailserver is not running' : 'The certificate could not be read');
    }
    throw err;
  }
}

/** OpenSSL's `-dateopt iso_8601` form, or its classic `Feb 23 10:00:00 2027 GMT`. */
function parseOpensslDate(text: string): Date | null {
  const t = text.trim();
  const iso = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)Z$/.exec(t);
  const classic = /^([A-Z][a-z]{2}) +(\d{1,2}) (\d\d):(\d\d):(\d\d) (\d{4}) GMT$/.exec(t);
  let ms = NaN;
  if (iso) ms = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), Number(iso[4]), Number(iso[5]), Number(iso[6]));
  else if (classic && MONTHS.includes(classic[1]!)) {
    ms = Date.UTC(Number(classic[6]), MONTHS.indexOf(classic[1]!), Number(classic[2]), Number(classic[3]), Number(classic[4]), Number(classic[5]));
  }
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** `\,` → `,`, `\C3\A4` → the UTF-8 bytes; RFC 2253 escaping as OpenSSL prints it. */
function unescapeDn(value: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < value.length; i++) {
    const hex = value.slice(i + 1, i + 3);
    if (value[i] === '\\' && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(parseInt(hex, 16));
      i += 2;
    } else if (value[i] === '\\' && i + 1 < value.length) {
      bytes.push(...Buffer.from(value[i + 1]!, 'utf8'));
      i++;
    } else {
      bytes.push(...Buffer.from(value[i]!, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The first CN of an RFC 2253 name (most specific first). */
function commonName(dn: string): string {
  const parts: string[] = [];
  let cur = '';
  for (let i = 0; i < dn.length; i++) {
    const ch = dn[i]!;
    if (ch === '\\' && i + 1 < dn.length) {
      cur += ch + dn[i + 1]!;
      i++;
    } else if (ch === ',' || ch === '+') {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  const cn = parts.map((p) => p.trim()).find((p) => /^CN=/i.test(p));
  return cn === undefined ? '' : unescapeDn(cn.slice(3));
}

/**
 * Where Postfix says the certificate is, and what it is. null when Postfix names none.
 * `smtpd_tls_chain_files` lists the key first, then its chain (a second pair may follow
 * for a fallback algorithm; the first pair is the one used here). When it is empty,
 * `smtpd_tls_cert_file` and `smtpd_tls_key_file` (the key defaults to the cert file).
 * Every listed path must match SAFE_PATH, else CONFLICT `unavailable` before any openssl call.
 */
export async function findCertificate(shell: MailserverShell): Promise<CertificateInfo | null> {
  const conf = await run(shell, ['postconf', '-x', ...TLS_PARAMS]);
  if (conf.exitCode !== 0) throw cannotSign('unavailable', 'postconf did not answer');
  const values = new Map<string, string>();
  for (const line of conf.stdout.split('\n')) {
    const m = /^([a-z_]+)\s*=(.*)$/.exec(line.trim());
    if (m) values.set(m[1]!, m[2]!.trim());
  }
  if (!TLS_PARAMS.every((p) => values.has(p))) throw cannotSign('unavailable', 'postconf named no TLS settings');

  const chain = values.get('smtpd_tls_chain_files')!.split(/[\s,]+/).filter(Boolean);
  let listed: string[];
  let certFile: string;
  let keyFile: string;
  if (chain.length > 0) {
    listed = chain;
    keyFile = chain[0]!;
    certFile = chain[1] ?? chain[0]!;
  } else {
    const cert = values.get('smtpd_tls_cert_file')!;
    const key = values.get('smtpd_tls_key_file')!;
    if (cert === '') return null;
    certFile = cert;
    keyFile = key === '' ? cert : key;
    listed = [certFile, keyFile];
  }
  if (!listed.every((p) => SAFE_PATH.test(p))) throw cannotSign('unavailable', 'Postfix names a certificate path the worker does not pass on');

  const x = await run(shell, ['openssl', 'x509', '-in', certFile, '-noout', '-subject', '-issuer', '-enddate', '-nameopt', 'RFC2253', '-dateopt', 'iso_8601']);
  if (x.exitCode !== 0) throw cannotSign('unavailable', 'The certificate could not be read');
  const field = (name: string) => new RegExp(`^${name}=(.*)$`, 'm').exec(x.stdout)?.[1]?.trim();
  const subject = field('subject');
  const issuer = field('issuer');
  const end = field('notAfter');
  const notAfter = end === undefined ? null : parseOpensslDate(end);
  if (subject === undefined || issuer === undefined || notAfter === null) throw cannotSign('unavailable', 'The certificate could not be read');
  return { certFile, keyFile, subjectCn: commonName(subject), notAfter, selfSigned: subject === issuer };
}

function pemToDer(text: string): Buffer | null {
  const m = /-----BEGIN PKCS7-----\r?\n([A-Za-z0-9+/=\r\n]+?)\r?\n?-----END PKCS7-----/.exec(text);
  if (!m) return null;
  const der = Buffer.from(m[1]!.replace(/\s+/g, ''), 'base64');
  return der.length >= 2 && der[0] === 0x30 ? der : null;
}

/**
 * Base64 of the DER signature with the profile inside. The command is the one measured on
 * production: `-binary` keeps every line end of the profile as it is, and the default
 * signed attributes stay (never `-noattr`). The profile goes in on stdin, the PEM comes out
 * on stdout. Throws CONFLICT with details.reason when signing is not possible.
 */
export async function signProfile(shell: MailserverShell, profile: string, now: Date = new Date()): Promise<string> {
  if (!isSignableProfile(profile)) throw new TaskError('INVALID_INPUT', 'Only an Apple configuration profile is signed', { field: 'profile' });
  const cert = await findCertificate(shell);
  if (cert === null) throw cannotSign('no_certificate', 'The mailserver has no certificate');
  if (cert.selfSigned) throw cannotSign('self_signed', 'The mailserver certificate is self-signed');
  if (cert.notAfter.getTime() <= now.getTime()) throw cannotSign('expired', 'The mailserver certificate has expired');
  const r = await run(
    shell,
    ['openssl', 'smime', '-sign', '-binary', '-nodetach', '-md', 'sha256', '-outform', 'PEM', '-signer', cert.certFile, '-inkey', cert.keyFile, '-certfile', cert.certFile],
    { stdin: profile, timeoutMs: 30_000 },
  );
  if (r.exitCode !== 0) throw cannotSign('unavailable', 'openssl could not sign with the mailserver certificate');
  const der = pemToDer(r.stdout);
  if (der === null) throw cannotSign('unavailable', 'openssl gave no signature');
  return der.toString('base64');
}

export const SIGNING_UNAVAILABLE: SigningStatus = { possible: false, signer: null, validUntil: null, reason: 'unavailable' };

/** Never throws: anything that goes wrong is `unavailable`. */
export async function signingStatus(shell: MailserverShell, now: Date): Promise<SigningStatus> {
  try {
    const cert = await findCertificate(shell);
    if (cert === null) return { possible: false, signer: null, validUntil: null, reason: 'no_certificate' };
    const named = { signer: cert.subjectCn === '' ? null : cert.subjectCn, validUntil: cert.notAfter.toISOString() };
    if (cert.selfSigned) return { possible: false, ...named, reason: 'self_signed' };
    if (cert.notAfter.getTime() <= now.getTime()) return { possible: false, ...named, reason: 'expired' };
    return { possible: true, ...named, reason: null };
  } catch {
    return { ...SIGNING_UNAVAILABLE };
  }
}
