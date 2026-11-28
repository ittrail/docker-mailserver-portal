/**
 * Dovecot's quota side for the FakeShell: `doveadm quota get` (QUOTA_SCRIPT) answers for the
 * accounts in the accounts file, with the limit the image would give each one from the
 * quota file as it is now (its first-match lookup, F16) or the default; QUOTA_CONFIG_SCRIPT
 * answers on/off and the default. Usage comes from `usage` (KiB and message count).
 */
import { accounts, parseAccounts } from '../src/mailserver/accounts.js';
import { PATHS } from '../src/mailserver/paths.js';
import { QUOTA_CONFIG_SCRIPT, QUOTA_SCRIPT, dovecotSizeToBytes, parseQuota } from '../src/mailserver/quota.js';
import { imageQuotaValueFor, parseQuotaFile, quotaValueToBytes } from '../src/mailserver/quota-file.js';
import { fail, ok, type FakeShell } from './fake-shell.js';

export class FakeDovecot {
  enabled = true;
  /** What `doveconf -h quota_storage_size` prints. */
  defaultSetting = '0';
  usage = new Map<string, { kib: number; messages: number | null }>();
  /** Changes the limit (KiB, null = none) Dovecot reports, to fake a server that disagrees. */
  report: (address: string, limitKiB: number | null) => number | null = (_a, l) => l;
  /** Whether doveadm answers at all. */
  answering = true;
  /** Accounts doveadm gives no row for. */
  missing = new Set<string>();
  /** Reads (by the addresses asked for) that doveadm answers with no row at all. */
  blank: (addresses: readonly string[]) => boolean = () => false;

  constructor(private readonly sh: FakeShell) {
    sh.on((argv) => argv[0] === 'sh' && argv[2] === QUOTA_SCRIPT, (_argv, stdin) => this.quotaGet(stdin ?? ''));
    sh.on((argv) => argv[0] === 'sh' && argv[2] === QUOTA_CONFIG_SCRIPT, () => ok(this.enabled ? `on\n${this.defaultSetting}\n` : 'off\n'));
  }

  /** Usage as in a `doveadm -f tab quota get` text (the limits in it are ignored). */
  seedUsage(tsv: string): void {
    for (const [address, e] of parseQuota(tsv)) this.usage.set(address, { kib: (e.usedBytes ?? 0) / 1024, messages: e.messages });
  }

  /** The limit in KiB the image's userdb gives the account; null = none. */
  limitKiB(address: string): number | null {
    const file = parseQuotaFile(this.sh.files.get(PATHS.quotas) ?? '');
    const value = imageQuotaValueFor(file, address);
    const bytes = value === undefined ? dovecotSizeToBytes(this.defaultSetting) ?? null : quotaValueToBytes(value) ?? null;
    return bytes === null ? null : Math.floor(bytes / 1024);
  }

  private quotaGet(stdin: string) {
    if (!this.answering || !this.enabled) return fail('doveadm(quota): Error: quota not enabled', 64);
    const live = new Set(accounts(parseAccounts(this.sh.files.get(PATHS.accounts) ?? '')).map((a) => a.address));
    const rows = ['Username\tQuota name\tType\tValue\tLimit\t%'];
    const asked = stdin.split('\n').filter(Boolean);
    if (this.blank(asked)) return ok(rows[0] + '\n');
    for (const address of asked) {
      if (!live.has(address) || this.missing.has(address)) continue;
      const u = this.usage.get(address) ?? { kib: 0, messages: 0 };
      const limit = this.report(address, this.limitKiB(address));
      rows.push(`${address}\tuser\tSTORAGE\t${u.kib}\t${limit === null ? '-' : limit}\t0`);
      if (u.messages !== null) rows.push(`${address}\tuser\tMESSAGE\t${u.messages}\t-\t0`);
    }
    return ok(rows.join('\n') + '\n');
  }
}
