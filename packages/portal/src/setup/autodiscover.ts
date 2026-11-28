import type { ClientEndpoint } from '../config.js';
import type { ClientSettings } from './settings.js';
import { xmlEscape } from './autoconfig.js';

/** Largest request body classic Outlook may send. */
export const AUTODISCOVER_MAX_BYTES = 10_240;

const ADDRESS = /<EMailAddress>\s*([^<\s]{3,254})\s*<\/EMailAddress>/i;

/** The address from a POX autodiscover request, or null. Never throws; no XML parser. */
export function addressFromAutodiscover(body: string): string | null {
  if (typeof body !== 'string') return null;
  return ADDRESS.exec(body)?.[1] ?? null;
}

function protocol(type: 'IMAP' | 'POP3' | 'SMTP', host: string, e: ClientEndpoint, address: string): string {
  return (
    '      <Protocol>\n' +
    `        <Type>${type}</Type>\n` +
    `        <Server>${xmlEscape(host)}</Server>\n` +
    `        <Port>${e.port}</Port>\n` +
    '        <DomainRequired>off</DomainRequired>\n' +
    `        <LoginName>${xmlEscape(address)}</LoginName>\n` +
    '        <SPA>off</SPA>\n' +
    '        <SSL>on</SSL>\n' +
    // Encryption overrides SSL where a client knows it: SSL is TLS from the start, TLS is STARTTLS.
    `        <Encryption>${e.security === 'tls' ? 'SSL' : 'TLS'}</Encryption>\n` +
    '        <AuthRequired>on</AuthRequired>\n' +
    (type === 'SMTP' ? '        <UsePOPAuth>on</UsePOPAuth>\n        <SMTPLast>off</SMTPLast>\n' : '') +
    '      </Protocol>\n'
  );
}

/**
 * The POX autodiscover answer classic Outlook reads for an IMAP account: the first entry of
 * IMAP, POP3 (when offered) and SMTP, the whole address as login name.
 */
export function buildAutodiscoverXml(settings: ClientSettings, address: string): string {
  const imap = settings.imap[0];
  const pop3 = settings.pop3[0];
  const smtp = settings.smtp[0];
  return (
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/responseschema/2006">\n' +
    '  <Response xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a">\n' +
    '    <Account>\n' +
    '      <AccountType>email</AccountType>\n' +
    '      <Action>settings</Action>\n' +
    (imap ? protocol('IMAP', settings.server, imap, address) : '') +
    (pop3 ? protocol('POP3', settings.server, pop3, address) : '') +
    (smtp ? protocol('SMTP', settings.server, smtp, address) : '') +
    '    </Account>\n' +
    '  </Response>\n' +
    '</Autodiscover>\n'
  );
}
