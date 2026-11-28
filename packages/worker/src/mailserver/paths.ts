/** Paths inside the mailserver container. Every path the worker touches is listed here. */
export const PATHS = {
  configDir: '/tmp/docker-mailserver',
  accounts: '/tmp/docker-mailserver/postfix-accounts.cf',
  virtual: '/tmp/docker-mailserver/postfix-virtual.cf',
  /** Quotas of their own, `address:value` (image finding F16: first unanchored match wins). */
  quotas: '/tmp/docker-mailserver/dovecot-quotas.cf',
  stateDir: '/tmp/docker-mailserver/mailadmin',
  /** The lines of dovecot-quotas.cf the worker wrote only to protect a mailbox from F16. */
  quotaProtective: '/tmp/docker-mailserver/mailadmin/quota-protective.json',
  deactivated: '/tmp/docker-mailserver/mailadmin/deactivated.cf',
  /** Where each deactivated line stood, so reactivating puts it back in place. */
  deactivatedPositions: '/tmp/docker-mailserver/mailadmin/deactivated-positions.json',
  backups: '/tmp/docker-mailserver/mailadmin/backups',
  dkimState: '/tmp/docker-mailserver/mailadmin/dkim.json',
  trashIndex: '/tmp/docker-mailserver/mailadmin/trash.json',
  dkimDir: '/tmp/docker-mailserver/opendkim',
  fail2banUserConfig: '/tmp/docker-mailserver/fail2ban-jail.cf',
  mailDir: '/var/mail',
  trashDir: '/var/mail/.mailadmin-trash',
} as const;

/**
 * Paths the image uses at run time (copies made at container start, or state files of
 * its own services). Read, and for DKIM and fail2ban also refreshed, never the source of truth.
 */
export const RUNTIME = {
  /** Written by the image's change detector after it applied a change (helpers/change-detection.sh). */
  changeChecksums: '/tmp/docker-mailserver-config-chksum',
  opendkimDir: '/etc/opendkim',
  fail2banUserJail: '/etc/fail2ban/jail.d/user-jail.local',
  fail2banDb: '/var/lib/fail2ban/fail2ban.sqlite3',
  /** fail2ban reads jail.conf, jail.d/*.conf, jail.local, jail.d/*.local, in this order; later values win. */
  fail2banJailConf: '/etc/fail2ban/jail.conf',
  fail2banJailLocal: '/etc/fail2ban/jail.local',
  fail2banJailDir: '/etc/fail2ban/jail.d',
} as const;

export function basename(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}

export function dirname(path: string): string {
  const i = path.lastIndexOf('/');
  return i <= 0 ? '/' : path.slice(0, i);
}
