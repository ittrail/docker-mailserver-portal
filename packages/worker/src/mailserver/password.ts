/**
 * SHA512-CRYPT ($6$, Ulrich Drepper's "Unix crypt using SHA-256 and SHA-512", the scheme
 * docker-mailserver's `setup email add` and `doveadm pw -s SHA512-CRYPT` write), in plain
 * TypeScript on node:crypto. The password never leaves the worker process: no argv, no
 * stdin to the container, no log line.
 *
 * Accepted stored forms: `{SHA512-CRYPT}$6$…`, `{CRYPT}$6$…`, bare `$6$…`, with or without
 * `rounds=N$` (N up to MAX_ROUNDS). Anything else verifies as false with one warning that
 * names only the scheme.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Logger } from '../log.js';

const ITOA64 = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const DEFAULT_ROUNDS = 5000;
const MIN_ROUNDS = 1000;
/** Stored hashes with more rounds are refused: one verification must stay cheap. */
export const MAX_ROUNDS = 100_000;
const SALT_MAX = 16;

/** Counts hash computations (tests check that every verification does exactly one). */
export const stats = { computations: 0 };

function sha512(...parts: Buffer[]): Buffer {
  const h = createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest();
}

/** `length` bytes made of repeated copies of `block`. */
function repeatTo(block: Buffer, length: number): Buffer {
  const out = Buffer.alloc(length);
  for (let i = 0; i < length; i += block.length) block.copy(out, i, 0, Math.min(block.length, length - i));
  return out;
}

const ORDER: Array<[number, number, number]> = [
  [0, 21, 42], [22, 43, 1], [44, 2, 23], [3, 24, 45], [25, 46, 4], [47, 5, 26], [6, 27, 48],
  [28, 49, 7], [50, 8, 29], [9, 30, 51], [31, 52, 10], [53, 11, 32], [12, 33, 54], [34, 55, 13],
  [56, 14, 35], [15, 36, 57], [37, 58, 16], [59, 17, 38], [18, 39, 60], [40, 61, 19], [62, 20, 41],
];

function encode(c: Buffer): string {
  let out = '';
  const put = (b2: number, b1: number, b0: number, n: number) => {
    let w = (b2 << 16) | (b1 << 8) | b0;
    for (let i = 0; i < n; i++) {
      out += ITOA64[w & 0x3f];
      w >>>= 6;
    }
  };
  for (const [a, b, d] of ORDER) put(c[a]!, c[b]!, c[d]!, 4);
  put(0, 0, c[63]!, 2);
  return out;
}

interface Settings { rounds: number; explicitRounds: boolean; salt: string }

/** Parses `$6$[rounds=N$]salt[$…]`; null when it is not that shape or N is above MAX_ROUNDS. */
function parseSettings(setting: string): Settings | null | 'rounds' {
  if (!setting.startsWith('$6$')) return null;
  let rest = setting.slice(3);
  let rounds = DEFAULT_ROUNDS;
  let explicitRounds = false;
  const m = /^rounds=(\d{1,10})\$/.exec(rest);
  if (m) {
    const n = Number(m[1]);
    if (n > MAX_ROUNDS) return 'rounds';
    rounds = Math.max(MIN_ROUNDS, n);
    explicitRounds = true;
    rest = rest.slice(m[0].length);
  }
  const end = rest.indexOf('$');
  const salt = (end < 0 ? rest : rest.slice(0, end)).slice(0, SALT_MAX);
  return { rounds, explicitRounds, salt };
}

function compute(password: string, s: Settings): string {
  stats.computations++;
  const p = Buffer.from(password, 'utf8');
  const salt = Buffer.from(s.salt, 'latin1');

  const b = sha512(p, salt, p);
  const aParts: Buffer[] = [p, salt];
  let cnt: number;
  for (cnt = p.length; cnt > 64; cnt -= 64) aParts.push(b);
  aParts.push(b.subarray(0, cnt));
  for (cnt = p.length; cnt > 0; cnt >>= 1) aParts.push(cnt & 1 ? b : p);
  let c = sha512(...aParts);

  const dp = sha512(...Array.from({ length: p.length }, () => p));
  const pSeq = repeatTo(dp, p.length);
  const ds = sha512(...Array.from({ length: 16 + c[0]! }, () => salt));
  const sSeq = repeatTo(ds, salt.length);

  for (let i = 0; i < s.rounds; i++) {
    const h = createHash('sha512');
    h.update(i & 1 ? pSeq : c);
    if (i % 3 !== 0) h.update(sSeq);
    if (i % 7 !== 0) h.update(pSeq);
    h.update(i & 1 ? c : pSeq);
    c = h.digest();
  }
  return `$6$${s.explicitRounds ? `rounds=${s.rounds}$` : ''}${s.salt}$${encode(c)}`;
}

/** crypt(3) with a `$6$…` setting string. Throws for any other setting. */
export function sha512Crypt(password: string, setting: string): string {
  const s = parseSettings(setting);
  if (s === null || s === 'rounds') throw new Error('sha512Crypt: unsupported setting');
  return compute(password, s);
}

function newSalt(): string {
  // 256 is a multiple of 64, so `byte & 63` is uniform.
  return [...randomBytes(SALT_MAX)].map((x) => ITOA64[x & 63]).join('');
}

/** A new `{SHA512-CRYPT}$6$<16-char salt>$<hash>` with the default 5000 rounds. */
export function hashPassword(password: string): string {
  return '{SHA512-CRYPT}' + compute(password, { rounds: DEFAULT_ROUNDS, explicitRounds: false, salt: newSalt() });
}

/** The stand-in that unknown and deactivated addresses are checked against. */
const DUMMY = { rounds: DEFAULT_ROUNDS, explicitRounds: false, salt: newSalt() };
const DUMMY_HASH = compute(randomBytes(24).toString('base64'), DUMMY);
stats.computations = 0;

function constantEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, 'latin1');
  const y = Buffer.from(b, 'latin1');
  if (x.length !== y.length) {
    timingSafeEqual(x, x);
    return false;
  }
  return timingSafeEqual(x, y);
}

function schemeLabel(stored: string): string {
  const m = /^\{([A-Za-z0-9.-]{1,32})\}/.exec(stored);
  if (m) return `{${m[1]!.toUpperCase()}}`;
  const d = /^\$([A-Za-z0-9]{1,10})\$/.exec(stored);
  return d ? `crypt id ${d[1]}` : 'unknown';
}

/**
 * Exactly one hash computation per call, whatever `stored` is. `stored === null` (unknown
 * or deactivated address) is checked against a fixed dummy and is always false.
 */
export function verifyPassword(password: string, stored: string | null, log: Logger): boolean {
  if (stored === null) {
    constantEqual(compute(password, DUMMY), DUMMY_HASH);
    return false;
  }
  const label = schemeLabel(stored);
  const body = /^\{(SHA512-CRYPT|CRYPT)\}/i.test(stored) ? stored.slice(stored.indexOf('}') + 1) : stored;
  const settings = parseSettings(body);
  if (settings === null || settings === 'rounds') {
    log.warn('stored password hash has a scheme the worker cannot verify', { scheme: settings === 'rounds' ? `${label} rounds>${MAX_ROUNDS}` : label });
    constantEqual(compute(password, DUMMY), DUMMY_HASH);
    return false;
  }
  return constantEqual(compute(password, settings), body);
}
