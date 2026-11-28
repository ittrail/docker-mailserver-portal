import { normalize } from '@mailadmin/contract';

/**
 * How the portal shows an address that is not one of the server's mailboxes (a recovery
 * address) in pages, notices and the audit log:
 * `carl.private@example.test` → `c…e@e…e.test`.
 */
export function maskAddress(value: string): string {
  const a = normalize(value);
  const at = a.lastIndexOf('@');
  if (at <= 0 || at === a.length - 1) return '…';
  const local = a.slice(0, at);
  const domain = a.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const name = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  const ends = (s: string) => (s.length <= 1 ? `${s}…` : `${s[0]}…${s[s.length - 1]}`);
  return `${ends(local)}@${ends(name)}${tld}`;
}
