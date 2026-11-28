import { createHash, randomBytes } from 'node:crypto';
import { normalize } from '@mailadmin/contract';
import type { Db } from '../db/db.js';

/**
 * Single-use links: 32 random bytes, base64url; the database holds only the
 * SHA-256 of the token. A link is used once: `consumeLink` is a single UPDATE that only
 * the first of several concurrent requests can win.
 */
export type LinkKind = 'reset' | 'admin_set' | 'recovery_confirm';

export interface LinkInfo {
  kind: LinkKind;
  mailbox: string;
  data: Record<string, string>;
}

const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function kindsOf(kind: LinkKind | LinkKind[]): LinkKind[] {
  return Array.isArray(kind) ? kind : [kind];
}

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(', ');
}

function toInfo(row: { kind: string; mailbox: string; data: string | null } | undefined): LinkInfo | null {
  if (!row) return null;
  let data: Record<string, string> = {};
  try {
    data = row.data ? (JSON.parse(row.data) as Record<string, string>) : {};
  } catch {
    data = {};
  }
  return { kind: row.kind as LinkKind, mailbox: row.mailbox, data };
}

/** Issue a link; returns the token. Only the caller ever sees it. */
export function issueLink(db: Db, kind: LinkKind, mailbox: string, ttlSeconds: number, now: Date, data?: Record<string, string>): string {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO links (token_hash, kind, mailbox, data, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?, NULL)').run(
    hashToken(token),
    kind,
    normalize(mailbox),
    JSON.stringify(data ?? {}),
    now.toISOString(),
    new Date(now.getTime() + ttlSeconds * 1000).toISOString(),
  );
  return token;
}

/** Look at a link without using it (GET pages). */
export function peekLink(db: Db, kind: LinkKind | LinkKind[], token: string, now: Date): LinkInfo | null {
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) return null;
  const kinds = kindsOf(kind);
  const row = db
    .prepare(`SELECT kind, mailbox, data FROM links WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? AND kind IN (${placeholders(kinds.length)})`)
    .get(hashToken(token), now.toISOString(), ...kinds) as { kind: string; mailbox: string; data: string | null } | undefined;
  return toInfo(row);
}

/** Use a link. Of two concurrent calls exactly one gets the link, the other null. */
export function consumeLink(db: Db, kind: LinkKind | LinkKind[], token: string, now: Date): LinkInfo | null {
  if (typeof token !== 'string' || !TOKEN_SHAPE.test(token)) return null;
  const kinds = kindsOf(kind);
  const row = db
    .prepare(
      `UPDATE links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? AND kind IN (${placeholders(kinds.length)})
       RETURNING kind, mailbox, data`,
    )
    .get(now.toISOString(), hashToken(token), now.toISOString(), ...kinds) as { kind: string; mailbox: string; data: string | null } | undefined;
  return toInfo(row);
}

/**
 * Make a used link usable again, when the change it was used for certainly did not
 * happen (the worker refused before acting). Not after its expiry.
 */
export function restoreLink(db: Db, token: string, now: Date): boolean {
  if (!TOKEN_SHAPE.test(token)) return false;
  const r = db.prepare('UPDATE links SET used_at = NULL WHERE token_hash = ? AND used_at IS NOT NULL AND expires_at > ?').run(hashToken(token), now.toISOString());
  return Number(r.changes) === 1;
}

/** End the open links of a mailbox (all kinds, or the ones named). */
export function revokeLinks(db: Db, mailbox: string, opts: { kinds?: LinkKind[] } = {}): number {
  const m = normalize(mailbox);
  const r = opts.kinds?.length
    ? db.prepare(`DELETE FROM links WHERE mailbox = ? AND kind IN (${placeholders(opts.kinds.length)})`).run(m, ...opts.kinds)
    : db.prepare('DELETE FROM links WHERE mailbox = ?').run(m);
  return Number(r.changes);
}

/** Open links of a mailbox of one kind, newest first (e.g. a recovery address waiting for confirmation). */
export function openLinks(db: Db, mailbox: string, kind: LinkKind, now: Date): Array<{ data: Record<string, string>; expiresAt: string }> {
  const rows = db
    .prepare('SELECT kind, mailbox, data, expires_at FROM links WHERE mailbox = ? AND kind = ? AND used_at IS NULL AND expires_at > ? ORDER BY created_at DESC')
    .all(normalize(mailbox), kind, now.toISOString()) as Array<{ kind: string; mailbox: string; data: string | null; expires_at: string }>;
  return rows.map((r) => ({ data: toInfo(r)!.data, expiresAt: r.expires_at }));
}

/** Remove links that expired more than a day ago (hourly job). */
export function pruneLinks(db: Db, now: Date): number {
  const cutoff = new Date(now.getTime() - 86400_000).toISOString();
  return Number(db.prepare('DELETE FROM links WHERE expires_at < ?').run(cutoff).changes);
}
