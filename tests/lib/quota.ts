/**
 * Quota proofs at the mailserver. What the file says, what Dovecot applies, and what
 * the image itself makes of the file (its own `_add_attribute_dovecot_quota`, run read-only in
 * the mailserver container). Nothing here asks the worker whether something worked.
 */
import { ENV } from './env.js';
import { exec } from './docker.js';
import { MS } from './fixtures.js';
import { must, readText, run } from './mailserver.js';

export const MiB = 1_048_576;
export const GiB = 1_073_741_824;

/** The quota file, byte for byte (the seed writes it empty). */
export async function quotaFile(): Promise<string> {
  return readText(MS.quotas);
}

/** Its `address:value` lines in file order (other lines are skipped). */
export function quotaLines(text: string): Array<{ address: string; value: string }> {
  const out: Array<{ address: string; value: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const i = line.lastIndexOf(':');
    if (i <= 0) continue;
    out.push({ address: line.slice(0, i), value: line.slice(i + 1) });
  }
  return out;
}

/** What the worker writes for a quota: whole `M`; null → '0'. */
export function quotaValue(bytes: number | null): string {
  return bytes === null ? '0' : `${bytes / MiB}M`;
}

export interface DovecotQuota {
  /** The STORAGE limit Dovecot applies, in KiB; null for `-` (no limit). */
  limitKiB: number | null;
  usedKiB: number;
}

/** `doveadm quota get -u <address>`, the STORAGE row (tab format, columns found by header). */
export async function dovecotQuota(address: string): Promise<DovecotQuota> {
  const out = await must(['doveadm', '-f', 'tab', 'quota', 'get', '-u', address]);
  const [head = '', ...rows] = out.trimEnd().split('\n');
  const cols = head.split('\t').map((c) => c.trim().toLowerCase());
  const type = cols.indexOf('type');
  const value = cols.indexOf('value');
  const limit = cols.indexOf('limit');
  const row = rows.map((r) => r.split('\t')).find((r) => (r[type] ?? '').trim() === 'STORAGE');
  if (type < 0 || value < 0 || limit < 0 || !row) throw new Error(`doveadm quota get -u ${address}: no STORAGE row in ${JSON.stringify(out)}`);
  const lim = (row[limit] ?? '').trim();
  return { limitKiB: lim === '-' || lim === '' ? null : Number(lim), usedKiB: Number((row[value] ?? '').trim()) };
}

/**
 * The grace Dovecot gives the account (`doveadm user`, field `quota_storage_grace`), in bytes;
 * null when it has none. The image sets it to a tenth of the limit, whole M rounded down (F17:
 * 3M → 0M; 10M → 1M). Measured on 2026-11-28 (10M, grace 1M), the quota service
 * Postfix asks at RCPT answers 552 when the mailbox is at or over its limit, whatever the size,
 * and below it when usage plus the announced size is above limit plus grace.
 */
export async function dovecotGrace(address: string): Promise<number | null> {
  const out = await must(['doveadm', 'user', address]);
  const v = /^quota_storage_grace\s+(\d+)([kKmMgG]?)\s*$/m.exec(out);
  if (!v) return null;
  const unit = { '': 1, k: 1024, m: MiB, g: GiB }[(v[2] ?? '').toLowerCase()] ?? 1;
  return Number(v[1]) * unit;
}

/** The KiB Dovecot shows for a limit in bytes (Dovecot's own unit; whole MiB divide exactly). */
export function kib(bytes: number | null): number | null {
  return bytes === null ? null : bytes / 1024;
}

/**
 * The image as the judge: for each account, the attributes the image's own
 * `_add_attribute_dovecot_quota` gives it from the quota file as it is now. The function only
 * reads the file (grep); sourcing accounts.sh defines functions and runs nothing. The result
 * is the value of `userdb_quota_storage_size`, or null when the image adds none.
 */
const JUDGE = `
source /usr/local/bin/helpers/accounts.sh
while IFS= read -r account; do
  [ -n "$account" ] || continue
  printf '%s\\t%s\\n' "$account" "$(_add_attribute_dovecot_quota "$account" '')"
done
`;

export async function imageJudge(accounts: readonly string[]): Promise<Map<string, string | null>> {
  const r = await exec(ENV.mailserverContainer, ['bash', '-c', JUDGE], { stdin: `${accounts.join('\n')}\n`, timeoutMs: 120_000 });
  if (r.exitCode !== 0) throw new Error(`the image's _add_attribute_dovecot_quota failed: ${r.stderr.toString()}`);
  const out = new Map<string, string | null>();
  for (const line of r.stdout.toString('utf8').split('\n')) {
    if (!line) continue;
    const [account = '', attrs = ''] = line.split('\t');
    out.set(account, /(?:^|\s)userdb_quota_storage_size=(\S+)/.exec(attrs)?.[1] ?? null);
  }
  return out;
}

/** Every account of the accounts file, as the image reads them (login names before `|`). */
export async function allAccounts(): Promise<string[]> {
  return (await readText(MS.accounts))
    .split('\n')
    .map((l) => l.split('|')[0]?.trim() ?? '')
    .filter((a) => a !== '' && !a.startsWith('#'));
}

/**
 * Whether the image's verdict for an account matches what was intended: an own quota gives
 * exactly its value; no quota of its own gives nothing or `0` (unlimited; the test stack has
 * no default, so a protective line of the worker carries `0`, F17).
 */
export function judgedAs(verdict: string | null | undefined, intendedBytes: number | null): boolean {
  if (intendedBytes === null) return verdict === null || verdict === '0';
  return verdict === quotaValue(intendedBytes);
}

/** Every account the image would give a different limit than `intended` (address → bytes|null). Lists mismatches. */
export async function judgeAll(intended: ReadonlyMap<string, number | null>): Promise<string[]> {
  const verdict = await imageJudge([...intended.keys()]);
  const wrong: string[] = [];
  for (const [address, bytes] of intended) {
    const v = verdict.get(address);
    if (!judgedAs(v, bytes)) wrong.push(`${address}: image gives ${v === null ? 'no limit' : v} , intended ${bytes === null ? 'no limit' : quotaValue(bytes)}`);
  }
  return wrong;
}

/** The image's verdict for every account of the stack (to show that nobody else's limit moved). */
export async function judgeEverybody(): Promise<Map<string, string | null>> {
  return imageJudge(await allAccounts());
}

function maildirOf(address: string): string {
  const at = address.lastIndexOf('@');
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(local) || !/^[a-z0-9.-]+$/.test(domain)) throw new Error(`bad address ${address}`);
  return `/var/mail/${domain}/${local}`;
}

/**
 * Writes one message of `bytes` bytes straight into the mailbox's Maildir (`cur/`), as the
 * mail user (uid 5000, DMS_VMAIL_UID), then lets Dovecot count it (`doveadm quota recalc`).
 * Quicker and more exact than sending megabytes over SMTP; the message is a valid one.
 * Its lines end in CRLF: Dovecot's quota counts virtual sizes (a bare LF as two bytes), so
 * with LF lines 10 MiB counted as 10373 KiB, not 10240 (measured 2026-11-28); with CRLF the
 * count is exactly `bytes`. Returns the file name (for `unfill`).
 */
const FILL = `
import os, sys, time
root, size, tag = sys.argv[1], int(sys.argv[2]), sys.argv[3]
cur = os.path.join(root, 'cur')
os.makedirs(cur, exist_ok=True)
name = '%d.M0P%d.quotafill-%s:2,S' % (int(time.time()), os.getpid(), tag)
head = ('From: <fill@runner.mailadmin.test>\\r\\nTo: <%s>\\r\\nSubject: quota fill %s\\r\\n'
        'Message-ID: <%s@runner.mailadmin.test>\\r\\nDate: Sat, 28 Nov 2026 12:00:00 +0000\\r\\n\\r\\n' % (tag, tag, tag)).encode()
line = b'x' * 76 + b'\\r\\n'
with open(os.path.join(cur, name), 'wb') as fh:
    fh.write(head)
    left = max(size - len(head), 0)
    while left > 0:
        chunk = line * 4096
        fh.write(chunk[:left])
        left -= min(left, len(chunk))
print(name)
`;

export async function fill(address: string, bytes: number, tag: string): Promise<string> {
  // Dovecot creates the Maildir (cur/new/tmp) on first access.
  await must(['doveadm', 'mailbox', 'status', '-u', address, 'messages', 'INBOX']);
  const r = await exec(ENV.mailserverContainer, ['python3', '-c', FILL, maildirOf(address), String(bytes), tag], { user: '5000:5000' });
  if (r.exitCode !== 0) throw new Error(`filling ${address} failed: ${r.stderr.toString()}`);
  await must(['doveadm', 'quota', 'recalc', '-u', address]);
  return r.stdout.toString('utf8').trim();
}

export async function unfill(address: string, file: string): Promise<void> {
  if (!/^[0-9]+\.M0P[0-9]+\.quotafill-[a-z0-9-]+:2,S$/.test(file)) throw new Error(`not a fill file: ${file}`);
  await run(['rm', '-f', '--', `${maildirOf(address)}/cur/${file}`]);
  await must(['doveadm', 'quota', 'recalc', '-u', address]);
}
