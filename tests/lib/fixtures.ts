/** The seeded data (tests/stack/seed/fixtures.json), as the tests see it. */
import raw from '../stack/seed/fixtures.json';

export interface Mailbox {
  address: string;
  password: string;
}

export const MAILBOXES: readonly Mailbox[] = raw.mailboxes;

export function passwordOf(address: string): string {
  const mb = MAILBOXES.find((m) => m.address === address);
  if (!mb) throw new Error(`no seeded mailbox ${address}`);
  return mb.password;
}

export const CATCH_ALL = raw.catchAllShapes;
export const DKIM_DOMAINS: readonly string[] = raw.dkimDomains;
export const DOMAINS_WITHOUT_DKIM: readonly string[] = raw.domainsWithoutDkim;

/** Paths in the mailserver container (production layout). */
export const MS = {
  config: '/tmp/docker-mailserver',
  accounts: '/tmp/docker-mailserver/postfix-accounts.cf',
  virtual: '/tmp/docker-mailserver/postfix-virtual.cf',
  quotas: '/tmp/docker-mailserver/dovecot-quotas.cf',
  fail2banJail: '/tmp/docker-mailserver/fail2ban-jail.cf',
  keyTable: '/tmp/docker-mailserver/opendkim/KeyTable',
  signingTable: '/tmp/docker-mailserver/opendkim/SigningTable',
  dkimKeys: '/tmp/docker-mailserver/opendkim/keys',
  chksum: '/tmp/docker-mailserver-config-chksum',
  mailLog: '/var/log/mail/mail.log',
  fail2banDb: '/var/lib/fail2ban/fail2ban.sqlite3',
  mailDir: '/var/mail',
} as const;

/** An address nobody has used yet in this stack (tests can run twice on one stack). */
export function freshLocal(prefix = 't'): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}${Date.now().toString(36)}${rand}`;
}
