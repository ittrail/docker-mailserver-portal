/**
 * OpenDKIM's KeyTable and SigningTable (config volume `opendkim/`, copied by the image to
 * /etc/opendkim at start), the key files, and the worker's own DKIM state file.
 *
 *   KeyTable:     mail._domainkey.<domain> <domain>:<selector>:/etc/opendkim/keys/<domain>/<selector>.private
 *   SigningTable: *@<domain> mail._domainkey.<domain>
 */
import { createPublicKey } from 'node:crypto';
import { isValidDomain, isValidSelector, normalize } from '@mailadmin/contract';
import { TaskError } from '../http/errors.js';
import { isIgnorable, joinLines } from './accounts.js';
import { readFile } from './files.js';
import { PATHS, RUNTIME } from './paths.js';
import type { MailserverShell } from './shell.js';

export interface KeyEntry { name: string; domain: string; selector: string; path: string; raw: string }
export interface SigningEntry { pattern: string; name: string; raw: string }
export type KeyLine = KeyEntry | { raw: string };
export type SigningLine = SigningEntry | { raw: string };

export interface Table<L> { lines: L[]; endsWithNewline: boolean }

function split(text: string): { lines: string[]; endsWithNewline: boolean } {
  if (text === '') return { lines: [], endsWithNewline: false };
  const endsWithNewline = text.endsWith('\n');
  return { lines: (endsWithNewline ? text.slice(0, -1) : text).split('\n'), endsWithNewline };
}

function content(raw: string): string {
  return raw.endsWith('\r') ? raw.slice(0, -1) : raw;
}

export function parseKeyLine(raw: string): KeyLine {
  const c = content(raw);
  if (isIgnorable(c)) return { raw };
  const m = /^\s*(\S+)\s+([^:\s]+):([^:\s]+):(\S+)\s*$/.exec(c);
  if (!m) return { raw };
  return { name: m[1]!.toLowerCase(), domain: normalize(m[2]!), selector: m[3]!, path: m[4]!, raw };
}

export function parseSigningLine(raw: string): SigningLine {
  const c = content(raw);
  if (isIgnorable(c)) return { raw };
  const m = /^\s*(\S+)\s+(\S+)\s*$/.exec(c);
  if (!m) return { raw };
  return { pattern: m[1]!.toLowerCase(), name: m[2]!.toLowerCase(), raw };
}

export function parseKeyTable(text: string): KeyLine[] {
  return split(text).lines.map(parseKeyLine);
}

export function parseSigningTable(text: string): SigningLine[] {
  return split(text).lines.map(parseSigningLine);
}

export function parseKeyTableFile(text: string): Table<KeyLine> {
  const s = split(text);
  return { lines: s.lines.map(parseKeyLine), endsWithNewline: s.endsWithNewline };
}

export function parseSigningTableFile(text: string): Table<SigningLine> {
  const s = split(text);
  return { lines: s.lines.map(parseSigningLine), endsWithNewline: s.endsWithNewline };
}

export function serializeTable(table: Table<{ raw: string }>): string {
  return joinLines(table.lines, table.endsWithNewline);
}

export const isKeyEntry = (l: KeyLine): l is KeyEntry => 'selector' in l;
export const isSigningEntry = (l: SigningLine): l is SigningEntry => 'pattern' in l;

/** SigningTable patterns that select every address of the domain. */
export function patternCoversDomain(pattern: string, domain: string): boolean {
  return pattern === `*@${domain}` || pattern === `@${domain}` || pattern === domain;
}

/** The key OpenDKIM signs the domain's mail with: the first SigningTable match, looked up in the KeyTable. */
export function activeKeyFor(domain: string, keys: KeyLine[], signing: SigningLine[]): KeyEntry | null {
  const sig = signing.filter(isSigningEntry).find((s) => patternCoversDomain(s.pattern, domain));
  if (!sig) return null;
  return keys.filter(isKeyEntry).find((k) => k.name === sig.name) ?? null;
}

/** Every domain the tables know: KeyTable domains that a SigningTable entry or a key name points at. */
export function tableDomains(keys: KeyLine[]): string[] {
  return [...new Set(keys.filter(isKeyEntry).map((k) => k.domain))].filter((d) => isValidDomain(d));
}

/* ------------------------------------------------------------------ key files */

/**
 * opendkim-genkey's `<selector>.txt` (BIND form, the value split into quoted chunks):
 * the chunks joined give the TXT value; `p=` alone is the public key.
 */
export function dnsValueFromTxtFile(text: string): { dnsValue: string; publicKey: string } {
  const chunks = [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
  const dnsValue = chunks.join('').replace(/\s+/g, ' ').replace(/;\s*$/, '').trim();
  const p = /(?:^|;)\s*p=([^;]*)/.exec(dnsValue);
  const publicKey = p ? p[1]!.replace(/\s+/g, '') : '';
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(publicKey)) throw new Error('no public key in the TXT file');
  return { dnsValue, publicKey };
}

/** RSA modulus length of a base64 SubjectPublicKeyInfo (or PKCS#1) key; null when it cannot be read. */
export function bitsOfPublicKey(publicKey: string): number | null {
  const der = Buffer.from(publicKey, 'base64');
  for (const type of ['spki', 'pkcs1'] as const) {
    try {
      const bits = createPublicKey({ key: der, format: 'der', type }).asymmetricKeyDetails?.modulusLength;
      if (bits) return bits;
    } catch {
      /* try the next form */
    }
  }
  return null;
}

/** `mail<yyyymm>`, then `mail<yyyymm>a` … `z`, `aa` … when taken. */
export function nextSelector(now: Date, taken: Set<string>): string {
  const base = `mail${now.toISOString().slice(0, 7).replace('-', '')}`;
  if (!taken.has(base)) return base;
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  for (let n = 0; n < 26 * 27; n++) {
    const suffix = n < 26 ? letters[n]! : letters[Math.floor(n / 26) - 1]! + letters[n % 26]!;
    if (!taken.has(base + suffix)) return base + suffix;
  }
  throw new Error('no free selector');
}

export function keysDirOf(domain: string): string {
  return `${PATHS.dkimDir}/keys/${domain}`;
}

export function runtimeKeyPath(domain: string, selector: string): string {
  return `${RUNTIME.opendkimDir}/keys/${domain}/${selector}.private`;
}

/** Rewrites (or appends) the domain's KeyTable line to point at `selector`; other lines stay. */
export function keyTableWith(table: Table<KeyLine>, domain: string, selector: string, currentName: string | null): Table<KeyLine> {
  const name = `${selector}._domainkey.${domain}`;
  const content = `${name} ${domain}:${selector}:${runtimeKeyPath(domain, selector)}`;
  const index = currentName === null ? -1 : table.lines.findIndex((l) => isKeyEntry(l) && l.name === currentName);
  return replaceOrAppend(table, index, content, parseKeyLine);
}

/** Rewrites (or appends) the domain's SigningTable line to use `selector`'s key name. */
export function signingTableWith(table: Table<SigningLine>, domain: string, selector: string): Table<SigningLine> {
  const name = `${selector}._domainkey.${domain}`;
  const index = table.lines.findIndex((l) => isSigningEntry(l) && patternCoversDomain(l.pattern, domain));
  const existing = index >= 0 ? (table.lines[index] as SigningEntry) : null;
  const content = `${existing ? content0(existing.raw).split(/\s+/).filter(Boolean)[0] : `*@${domain}`} ${name}`;
  return replaceOrAppend(table, index, content, parseSigningLine);
}

function content0(raw: string): string {
  return raw.endsWith('\r') ? raw.slice(0, -1) : raw;
}

function replaceOrAppend<L extends { raw: string }>(table: Table<L>, index: number, content: string, parse: (raw: string) => L): Table<L> {
  const cr = table.lines.some((l) => l.raw.endsWith('\r')) ? '\r' : '';
  const line = parse(content + cr);
  if (index >= 0) return { lines: table.lines.map((l, i) => (i === index ? line : l)), endsWithNewline: true };
  return { lines: [...table.lines, line], endsWithNewline: true };
}

/**
 * Has the running OpenDKIM sign a message for the domain, through its milter socket, and
 * prints `SIG <header value>` or `NOSIG`. Nothing is queued or sent: the script speaks
 * the milter protocol (v6) directly to inet:8891@localhost, as Postfix would, and quits
 * after end-of-message. `$1`/argv[1] is the (validated) domain. Waits up to 10 s for the
 * socket after a restart.
 */
export const MILTER_SELFCHECK_PY = [
  'import socket,struct,sys,time',
  'd=sys.argv[1]',
  "def pk(c,b=b''):return struct.pack('>I',len(b)+1)+c+b",
  "def z(*xs):return b''.join(x.encode()+b'\\0' for x in xs)",
  'def rx(s,n):',
  " b=b''",
  ' while len(b)<n:',
  '  x=s.recv(n-len(b))',
  '  if not x:raise EOFError',
  '  b+=x',
  ' return b',
  "def rd(s):n=struct.unpack('>I',rx(s,4))[0];b=rx(s,n);return b[:1],b[1:]",
  's=None',
  'for i in range(40):',
  ' try:',
  "  s=socket.create_connection(('127.0.0.1',8891),timeout=5);break",
  ' except OSError:time.sleep(0.25)',
  "if s is None:print('NOCONNECT');sys.exit(3)",
  "s.sendall(pk(b'O',struct.pack('>III',6,0x1FF,0)))",
  'c,b=rd(s)',
  "if c!=b'O':print('NONEG');sys.exit(4)",
  "pr=struct.unpack('>III',b[:12])[2]",
  'def st(c,data,no,nr):',
  ' if pr&no:return True',
  ' s.sendall(pk(c,data))',
  ' if pr&nr:return True',
  ' r,_=rd(s)',
  " return r==b'c'",
  "s.sendall(pk(b'D',b'C'+z('j','mailadmin-selfcheck','{daemon_name}','mailadmin-selfcheck')))",
  "ok=st(b'C',z('localhost')+b'4'+struct.pack('>H',25)+z('127.0.0.1'),0x1,0x1000) and st(b'H',z('localhost'),0x2,0x2000)",
  "s.sendall(pk(b'D',b'M'+z('i','MAILADMINSELFCHECK')))",
  "a='dkim-selfcheck@'+d",
  "ok=ok and st(b'M',z('<'+a+'>'),0x4,0x4000) and st(b'R',z('<'+a+'>'),0x8,0x8000) and st(b'T',b'',0x200,0x10000)",
  "for k,v in [('From',a),('To',a),('Subject','mailadmin DKIM self-check'),('Date','Thu, 01 Jan 2026 00:00:00 +0000')]:",
  "  ok=ok and st(b'L',z(k,' '+v if pr&0x100000 else v),0x20,0x80)",
  "ok=ok and st(b'N',b'',0x40,0x40000) and st(b'B',b'self-check, never sent\\r\\n',0x10,0x80000)",
  "if not ok:print('REFUSED');sys.exit(5)",
  "s.sendall(pk(b'E'))",
  'sig=None',
  'while True:',
  ' c,b=rd(s)',
  " if c in(b'h',b'i'):",
  "  b=b[4:] if c==b'i' else b",
  "  k,v=b.split(b'\\0')[:2]",
  "  if k.lower()==b'dkim-signature':sig=v.decode('ascii','replace')",
  " elif c in(b'a',b'c',b'r',b't',b'd',b'y'):break",
  "s.sendall(pk(b'Q'));s.close()",
  "print('SIG '+' '.join(sig.split()) if sig else 'NOSIG')",
].join('\n');

/** The selector of a DKIM-Signature header value (`s=`), or null. */
export function selectorOfSignature(value: string): string | null {
  const m = /(?:^|;)\s*s=([^;\s]+)/.exec(value);
  return m ? m[1]! : null;
}

/* ------------------------------------------------------------------ worker state */

export interface DkimDomainState {
  pending: { selector: string; createdAt: string } | null;
  retired: Array<{ selector: string; retiredAt: string }>;
}

export interface DkimStateFile {
  version: 1;
  domains: Record<string, DkimDomainState>;
}

export function emptyDkimState(): DkimStateFile {
  return { version: 1, domains: {} };
}

/** Lenient: entries that do not look right are dropped, never trusted. */
export function parseDkimState(text: string | null): DkimStateFile {
  const state = emptyDkimState();
  if (text === null || text.trim() === '') return state;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new TaskError('COMMAND_FAILED', 'The worker DKIM state file is not valid JSON', { applied: 'no' });
  }
  const domains = (raw as { domains?: unknown })?.domains;
  if (typeof domains !== 'object' || domains === null) return state;
  for (const [domain, value] of Object.entries(domains as Record<string, unknown>)) {
    if (!isValidDomain(domain) || typeof value !== 'object' || value === null) continue;
    const v = value as { pending?: unknown; retired?: unknown };
    const p = v.pending as { selector?: unknown; createdAt?: unknown } | null | undefined;
    const pending = p && typeof p.selector === 'string' && isValidSelector(p.selector) && typeof p.createdAt === 'string'
      ? { selector: p.selector, createdAt: p.createdAt } : null;
    const retired = Array.isArray(v.retired)
      ? (v.retired as Array<{ selector?: unknown; retiredAt?: unknown }>)
        .filter((r) => r && typeof r.selector === 'string' && isValidSelector(r.selector) && typeof r.retiredAt === 'string')
        .map((r) => ({ selector: r.selector as string, retiredAt: r.retiredAt as string }))
      : [];
    state.domains[domain] = { pending, retired };
  }
  return state;
}

export async function readDkimState(shell: MailserverShell): Promise<DkimStateFile> {
  return parseDkimState(await readFile(shell, PATHS.dkimState));
}

export const KEY_TABLE = `${PATHS.dkimDir}/KeyTable`;
export const SIGNING_TABLE = `${PATHS.dkimDir}/SigningTable`;

export async function readTables(shell: MailserverShell): Promise<{ keysText: string | null; signingText: string | null; keys: KeyLine[]; signing: SigningLine[] }> {
  const [keysText, signingText] = await Promise.all([readFile(shell, KEY_TABLE), readFile(shell, SIGNING_TABLE)]);
  return { keysText, signingText, keys: parseKeyTable(keysText ?? ''), signing: parseSigningTable(signingText ?? '') };
}
