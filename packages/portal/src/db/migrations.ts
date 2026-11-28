/**
 * Numbered, forward-only migrations. Never edit one that has shipped; add a new one.
 *
 * Conventions: addresses and domains are stored normalized (trimmed, lower case);
 * times are ISO 8601 UTC strings as `Date#toISOString` writes them, so they compare
 * correctly as text. No secret is stored in clear: links and sessions by SHA-256.
 */
export const MIGRATIONS: readonly string[] = [
  // 1 — roles, domains, recovery contacts, links, sessions, rate limits
  `
  CREATE TABLE server_admins (
    email      TEXT PRIMARY KEY,
    added_at   TEXT NOT NULL,
    added_by   TEXT NOT NULL
  );
  CREATE TABLE domain_admins (
    email      TEXT NOT NULL,
    domain     TEXT NOT NULL,
    added_at   TEXT NOT NULL,
    added_by   TEXT NOT NULL,
    PRIMARY KEY (email, domain)
  );
  CREATE INDEX domain_admins_domain ON domain_admins (domain);
  CREATE TABLE domains (
    name          TEXT PRIMARY KEY,
    mailbox_limit INTEGER,
    created_at    TEXT NOT NULL,
    created_by    TEXT NOT NULL
  );
  CREATE TABLE recovery_contacts (
    mailbox     TEXT NOT NULL,
    type        TEXT NOT NULL CHECK (type IN ('email')),
    value       TEXT NOT NULL,
    verified_at TEXT,
    set_by      TEXT NOT NULL,
    set_at      TEXT NOT NULL,
    PRIMARY KEY (mailbox, type)
  );
  CREATE TABLE links (
    token_hash TEXT PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('reset', 'admin_set', 'recovery_confirm')),
    mailbox    TEXT NOT NULL,
    data       TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at    TEXT
  );
  CREATE INDEX links_mailbox ON links (mailbox);
  CREATE INDEX links_expires ON links (expires_at);
  CREATE TABLE sessions (
    id_hash      TEXT PRIMARY KEY,
    kind         TEXT NOT NULL CHECK (kind IN ('anon', 'mailbox', 'admin')),
    csrf         TEXT NOT NULL,
    data         TEXT NOT NULL DEFAULT '{}',
    mailbox      TEXT,
    admin_email  TEXT,
    admin_sub    TEXT,
    created_at   TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    expires_at   TEXT NOT NULL
  );
  CREATE INDEX sessions_mailbox ON sessions (mailbox);
  CREATE INDEX sessions_expires ON sessions (expires_at);
  CREATE TABLE rate_hits (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    bucket TEXT NOT NULL,
    key    TEXT NOT NULL,
    at     TEXT NOT NULL
  );
  CREATE INDEX rate_hits_lookup ON rate_hits (bucket, key, at);
  `,
  // 2 — audit log, DNS results, fail2ban notes
  `
  CREATE TABLE audit (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    ts      TEXT NOT NULL,
    actor   TEXT NOT NULL,
    role    TEXT NOT NULL,
    ip      TEXT NOT NULL,
    action  TEXT NOT NULL,
    target  TEXT NOT NULL,
    domain  TEXT,
    outcome TEXT NOT NULL,
    detail  TEXT
  );
  CREATE INDEX audit_ts ON audit (ts);
  CREATE INDEX audit_domain ON audit (domain, ts);
  CREATE INDEX audit_actor ON audit (actor, ts);
  CREATE TABLE dns_results (
    domain     TEXT PRIMARY KEY,
    checked_at TEXT NOT NULL,
    overall    TEXT NOT NULL,
    report     TEXT NOT NULL
  );
  CREATE TABLE fail2ban_notes (
    ip     TEXT PRIMARY KEY,
    note   TEXT NOT NULL,
    by     TEXT NOT NULL,
    at     TEXT NOT NULL
  );
  `,
  // 3 (0.3.0) — storage budget per domain, releases of the admin sign-in with the mailbox
  // password. Only new tables, each IF NOT EXISTS: the step back to 0.2.0 (db/step-back.ts)
  // leaves them in place, and this migration then runs again over them.
  `
  CREATE TABLE IF NOT EXISTS domain_storage (
    domain       TEXT PRIMARY KEY,
    budget_bytes INTEGER NOT NULL,
    set_at       TEXT NOT NULL,
    set_by       TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS mailbox_signin_grants (
    email      TEXT PRIMARY KEY,
    granted_at TEXT NOT NULL,
    granted_by TEXT NOT NULL
  );
  `,
];
