/**
 * Shared by the rights matrix and the CSRF test: concrete values for the manifest's path
 * parameters, complete forms with real targets (what a refused request carries), and a
 * fingerprint of the mailserver's state to prove "nothing changed".
 */
import { must, run } from './mailserver.js';

export const NEW_PW = 'Matrix-Refused-Pass-0001';
/** Complete forms with real targets: what a refused request carries. */
export const STRONG_FORMS: Record<string, Record<string, string>> = {
  'POST /forgot': { address: 'carl@alpha.test' },
  'POST /admin/domains': { name: 'matrix-refused.test' },
  'POST /admin/domains/:domain/limit': { limit: '1' },
  'POST /admin/domains/:domain/mailboxes': { local: 'matrixrefused', mode: 'password', password: NEW_PW, password2: NEW_PW, delivery: 'own' },
  'POST /admin/domains/:domain/mailboxes/:address/password': { password: NEW_PW, password2: NEW_PW },
  'POST /admin/domains/:domain/mailboxes/:address/link': { send: 'on' },
  'POST /admin/domains/:domain/mailboxes/:address/recovery': { address: 'recovery5@portal.test' },
  'POST /admin/domains/:domain/mailboxes/:address/receive': { back: 'list' },
  'POST /admin/domains/:domain/mailboxes/:address/delete': { confirm: 'carl@alpha.test' },
  'POST /admin/domains/:domain/aliases/add': { local: 'matrixrefused', target: 'carl@alpha.test' },
  'POST /admin/domains/:domain/aliases/remove': { alias: 'team@alpha.test', target: 'carl@alpha.test' },
  'POST /admin/domains/:domain/trash/:id/restore': { mode: 'password', password: NEW_PW, password2: NEW_PW },
  'POST /admin/fail2ban/unban': { ip: '203.0.113.200', mode: 'permanent', note: 'matrix' },
  'POST /admin/fail2ban/ignores': { ip: '203.0.113.201', note: 'matrix' },
  'POST /admin/fail2ban/ignores/remove': { ip: '203.0.113.202', scope: 'permanent' },
  'POST /admin/admins/server': { email: 'matrix-refused@ext.test' },
  'POST /admin/admins/server/remove': { email: 'boss@alpha.test' },
  'POST /admin/admins/domain': { email: 'matrix-refused@ext.test', domain: 'alpha.test' },
  'POST /admin/admins/domain/remove': { email: 'anna@alpha.test', domain: 'alpha.test' },
  'POST /mailbox/password': { password: NEW_PW, password2: NEW_PW },
  'POST /mailbox/recovery': { address: 'recovery5@portal.test' },
  // v0.2: in range, so a missing check would write them (2 matches, 10 minutes, 10 minutes)
  'POST /admin/fail2ban/settings': { maxRetry: '2', findTime: '10', findUnit: 'minutes', banTime: '10', banUnit: 'minutes' },
  // An allowed reset is a real one (nothing to validate); on the image values it changes nothing.
  'POST /admin/fail2ban/settings/reset': {},
  'POST /setup/apple': { address: 'carl@alpha.test', displayName: 'Carl Matrix' },
  // v0.3. Field names as tests/lib/v03.ts PH (read in the portal source).
  // In range, so a missing check would write: a 1 GB quota on carl (the quota file changes,
  // which mailserverState sees); a budget; boss@alpha.test released with a new password.
  'POST /admin/domains/:domain/mailboxes/:address/quota': { size: '1', unit: 'GB' },
  'POST /admin/domains/:domain/budget': { size: '1', unit: 'GB' },
  'POST /admin/admins/mailbox-signin': { email: 'boss@alpha.test', mode: 'new', password: NEW_PW, password2: NEW_PW },
  'POST /admin/admins/mailbox-signin/remove': { email: 'boss@alpha.test' },
};

export const REAL = { token: 'A'.repeat(43), domain: 'alpha.test', address: 'carl@alpha.test', id: 'matrix-none-0000' };
export const HARMLESS = { ...REAL, address: 'matrix-nobody@alpha.test' };

export function concrete(path: string, p: typeof REAL): string {
  return path
    .replace('/assets/*', '/assets/style.css')
    .replace(':token', p.token)
    .replace(':domain', encodeURIComponent(p.domain))
    .replace(':address', encodeURIComponent(p.address))
    .replace(':id', p.id);
}

/**
 * Every file of the config volume (backups aside; fail2ban-jail.cf among them), the mail
 * directories, and per fail2ban jail its ignore list and the thresholds in force; plus the
 * run-time copy of the thresholds (v0.2).
 */
export async function mailserverState(): Promise<string> {
  const files = await must(['sh', '-c', 'cd /tmp/docker-mailserver && find . -type f ! -path "./mailadmin/backups/*" -exec sha256sum {} + | sort']);
  const dirs = await must(['sh', '-c', 'find /var/mail -mindepth 1 -maxdepth 2 -type d | sort']);
  const copy = (await run(['sh', '-c', 'sha256sum /etc/fail2ban/jail.d/user-jail.local 2>/dev/null || echo "no user-jail.local"'])).stdout.toString().trim();
  const jails = (await run(['fail2ban-client', 'status'])).stdout.toString();
  const names = /Jail list:\s*(.*)/.exec(jails)?.[1]?.split(/,\s*/).filter(Boolean) ?? [];
  const perJail: string[] = [];
  for (const j of names) {
    const get = async (key: string) => (await run(['fail2ban-client', 'get', j, key])).stdout.toString().trim();
    perJail.push(`${j}: ${await get('ignoreip')} | maxretry ${await get('maxretry')} findtime ${await get('findtime')} bantime ${await get('bantime')}`);
  }
  return `${files}\n--\n${dirs}\n--\n${copy}\n--\n${perJail.join('\n')}`;
}

/** The thresholds as they stand: fail2ban-jail.cf, its run-time copy, and per jail the values in force. */
export async function thresholdState(): Promise<string> {
  const files = (await run(['sh', '-c', 'sha256sum /tmp/docker-mailserver/fail2ban-jail.cf /etc/fail2ban/jail.d/user-jail.local 2>&1'])).stdout.toString().trim();
  const rows: string[] = [];
  for (const j of ['custom', 'dovecot', 'postfix']) {
    const get = async (key: string) => (await run(['fail2ban-client', 'get', j, key])).stdout.toString().trim();
    rows.push(`${j}: maxretry ${await get('maxretry')} findtime ${await get('findtime')} bantime ${await get('bantime')}`);
  }
  return `${files}\n${rows.join('\n')}`;
}

