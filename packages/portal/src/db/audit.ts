import { domainOf, isValidDomain, normalize } from '@mailadmin/contract';
import type { Db } from './db.js';

/**
 * Every action the portal writes into the audit trail. The codes in the database stay as
 * they are; the Protokoll page names each one in plain words (`audit.action.<code>`), and a
 * test finds every code written in src and checks it is here and named in both languages.
 */
export const AUDIT_ACTIONS = [
  'admin.server_add',
  'admin.server_remove',
  'admin.domain_add',
  'admin.domain_remove',
  'admin.signin',
  'admin.signout',
  'admin.mailbox_signin_grant',
  'admin.mailbox_signin_revoke',
  'admin.bootstrap_cleanup',
  'alias.add_target',
  'alias.remove_target',
  'dkim.create_pending',
  'dkim.discard_pending',
  'dkim.switch',
  'domain.add',
  'domain.limit',
  'domain.budget_set',
  'fail2ban.unban',
  'fail2ban.ignore_add',
  'fail2ban.ignore_remove',
  'fail2ban.thresholds_set',
  'fail2ban.thresholds_reset',
  'mailbox.create',
  'mailbox.password_set',
  'mailbox.link_create',
  'mailbox.recovery_set',
  'mailbox.deactivate',
  'mailbox.reactivate',
  'mailbox.delete',
  'mailbox.restore',
  'mailbox.make_receiving',
  'mailbox.make_sendonly',
  'mailbox.quota_set',
  'mailbox.quota_remove',
  'mailbox.reset_request',
  'mailbox.password_reset',
  'mailbox.password_change',
  'mailbox.login',
  'mailbox.recovery_propose',
  'mailbox.recovery_confirm',
  'mail.failed',
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const ACTION_SET: ReadonlySet<string> = new Set(AUDIT_ACTIONS);

/** A code this portal writes (an older or foreign row may hold any string). */
export function isAuditAction(value: string): value is AuditAction {
  return ACTION_SET.has(value);
}

/**
 * One line of the audit trail: who, from where, did what to what, with
 * which outcome. Never a password, a link, a token or a session id: callers pass
 * addresses, domains, IPs and short codes only, and `detail` is a short code string too.
 */
export interface AuditEntry {
  actor: string;
  /** server_admin · domain_admin · mailbox · anonymous · none · system */
  role: string;
  ip: string;
  action: AuditAction;
  target: string;
  /** Derived from the target when it is an address or a domain. */
  domain?: string | null;
  outcome: string;
  detail?: string | null;
}

export interface AuditRow extends Required<Omit<AuditEntry, 'action' | 'domain' | 'detail'>> {
  id: number;
  /** Usually an AuditAction; rows from older versions may hold another code. */
  action: string;
  ts: string;
  domain: string | null;
  detail: string | null;
}

function domainFor(target: string): string | null {
  const t = normalize(target);
  if (t.includes('@')) {
    const d = domainOf(t);
    return d === '' ? null : d;
  }
  return isValidDomain(t) ? t : null;
}

export function audit(db: Db, now: Date, e: AuditEntry): void {
  db.prepare('INSERT INTO audit (ts, actor, role, ip, action, target, domain, outcome, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    now.toISOString(),
    normalize(e.actor),
    e.role,
    e.ip,
    e.action,
    e.target,
    e.domain === undefined ? domainFor(e.target) : e.domain,
    e.outcome,
    e.detail ?? null,
  );
}

export interface AuditFilter {
  from?: string;
  to?: string;
  actor?: string;
  domain?: string;
  action?: string;
}

export function listAudit(db: Db, filter: AuditFilter, page: number, pageSize: number): { total: number; rows: AuditRow[] } {
  const where: string[] = [];
  const args: string[] = [];
  if (filter.from) {
    where.push('ts >= ?');
    args.push(filter.from);
  }
  if (filter.to) {
    where.push('ts < ?');
    args.push(filter.to);
  }
  if (filter.actor) {
    where.push('actor = ?');
    args.push(normalize(filter.actor));
  }
  if (filter.domain) {
    where.push('domain = ?');
    args.push(normalize(filter.domain));
  }
  if (filter.action) {
    where.push('(action = ? OR action LIKE ?)');
    args.push(filter.action, `${filter.action}.%`);
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (db.prepare(`SELECT count(*) AS n FROM audit ${clause}`).get(...args) as { n: number }).n;
  const rows = db
    .prepare(`SELECT * FROM audit ${clause} ORDER BY ts DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...args, pageSize, (page - 1) * pageSize) as unknown as AuditRow[];
  return { total, rows };
}

/** Offered in the filter even before the first entry: an admin checks for lost mails with it. */
const ALWAYS_OFFERED: AuditAction[] = ['mail.failed'];

/** Distinct action names, for the filter. */
export function auditActions(db: Db): string[] {
  const found = (db.prepare('SELECT DISTINCT action FROM audit ORDER BY action').all() as Array<{ action: string }>).map((r) => r.action);
  return [...new Set([...found, ...ALWAYS_OFFERED])].sort();
}

/** Delete entries older than the retention (daily job). */
export function pruneAudit(db: Db, now: Date, retentionDays: number): number {
  const cutoff = new Date(now.getTime() - retentionDays * 86400_000).toISOString();
  return db.prepare('DELETE FROM audit WHERE ts < ?').run(cutoff).changes as number;
}
