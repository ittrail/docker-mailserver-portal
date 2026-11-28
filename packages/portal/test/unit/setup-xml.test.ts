/**
 * The answers for Thunderbird & co. (Mozilla autoconfig, config-v1.1.xml) and
 * classic Outlook (POX autodiscover), against the documented element names and order.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildAutoconfigXml } from '../../src/setup/autoconfig.js';
import { addressFromAutodiscover, buildAutodiscoverXml } from '../../src/setup/autodiscover.js';
import { clientSettings } from '../../src/setup/settings.js';
import { testConfig } from '../helpers.js';

const DEFAULTS = clientSettings(testConfig({ MAIL_SERVER_NAME: 'mail.host.test' }));
const FULL = clientSettings(testConfig({ MAIL_SERVER_NAME: 'mail.host.test', CLIENT_POP3: '995/tls,110/starttls', CLIENT_SIEVE: '4190/starttls' }));

/** The element names in document order, end tags as `/name`. */
function tags(xml: string): string[] {
  return [...xml.matchAll(/<(\/?)([A-Za-z][\w.:-]*)[^>]*?(\/?)>/g)].map((m) => `${m[1]}${m[2]}${m[3]}`);
}

test('autoconfig: clientConfig 1.1 with every configured IMAP, POP3 and SMTP entry in order', () => {
  const xml = buildAutoconfigXml(FULL, 'alpha.test', 'Example Hosting', 'https://mailadmin.test/setup');
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<clientConfig version="1.1">\n'));
  assert.ok(xml.endsWith('</clientConfig>\n'));
  const server = (kind: string, type: string, host: string, port: number, socket: string) =>
    [`${kind} type="${type}"`, 'hostname', host, '/hostname', 'port', String(port), '/port', 'socketType', socket, '/socketType', 'username', '%EMAILADDRESS%', '/username', 'authentication', 'password-cleartext', '/authentication', `/${kind}`];
  const flat = (xml.match(/<[^>]+>|[^<]+/g) ?? []).map((s) => (s.startsWith('<') ? s.slice(1, -1).replace(/\/$/, '') : s.trim())).filter((s) => s !== '');
  const provider = flat.slice(flat.indexOf('emailProvider id="alpha.test"'));
  assert.deepEqual(provider.slice(0, 10), ['emailProvider id="alpha.test"', 'domain', 'alpha.test', '/domain', 'displayName', 'Example Hosting', '/displayName', 'displayShortName', 'Example Hosting', '/displayShortName']);
  const rest = provider.slice(10);
  const expected = [
    ...server('incomingServer', 'imap', 'mail.host.test', 993, 'SSL'),
    ...server('incomingServer', 'imap', 'mail.host.test', 143, 'STARTTLS'),
    ...server('incomingServer', 'pop3', 'mail.host.test', 995, 'SSL'),
    ...server('incomingServer', 'pop3', 'mail.host.test', 110, 'STARTTLS'),
    ...server('outgoingServer', 'smtp', 'mail.host.test', 465, 'SSL'),
    ...server('outgoingServer', 'smtp', 'mail.host.test', 587, 'STARTTLS'),
  ];
  assert.deepEqual(rest.slice(0, expected.length), expected);
  const docs = rest.slice(expected.length);
  assert.equal(docs[0], 'documentation url="https://mailadmin.test/setup"');
  assert.deepEqual(docs.filter((d) => d.startsWith('descr')), ['descr lang="de"', 'descr lang="en"']);
  assert.deepEqual(docs.slice(-3), ['/documentation', '/emailProvider', '/clientConfig']);
  assert.doesNotMatch(xml, /sieve|4190/i, 'Mozilla autoconfig has no element for filters');
  assert.equal(buildAutoconfigXml(DEFAULTS, 'alpha.test', 'x', 'https://mailadmin.test/setup').match(/<incomingServer/g)?.length, 2, 'no POP3 by default');
});

test('autoconfig: names and URLs are escaped', () => {
  const xml = buildAutoconfigXml(DEFAULTS, 'alpha.test', 'Müller & Söhne <"Mail">', 'https://mailadmin.test/setup?a=1&b=2');
  assert.ok(xml.includes('<displayName>Müller &amp; Söhne &lt;&quot;Mail&quot;&gt;</displayName>'));
  assert.ok(xml.includes('<documentation url="https://mailadmin.test/setup?a=1&amp;b=2">'));
});

test('autodiscover: the address from a POX request by the fixed pattern, never throwing', () => {
  const request = (inner: string) =>
    `<?xml version="1.0" encoding="utf-8"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006"><Request>${inner}<AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema></Request></Autodiscover>`;
  assert.equal(addressFromAutodiscover(request('<EMailAddress>carl@alpha.test</EMailAddress>')), 'carl@alpha.test');
  assert.equal(addressFromAutodiscover(request('<emailaddress>\n  Carl@Alpha.Test \n</emailaddress>')), 'Carl@Alpha.Test', 'tag in any case, spaces around');
  assert.equal(addressFromAutodiscover(request('<EMailAddress>Name &lt;carl@alpha.test&gt;</EMailAddress>')), null, 'a space inside is no address');
  assert.equal(addressFromAutodiscover(request('<EMailAddress>ab</EMailAddress>')), null, 'shorter than 3');
  assert.equal(addressFromAutodiscover(request(`<EMailAddress>${'x'.repeat(250)}@alpha.test</EMailAddress>`)), null, 'longer than 254');
  assert.equal(addressFromAutodiscover(request('')), null);
  assert.equal(addressFromAutodiscover(''), null);
  assert.equal(addressFromAutodiscover('<EMailAddress><EMailAddress>carl@alpha.test</EMailAddress>'), 'carl@alpha.test');
  assert.equal(addressFromAutodiscover('<<<>>>&&&\u0000'.repeat(1000)), null);
});

test('autodiscover: the POX response with IMAP and SMTP, POP3 only when offered; the first entry of each', () => {
  const xml = buildAutodiscoverXml(FULL, 'carl@alpha.test');
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>\n'));
  const t = tags(xml);
  assert.deepEqual(t.slice(0, 6), ['Autodiscover', 'Response', 'Account', 'AccountType', '/AccountType', 'Action']);
  assert.match(xml, /<Autodiscover xmlns="http:\/\/schemas\.microsoft\.com\/exchange\/autodiscover\/responseschema\/2006">/);
  assert.match(xml, /<Response xmlns="http:\/\/schemas\.microsoft\.com\/exchange\/autodiscover\/outlook\/responseschema\/2006a">/);
  assert.match(xml, /<AccountType>email<\/AccountType>\s*<Action>settings<\/Action>/);
  const protocols = [...xml.matchAll(/<Protocol>([\s\S]*?)<\/Protocol>/g)].map((m) => m[1]!);
  assert.deepEqual(protocols.map((p) => /<Type>(\w+)<\/Type>/.exec(p)?.[1]), ['IMAP', 'POP3', 'SMTP']);
  const fields = (p: string) => [...p.matchAll(/<(\w+)>([^<]*)<\/\1>/g)].map((m) => `${m[1]}=${m[2]}`);
  assert.deepEqual(fields(protocols[0]!), ['Type=IMAP', 'Server=mail.host.test', 'Port=993', 'DomainRequired=off', 'LoginName=carl@alpha.test', 'SPA=off', 'SSL=on', 'Encryption=SSL', 'AuthRequired=on']);
  assert.deepEqual(fields(protocols[1]!), ['Type=POP3', 'Server=mail.host.test', 'Port=995', 'DomainRequired=off', 'LoginName=carl@alpha.test', 'SPA=off', 'SSL=on', 'Encryption=SSL', 'AuthRequired=on']);
  assert.deepEqual(fields(protocols[2]!), ['Type=SMTP', 'Server=mail.host.test', 'Port=465', 'DomainRequired=off', 'LoginName=carl@alpha.test', 'SPA=off', 'SSL=on', 'Encryption=SSL', 'AuthRequired=on', 'UsePOPAuth=on', 'SMTPLast=off']);
  assert.deepEqual(t.slice(-3), ['/Account', '/Response', '/Autodiscover']);
  assert.doesNotMatch(buildAutodiscoverXml(DEFAULTS, 'carl@alpha.test'), /POP3/);
  const starttls = buildAutodiscoverXml(clientSettings(testConfig({ MAIL_SERVER_NAME: 'mail.host.test', CLIENT_IMAP: '143/starttls', CLIENT_SMTP: '587/starttls' })), 'carl@alpha.test');
  assert.match(starttls, /<Port>143<\/Port>[\s\S]*?<Encryption>TLS<\/Encryption>/);
  assert.match(starttls, /<Port>587<\/Port>[\s\S]*?<Encryption>TLS<\/Encryption>/);
});
