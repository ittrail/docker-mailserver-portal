/**
 * Mailbox sizes from Dovecot's quota accounting.
 *
 * Image finding: `doveadm quota get -A` also walks the alias "dummy" users the image adds
 * to its userdb when ENABLE_QUOTAS=1, and creates an empty maildir for each of them. So
 * the worker never uses -A: it asks for exactly the mailboxes in the accounts file, via
 * `-F <file>` (a pipe does not work: doveadm needs a seekable file).
 */
import { TaskError } from '../http/errors.js';
import type { MailserverShell } from './shell.js';

export interface QuotaEntry {
  usedBytes: number | null;
  messages: number | null;
  quotaBytes: number | null;
}

/** Addresses arrive on stdin, one per line; the script text is constant. */
export const QUOTA_SCRIPT = 'f=$(mktemp) || exit 1; cat > "$f" && doveadm -f tab quota get -F "$f"; rc=$?; rm -f "$f"; exit $rc';

const KIB = 1024;

function num(text: string | undefined): number | null {
  if (text === undefined || !/^\d+$/.test(text)) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/** `Username  Quota name  Type  Value  Limit  %` — STORAGE in KiB, MESSAGE as a count. */
export function parseQuota(output: string): Map<string, QuotaEntry> {
  const map = new Map<string, QuotaEntry>();
  for (const line of output.split('\n')) {
    const cols = line.replace(/\r$/, '').split('\t');
    if (cols.length < 5 || cols[0] === 'Username' || !cols[0]!.includes('@')) continue;
    const user = cols[0]!.toLowerCase();
    const entry = map.get(user) ?? { usedBytes: null, messages: null, quotaBytes: null };
    const value = num(cols[3]);
    const limit = num(cols[4]);
    if (cols[2] === 'STORAGE') {
      entry.usedBytes = value === null ? null : value * KIB;
      entry.quotaBytes = limit === null ? null : limit * KIB;
    } else if (cols[2] === 'MESSAGE') {
      entry.messages = value;
    }
    map.set(user, entry);
  }
  return map;
}

/* ------------------------------------------------------------------ quota configuration */

/**
 * Whether the image's quota configuration is active, and Dovecot's default limit.
 * Image (setup.d/dovecot.sh `_setup_dovecot_quota`): with ENABLE_QUOTAS=0 (or LDAP, or
 * SMTP_ONLY) it renames 90-quota.conf away; otherwise it sets `quota_storage_size` from
 * POSTFIX_MAILBOX_SIZE_LIMIT (`0` = no limit). Constant script text.
 */
export const QUOTA_CONFIG_SCRIPT =
  'if [ -f /etc/dovecot/conf.d/90-quota.conf ]; then echo on; doveconf -h quota_storage_size; else echo off; fi';

export interface QuotaConfig {
  enabled: boolean;
  /** The limit of a mailbox without a line of its own; null = no limit. */
  defaultBytes: number | null;
}

const SIZE_UNIT: Record<string, number> = { '': 1, b: 1, k: KIB, m: KIB ** 2, g: KIB ** 3, t: KIB ** 4 };

/**
 * A Dovecot size setting as doveconf prints it: `0`, `10M` (as configured), `64 k` (a
 * built-in default), plain bytes. Binary units. `0` → null (no limit); unreadable → undefined.
 */
export function dovecotSizeToBytes(text: string): number | null | undefined {
  const m = /^(\d+)\s*([bkmgt]?)$/i.exec(text.trim());
  if (!m) return undefined;
  const bytes = Number(m[1]) * SIZE_UNIT[m[2]!.toLowerCase()]!;
  if (!Number.isSafeInteger(bytes)) return undefined;
  return bytes === 0 ? null : bytes;
}

/** null when the output is not what the script prints. */
export function parseQuotaConfig(stdout: string): QuotaConfig | null {
  const lines = stdout.split('\n').map((l) => l.replace(/\r$/, ''));
  if (lines[0] === 'off') return { enabled: false, defaultBytes: null };
  if (lines[0] !== 'on' || lines[1] === undefined) return null;
  const size = dovecotSizeToBytes(lines[1]);
  return size === undefined ? null : { enabled: true, defaultBytes: size };
}

/** Throws COMMAND_FAILED (applied 'no') when it cannot be read; MAILSERVER_UNAVAILABLE from the shell. */
export async function readQuotaConfig(shell: MailserverShell): Promise<QuotaConfig> {
  const r = await shell.exec(['sh', '-c', QUOTA_CONFIG_SCRIPT]);
  const config = r.exitCode === 0 ? parseQuotaConfig(r.stdout) : null;
  if (config === null) throw new TaskError('COMMAND_FAILED', "Could not read the mailserver's quota configuration", { applied: 'no' });
  return config;
}

/* ------------------------------------------------------------------ sizes */

/** Sizes for exactly these addresses. A size that cannot be read is absent, never an error. */
export async function readQuota(shell: MailserverShell, addresses: readonly string[]): Promise<Map<string, QuotaEntry>> {
  if (addresses.length === 0) return new Map();
  const r = await shell.exec(['sh', '-c', QUOTA_SCRIPT, 'sh'], { stdin: addresses.map((a) => a + '\n').join(''), timeoutMs: 60_000 });
  if (r.exitCode !== 0 && r.stdout.trim() === '') return new Map();
  const wanted = new Set(addresses);
  const all = parseQuota(r.stdout);
  return new Map([...all].filter(([user]) => wanted.has(user)));
}
