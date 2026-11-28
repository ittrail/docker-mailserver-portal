/**
 * The Apple configuration profile, checked against Apple's
 * documented keys of `com.apple.mail.managed` and the plist format.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildAppleProfile, profileFileName, uuidV5, PROFILE_NAMESPACE } from '../../src/setup/apple.js';
import { clientSettings, type ClientSettings } from '../../src/setup/settings.js';
import { testConfig } from '../helpers.js';

type PlistValue = string | number | boolean | PlistValue[] | { [key: string]: PlistValue };

/** A small strict reader for the plist subset a profile uses; throws on anything malformed. */
function readPlist(xml: string): PlistValue {
  const head = '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">';
  assert.ok(xml.startsWith(head), 'XML declaration, doctype and plist element');
  assert.ok(xml.endsWith('</plist>\n'), 'ends with the plist element');
  const tokens = xml.slice(head.length, -'</plist>\n'.length).match(/<[^>]+>|[^<]+/g) ?? [];
  let i = 0;
  const unescape = (s: string): string => {
    assert.doesNotMatch(s, /&(?!(amp|lt|gt|quot|apos);)/, `bare ampersand in ${s}`);
    return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  };
  const skipSpace = (): void => {
    while (i < tokens.length && /^\s+$/.test(tokens[i]!)) i++;
  };
  const textUntil = (close: string): string => {
    let out = '';
    while (tokens[i] !== close) {
      assert.ok(i < tokens.length && !tokens[i]!.startsWith('<'), `expected text or ${close}, got ${tokens[i]}`);
      out += tokens[i++];
    }
    i++;
    return unescape(out);
  };
  const value = (): PlistValue => {
    skipSpace();
    const tag = tokens[i++];
    switch (tag) {
      case '<string>':
        return textUntil('</string>');
      case '<integer>': {
        const n = textUntil('</integer>');
        assert.match(n, /^-?\d+$/);
        return Number(n);
      }
      case '<true/>':
        return true;
      case '<false/>':
        return false;
      case '<array>': {
        const out: PlistValue[] = [];
        for (;;) {
          skipSpace();
          if (tokens[i] === '</array>') return (i++, out);
          out.push(value());
        }
      }
      case '<dict>': {
        const out: Record<string, PlistValue> = {};
        for (;;) {
          skipSpace();
          if (tokens[i] === '</dict>') return (i++, out);
          assert.equal(tokens[i++], '<key>', 'a dict holds key/value pairs');
          const key = textUntil('</key>');
          assert.ok(!(key in out), `duplicate key ${key}`);
          out[key] = value();
        }
      }
      default:
        throw new Error(`unexpected token ${tag}`);
    }
  };
  const root = value();
  skipSpace();
  assert.equal(i, tokens.length, 'nothing after the root dict');
  return root;
}

const SETTINGS: ClientSettings = clientSettings(testConfig({ MAIL_SERVER_NAME: 'mail.host.test', CLIENT_IMAP: '993/tls,143/starttls', CLIENT_SMTP: '465/tls,587/starttls' }));
const CARL = { address: 'carl@alpha.test', displayName: '', lang: 'de' as const };

function profile(xml: string): { root: Record<string, PlistValue>; mail: Record<string, PlistValue> } {
  const root = readPlist(xml) as Record<string, PlistValue>;
  const content = root.PayloadContent as PlistValue[];
  assert.equal(content.length, 1, 'one payload');
  return { root, mail: content[0] as Record<string, PlistValue> };
}

test('uuidV5 matches the RFC 4122 example and the profile namespace is the fixed one', () => {
  assert.equal(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'), '2ED6657D-E927-568B-95E1-2665A8AEA6A2');
  assert.equal(PROFILE_NAMESPACE, '3d0e6c0a-7b1f-5c2e-9a44-6f2b8d1c7e10');
});

test('a well-formed profile with one com.apple.mail.managed payload: first IMAP and first SMTP entry, the address as user name, no password', () => {
  const xml = buildAppleProfile(SETTINGS, '', CARL);
  const { root, mail } = profile(xml);
  assert.equal(root.PayloadType, 'Configuration');
  assert.equal(root.PayloadVersion, 1);
  assert.equal(mail.PayloadType, 'com.apple.mail.managed');
  assert.equal(mail.PayloadVersion, 1);
  assert.equal(mail.EmailAccountType, 'EmailTypeIMAP');
  assert.equal(mail.EmailAddress, 'carl@alpha.test');
  assert.equal(mail.IncomingMailServerHostName, 'mail.host.test');
  assert.equal(mail.IncomingMailServerPortNumber, 993);
  assert.equal(mail.IncomingMailServerUseSSL, true);
  assert.equal(mail.IncomingMailServerUsername, 'carl@alpha.test');
  assert.equal(mail.IncomingMailServerAuthentication, 'EmailAuthPassword');
  assert.equal(mail.OutgoingMailServerHostName, 'mail.host.test');
  assert.equal(mail.OutgoingMailServerPortNumber, 465);
  assert.equal(mail.OutgoingMailServerUseSSL, true);
  assert.equal(mail.OutgoingMailServerUsername, 'carl@alpha.test');
  assert.equal(mail.OutgoingMailServerAuthentication, 'EmailAuthPassword');
  assert.equal(mail.OutgoingPasswordSameAsIncomingPassword, true);
  for (const dict of [root, mail]) {
    for (const key of Object.keys(dict)) assert.ok(!/Password$/.test(key) || key === 'OutgoingPasswordSameAsIncomingPassword', `no password key: ${key}`);
  }
  assert.ok(!('PayloadOrganization' in root), 'no organization without an operator');
  assert.ok(!('EmailAccountName' in mail), 'no account name without a display name');
  assert.match(String(root.PayloadDisplayName), /carl@alpha\.test/);
  assert.equal(mail.EmailAccountDescription, 'carl@alpha.test');

  const other = profile(buildAppleProfile(clientSettings(testConfig({ MAIL_SERVER_NAME: 'mx.host.test', CLIENT_IMAP: '143/starttls', CLIENT_SMTP: '587/starttls,465/tls' })), '', CARL)).mail;
  assert.equal(other.IncomingMailServerPortNumber, 143);
  assert.equal(other.OutgoingMailServerPortNumber, 587);
  assert.equal(other.IncomingMailServerUseSSL, true, 'Apple uses STARTTLS on such a port when UseSSL is set');
});

test('identifiers and UUIDs hang on server and address: same input, same bytes; another address, other ones', () => {
  const a = buildAppleProfile(SETTINGS, 'Example Hosting', { ...CARL, displayName: 'Carl' });
  assert.equal(buildAppleProfile(SETTINGS, 'Example Hosting', { ...CARL, displayName: 'Carl' }), a, 'byte-identical');
  const { root, mail } = profile(a);
  const hex = createHash('sha256').update('carl@alpha.test').digest('hex').slice(0, 16);
  assert.equal(root.PayloadIdentifier, `test.host.mail.profile.${hex}`);
  assert.equal(mail.PayloadIdentifier, `test.host.mail.profile.${hex}.mail`);
  assert.equal(root.PayloadUUID, uuidV5('profile:mail.host.test:carl@alpha.test', PROFILE_NAMESPACE));
  assert.equal(mail.PayloadUUID, uuidV5('mail:mail.host.test:carl@alpha.test', PROFILE_NAMESPACE));
  assert.match(String(root.PayloadUUID), /^[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}$/);
  assert.notEqual(root.PayloadUUID, mail.PayloadUUID);

  const b = profile(buildAppleProfile(SETTINGS, 'Example Hosting', { ...CARL, address: 'dora@alpha.test', displayName: 'Carl' }));
  assert.notEqual(b.root.PayloadUUID, root.PayloadUUID);
  assert.notEqual(b.mail.PayloadUUID, mail.PayloadUUID);
  assert.notEqual(b.root.PayloadIdentifier, root.PayloadIdentifier);
  assert.notEqual(b.mail.PayloadIdentifier, mail.PayloadIdentifier);
  // the display name and the language change texts, never the identity
  const en = profile(buildAppleProfile(SETTINGS, '', { address: 'carl@alpha.test', displayName: 'Other', lang: 'en' }));
  assert.equal(en.root.PayloadUUID, root.PayloadUUID);
  assert.equal(en.mail.PayloadIdentifier, mail.PayloadIdentifier);
  assert.notEqual(en.root.PayloadDisplayName, root.PayloadDisplayName);
});

test('the operator becomes the organization, the display name the account name; both escaped', () => {
  const xml = buildAppleProfile(SETTINGS, 'Müller & Söhne <Hosting>', { ...CARL, displayName: 'Carl "C" <c> & Co' });
  assert.ok(xml.includes('<string>Müller &amp; Söhne &lt;Hosting&gt;</string>'));
  assert.ok(xml.includes('<string>Carl &quot;C&quot; &lt;c&gt; &amp; Co</string>'));
  const { root, mail } = profile(xml);
  assert.equal(root.PayloadOrganization, 'Müller & Söhne <Hosting>');
  assert.equal(mail.EmailAccountName, 'Carl "C" <c> & Co');
});

test('the file name comes from the address and holds nothing that needs quoting', () => {
  assert.equal(profileFileName('carl@alpha.test'), 'carl@alpha.test.mobileconfig');
  assert.equal(profileFileName('a%b+c@alpha.test'), 'a-b+c@alpha.test.mobileconfig');
});
