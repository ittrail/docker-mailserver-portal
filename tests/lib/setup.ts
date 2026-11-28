/**
 * The public setup routes of v0.2: the Apple profile from /setup, autoconfig and
 * autodiscover, as a mail app or a browser fetches them.
 */
import { createHash } from 'node:crypto';
import { ENV } from './env.js';
import { HttpClient } from './http.js';
import { newSession, type Session } from './signin.js';

export const AUTOCONFIG = '/mail/config-v1.1.xml';
export const AUTOCONFIG_WELL_KNOWN = '/.well-known/autoconfig/mail/config-v1.1.xml';
export const AUTODISCOVER = '/autodiscover/autodiscover.xml';

export interface Download {
  status: number;
  headers: Headers;
  bytes: Buffer;
  /** signed: DER (first byte 0x30); plain: the XML itself; page: an HTML page (a refusal, 429, 503). */
  kind: 'signed' | 'plain' | 'page';
  /** The plist inside (signed or plain), else null. */
  plist: string | null;
}

/** The plist a profile carries: the XML itself, or the run of it inside a signature. */
export function plistOf(bytes: Buffer): string | null {
  if (bytes[0] === 0x30) {
    const start = bytes.indexOf('<?xml');
    const endTag = Buffer.from('</plist>\n');
    const end = bytes.indexOf(endTag);
    return start >= 0 && end > start ? bytes.subarray(start, end + endTag.length).toString('utf8') : null;
  }
  const text = bytes.toString('utf8');
  return text.startsWith('<?xml') && text.includes('<plist') ? text : null;
}

/** POST /setup/apple from a session that loaded /setup (for its CSRF token), as a browser does. */
export async function appleProfile(form: { address: string; displayName?: string }, opts: { base?: string; session?: Session } = {}): Promise<Download> {
  const s = opts.session ?? newSession(opts.base ?? ENV.portalUrl);
  const token = await s.csrf('/setup');
  const body = new URLSearchParams({ address: form.address, displayName: form.displayName ?? '', _csrf: token }).toString();
  const r = await s.client.rawBytes('POST', '/setup/apple', {
    body,
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(s.client.base).origin },
  });
  const type = r.headers.get('content-type') ?? '';
  const kind = type.startsWith('text/html') ? 'page' : r.bytes[0] === 0x30 ? 'signed' : 'plain';
  return { ...r, kind, plist: kind === 'page' ? null : plistOf(r.bytes) };
}

/** The 16 hex digits of the address in the profile's identifiers. */
export const addressHash = (address: string) => createHash('sha256').update(address).digest('hex').slice(0, 16);

/**
 * A profile with everything that depends on the address replaced: the address, the hash in
 * the identifiers, the two name-based UUIDs (version 5). What is left must be the same for
 * every address of one server.
 */
export function withoutAddress(plist: string, address: string): string {
  return plist
    .split(address).join('ADDRESS')
    .split(addressHash(address)).join('HASH')
    .replace(/[0-9A-F]{8}-[0-9A-F]{4}-5[0-9A-F]{3}-[89AB][0-9A-F]{3}-[0-9A-F]{12}/g, 'UUID');
}

/** A request with a Host of our choosing through the edge (TLS name = that host). */
export function hostClient(host: string): HttpClient {
  return new HttpClient(`https://${host}`);
}

/** POX autodiscover request body, as classic Outlook sends it. */
export function autodiscoverRequest(address: string): string {
  return (
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/outlook/requestschema/2006">\n' +
    '  <Request>\n' +
    `    <EMailAddress>${address}</EMailAddress>\n` +
    '    <AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/outlook/responseschema/2006a</AcceptableResponseSchema>\n' +
    '  </Request>\n' +
    '</Autodiscover>\n'
  );
}

/** Headers as a sorted list of "name: value", without those that differ per request by nature. */
export function headerList(h: Headers, opts: { drop?: string[]; address?: string } = {}): string[] {
  const drop = new Set(['date', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', ...(opts.drop ?? [])]);
  const out: string[] = [];
  h.forEach((value, name) => {
    if (drop.has(name)) return;
    let v = name === 'content-security-policy' ? value.replace(/'nonce-[^']*'/g, "'nonce-'") : value;
    if (opts.address) v = v.split(opts.address).join('ADDRESS');
    out.push(`${name}: ${v}`);
  });
  return out.sort();
}
