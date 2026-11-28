import { createHash } from 'node:crypto';
import { t, type Lang } from '../i18n/index.js';
import type { ClientSettings } from './settings.js';

/** The fixed namespace of every UUID in a profile. */
export const PROFILE_NAMESPACE = '3d0e6c0a-7b1f-5c2e-9a44-6f2b8d1c7e10';

export interface AppleProfileInput {
  /** Normalized; the caller checked it. */
  address: string;
  /** Shown to recipients; empty for none. */
  displayName: string;
  lang: Lang;
}

/** A name-based UUID, version 5 (SHA-1), in upper case as Apple writes them. */
export function uuidV5(name: string, namespace: string): string {
  const ns = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const b = createHash('sha1').update(ns).update(name, 'utf8').digest().subarray(0, 16);
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = b.toString('hex').toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function xml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

type Entry = [key: string, value: string | number | boolean];

function entries(list: Entry[], indent: string): string {
  return list
    .map(([key, v]) => {
      const value = typeof v === 'boolean' ? (v ? '<true/>' : '<false/>') : typeof v === 'number' ? `<integer>${v}</integer>` : `<string>${xml(v)}</string>`;
      return `${indent}<key>${xml(key)}</key>\n${indent}${value}\n`;
    })
    .join('');
}

/** The download's file name: the address, with anything but plain characters replaced. */
export function profileFileName(address: string): string {
  return `${address.replace(/[^a-z0-9@._+-]/g, '-')}.mobileconfig`;
}

/**
 * The unsigned profile as XML text: one mail account, IMAP and SMTP from the
 * first entry of each, no password. Identifiers and UUIDs depend on server and address
 * only, so loading it again replaces the installed one. Same input, same bytes.
 */
export function buildAppleProfile(settings: ClientSettings, operatorName: string, input: AppleProfileInput): string {
  const { address, displayName, lang } = input;
  const imap = settings.imap[0];
  const smtp = settings.smtp[0];
  if (!imap || !smtp) throw new Error('a profile needs an IMAP and an SMTP entry');
  const base = `${settings.server.split('.').reverse().join('.')}.profile.${createHash('sha256').update(address).digest('hex').slice(0, 16)}`;
  const name = t(lang, 'apple.profile.name', { address });
  const description = t(lang, 'apple.profile.description', { address });
  const mail: Entry[] = [
    ['EmailAccountDescription', address],
    ...(displayName ? ([['EmailAccountName', displayName]] as Entry[]) : []),
    ['EmailAccountType', 'EmailTypeIMAP'],
    ['EmailAddress', address],
    ['IncomingMailServerAuthentication', 'EmailAuthPassword'],
    ['IncomingMailServerHostName', settings.server],
    ['IncomingMailServerPortNumber', imap.port],
    ['IncomingMailServerUseSSL', true],
    ['IncomingMailServerUsername', address],
    ['OutgoingMailServerAuthentication', 'EmailAuthPassword'],
    ['OutgoingMailServerHostName', settings.server],
    ['OutgoingMailServerPortNumber', smtp.port],
    ['OutgoingMailServerUseSSL', true],
    ['OutgoingMailServerUsername', address],
    ['OutgoingPasswordSameAsIncomingPassword', true],
    ['PayloadDescription', description],
    ['PayloadDisplayName', name],
    ['PayloadIdentifier', `${base}.mail`],
    ['PayloadType', 'com.apple.mail.managed'],
    ['PayloadUUID', uuidV5(`mail:${settings.server}:${address}`, PROFILE_NAMESPACE)],
    ['PayloadVersion', 1],
  ];
  const outer: Entry[] = [
    ['PayloadDescription', description],
    ['PayloadDisplayName', name],
    ['PayloadIdentifier', base],
    ...(operatorName ? ([['PayloadOrganization', operatorName]] as Entry[]) : []),
    ['PayloadRemovalDisallowed', false],
    ['PayloadType', 'Configuration'],
    ['PayloadUUID', uuidV5(`profile:${settings.server}:${address}`, PROFILE_NAMESPACE)],
    ['PayloadVersion', 1],
  ];
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n' +
    '<dict>\n' +
    '  <key>PayloadContent</key>\n' +
    '  <array>\n' +
    '    <dict>\n' +
    entries(mail, '      ') +
    '    </dict>\n' +
    '  </array>\n' +
    entries(outer, '  ') +
    '</dict>\n' +
    '</plist>\n'
  );
}
