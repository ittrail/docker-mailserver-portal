import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { normalize } from '@mailadmin/contract';
import type { Db } from '../db/db.js';
import type { Config } from '../config.js';

export type SessionKind = 'anon' | 'mailbox' | 'admin';

export interface SessionRecord {
  idHash: string;
  kind: SessionKind;
  csrf: string;
  /**
   * Small per-session state, e.g. a pending sign-in (`oidcTx`), or for an admin session the
   * way it began (`via`, since 0.3.0; see `sessionVia`). Never a secret of the mailserver.
   */
  data: Record<string, unknown>;
  mailbox: string | null;
  adminEmail: string | null;
  adminSub: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
}

export const SESSION_COOKIE = '__Host-mailadmin';

/** How an admin session began: through the sign-in service or with the mailbox password. */
export type SessionVia = 'service' | 'mailbox';

/** The way an admin session began; a session written by 0.2.0 has none and counts as `service`. */
export function sessionVia(record: Pick<SessionRecord, 'data'>): SessionVia {
  return record.data.via === 'mailbox' ? 'mailbox' : 'service';
}
/** An anonymous session (CSRF secret, pending sign-in) lives this long after its last use. */
export const ANON_IDLE_SECONDS = 12 * 3600;

export function hashId(id: string): string {
  return createHash('sha256').update(id).digest('hex');
}

export function sessionCookie(id: string): string {
  return `${SESSION_COOKIE}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export function safeEqual(a: string, b: string): boolean {
  const ah = createHash('sha256').update(a, 'utf8').digest();
  const bh = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ah, bh) && a.length === b.length;
}

function fromRow(r: Record<string, unknown>): SessionRecord {
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(String(r.data ?? '{}')) as Record<string, unknown>;
  } catch {
    data = {};
  }
  return {
    idHash: r.id_hash as string,
    kind: r.kind as SessionKind,
    csrf: r.csrf as string,
    data,
    mailbox: (r.mailbox as string | null) ?? null,
    adminEmail: (r.admin_email as string | null) ?? null,
    adminSub: (r.admin_sub as string | null) ?? null,
    createdAt: r.created_at as string,
    lastSeenAt: r.last_seen_at as string,
    expiresAt: r.expires_at as string,
  };
}

/**
 * Server-side sessions in SQLite. The cookie holds 32 random bytes; the table holds
 * their SHA-256. Lifetimes: admin 30 min idle / 8 h in total, mailbox 15 min from
 * creation, anonymous 12 h idle.
 */
export class SessionStore {
  constructor(
    private readonly db: Db,
    private readonly config: Pick<Config, 'mailboxSessionSeconds' | 'adminSessionIdleSeconds' | 'adminSessionMaxSeconds'>,
  ) {}

  /** The live session for a cookie value; an expired one is deleted and gives null. */
  load(id: string | undefined, now: Date): SessionRecord | null {
    if (!id || !/^[A-Za-z0-9_-]{43}$/.test(id)) return null;
    const row = this.db.prepare('SELECT * FROM sessions WHERE id_hash = ?').get(hashId(id)) as Record<string, unknown> | undefined;
    if (!row) return null;
    const rec = fromRow(row);
    if (now.toISOString() >= rec.expiresAt) {
      this.destroy(rec.idHash);
      return null;
    }
    return rec;
  }

  private expiry(kind: SessionKind, createdAt: Date, lastSeen: Date): string {
    switch (kind) {
      case 'anon':
        return new Date(lastSeen.getTime() + ANON_IDLE_SECONDS * 1000).toISOString();
      case 'mailbox':
        return new Date(createdAt.getTime() + this.config.mailboxSessionSeconds * 1000).toISOString();
      case 'admin': {
        const idle = lastSeen.getTime() + this.config.adminSessionIdleSeconds * 1000;
        const max = createdAt.getTime() + this.config.adminSessionMaxSeconds * 1000;
        return new Date(Math.min(idle, max)).toISOString();
      }
    }
  }

  /** Remove every session past its expiry (hourly job). */
  pruneExpired(now: Date): number {
    return Number(this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now.toISOString()).changes);
  }

  /** A new session; returns the cookie value (only here, never stored) and the record. */
  create(
    kind: SessionKind,
    now: Date,
    who: { mailbox?: string; adminEmail?: string; adminSub?: string; data?: Record<string, unknown> } = {},
  ): { id: string; record: SessionRecord } {
    const id = randomBytes(32).toString('base64url');
    const record: SessionRecord = {
      idHash: hashId(id),
      kind,
      csrf: randomBytes(32).toString('base64url'),
      data: { ...who.data },
      mailbox: who.mailbox ? normalize(who.mailbox) : null,
      adminEmail: who.adminEmail ? normalize(who.adminEmail) : null,
      adminSub: who.adminSub ?? null,
      createdAt: now.toISOString(),
      lastSeenAt: now.toISOString(),
      expiresAt: this.expiry(kind, now, now),
    };
    this.db
      .prepare(
        `INSERT INTO sessions (id_hash, kind, csrf, data, mailbox, admin_email, admin_sub, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(record.idHash, kind, record.csrf, JSON.stringify(record.data), record.mailbox, record.adminEmail, record.adminSub, record.createdAt, record.lastSeenAt, record.expiresAt);
    return { id, record };
  }

  /** Mark a request: moves the idle expiry of admin and anonymous sessions. */
  touch(record: SessionRecord, now: Date): void {
    if (record.kind === 'mailbox') return;
    record.lastSeenAt = now.toISOString();
    record.expiresAt = this.expiry(record.kind, new Date(record.createdAt), now);
    this.db.prepare('UPDATE sessions SET last_seen_at = ?, expires_at = ? WHERE id_hash = ?').run(record.lastSeenAt, record.expiresAt, record.idHash);
  }

  saveData(record: SessionRecord): void {
    this.db.prepare('UPDATE sessions SET data = ? WHERE id_hash = ?').run(JSON.stringify(record.data), record.idHash);
  }

  destroy(idHash: string): void {
    this.db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(idHash);
  }

  /** End every session of a mailbox, except the one given. */
  destroyMailboxSessions(mailbox: string, exceptIdHash?: string): number {
    const m = normalize(mailbox);
    const r = exceptIdHash
      ? this.db.prepare('DELETE FROM sessions WHERE mailbox = ? AND id_hash <> ?').run(m, exceptIdHash)
      : this.db.prepare('DELETE FROM sessions WHERE mailbox = ?').run(m);
    return Number(r.changes);
  }

  /**
   * End the admin sessions begun with this address's mailbox password (since 0.3.0); the
   * mailbox's own sessions stay.
   */
  destroyMailboxAdminSessions(mailbox: string): number {
    return Number(this.db.prepare("DELETE FROM sessions WHERE kind = 'admin' AND mailbox = ?").run(normalize(mailbox)).changes);
  }

  /** Remove expired rows (hourly job). */
  sweep(now: Date): number {
    return this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now.toISOString()).changes as number;
  }
}
