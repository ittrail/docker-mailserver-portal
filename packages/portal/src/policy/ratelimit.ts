import { isIP } from 'node:net';
import type { Db } from '../db/db.js';
import { transaction } from '../db/db.js';

/**
 * Sliding-window limits in SQLite. `allow` counts the
 * hits of one key in the window and records a new hit only when it allows it, so a
 * flood of refused attempts does not keep the window closed forever. Keys are passed
 * normalized by the caller (lower-case address, client IP).
 */
export function allow(db: Db, bucket: string, key: string, limit: number, windowSeconds: number, now: Date): boolean {
  return transaction(db, () => {
    const since = new Date(now.getTime() - windowSeconds * 1000).toISOString();
    const n = (db.prepare('SELECT count(*) AS n FROM rate_hits WHERE bucket = ? AND key = ? AND at > ?').get(bucket, key, since) as { n: number }).n;
    if (n >= limit) return false;
    db.prepare('INSERT INTO rate_hits (bucket, key, at) VALUES (?, ?, ?)').run(bucket, key, now.toISOString());
    return true;
  });
}

/** Take back the newest hit of a key: an attempt that turned out right does not count. */
export function release(db: Db, bucket: string, key: string): void {
  db.prepare('DELETE FROM rate_hits WHERE id = (SELECT id FROM rate_hits WHERE bucket = ? AND key = ? ORDER BY at DESC, id DESC LIMIT 1)').run(bucket, key);
}

/** Seconds until the oldest hit of a key in the window leaves it: the `Retry-After` of a refusal. At least 1. */
export function retryAfterSeconds(db: Db, bucket: string, key: string, windowSeconds: number, now: Date): number {
  const since = new Date(now.getTime() - windowSeconds * 1000).toISOString();
  const oldest = (db.prepare('SELECT min(at) AS at FROM rate_hits WHERE bucket = ? AND key = ? AND at > ?').get(bucket, key, since) as { at: string | null }).at;
  if (oldest === null) return 1;
  return Math.max(1, Math.ceil((Date.parse(oldest) + windowSeconds * 1000 - now.getTime()) / 1000));
}

/** Remove hits older than the longest window (hourly job). */
export function pruneRateHits(db: Db, now: Date, longestWindowSeconds: number): number {
  const cutoff = new Date(now.getTime() - longestWindowSeconds * 1000).toISOString();
  return Number(db.prepare('DELETE FROM rate_hits WHERE at <= ?').run(cutoff).changes);
}

/** The eight 16-bit groups of an IPv6 address (zone id dropped, a dotted IPv4 tail read), or null. */
function ipv6Groups(ip: string): number[] | null {
  const bare = ip.replace(/%.*$/, '');
  if (isIP(bare) !== 6) return null;
  let text = bare.toLowerCase();
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') as [string, string] : [text, null];
  const part = (s: string) => (s === '' ? [] : s.split(':').map((g) => parseInt(g, 16)));
  const left = part(head);
  if (tail === null) return left;
  const right = part(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * The key of one client for every per-client limit: an IPv4 address as it is,
 * an IPv4-mapped IPv6 address as its IPv4 address, any other IPv6 address as its /64 (one
 * connection usually gets a whole /64, so per address would not limit anyone). Anything else
 * (no address at all) unchanged. The audit log keeps the full address; only limits use this.
 */
export function clientKey(ip: string): string {
  const groups = ipv6Groups(ip);
  if (groups === null) return ip;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [hi, lo] = [groups[6]!, groups[7]!];
    return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}
