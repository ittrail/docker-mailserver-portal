import type { ClientEndpoint } from '../config.js';
import { t } from '../i18n/index.js';
import type { ClientSettings } from './settings.js';

/** XML text and attribute values. */
export function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function server(kind: 'incomingServer' | 'outgoingServer', type: 'imap' | 'pop3' | 'smtp', host: string, e: ClientEndpoint): string {
  return (
    `    <${kind} type="${type}">\n` +
    `      <hostname>${xmlEscape(host)}</hostname>\n` +
    `      <port>${e.port}</port>\n` +
    `      <socketType>${e.security === 'tls' ? 'SSL' : 'STARTTLS'}</socketType>\n` +
    `      <username>%EMAILADDRESS%</username>\n` +
    `      <authentication>password-cleartext</authentication>\n` +
    `    </${kind}>\n`
  );
}

/**
 * Mozilla's autoconfig file (clientConfig version 1.1), as Thunderbird, K-9, FairEmail,
 * Evolution and KMail read it: every configured IMAP, POP3 and SMTP entry in order, the
 * whole address as user name, the normal password.
 */
export function buildAutoconfigXml(settings: ClientSettings, domain: string, displayName: string, docsUrl: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<clientConfig version="1.1">\n' +
    `  <emailProvider id="${xmlEscape(domain)}">\n` +
    `    <domain>${xmlEscape(domain)}</domain>\n` +
    `    <displayName>${xmlEscape(displayName)}</displayName>\n` +
    `    <displayShortName>${xmlEscape(displayName)}</displayShortName>\n` +
    settings.imap.map((e) => server('incomingServer', 'imap', settings.server, e)).join('') +
    settings.pop3.map((e) => server('incomingServer', 'pop3', settings.server, e)).join('') +
    settings.smtp.map((e) => server('outgoingServer', 'smtp', settings.server, e)).join('') +
    `    <documentation url="${xmlEscape(docsUrl)}">\n` +
    `      <descr lang="de">${xmlEscape(t('de', 'setup.title'))}</descr>\n` +
    `      <descr lang="en">${xmlEscape(t('en', 'setup.title'))}</descr>\n` +
    '    </documentation>\n' +
    '  </emailProvider>\n' +
    '</clientConfig>\n'
  );
}
