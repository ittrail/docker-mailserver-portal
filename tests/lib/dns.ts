/** Control of the DNS stand-in (tests/mocks/dns) from the tests. */
import { ENV } from './env.js';
import type { ZoneRecords } from './dns-types.js';

export type { ZoneRecords, RecordSet } from './dns-types.js';

async function call(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${ENV.dnsControlUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`dns control ${method} ${path}: ${res.status} ${await res.text()}`);
  return res.json();
}

/** Replace the zone of `domain` (apex `@`, relative owners like `_dmarc`, absolute ones ending in `.`). */
export async function setZone(domain: string, records: ZoneRecords): Promise<void> {
  await call('PUT', `/zones/${encodeURIComponent(domain)}`, { records });
}

export async function deleteZone(domain: string): Promise<void> {
  await call('DELETE', `/zones/${encodeURIComponent(domain)}`);
}

/** While true, the server drops every query (clients time out). */
export async function dnsDown(down: boolean): Promise<void> {
  await call('POST', '/down', { down });
}

export async function resetDns(): Promise<void> {
  await call('POST', '/reset');
}

export async function dnsQueries(): Promise<Array<{ ts: string; client: string; name: string; type: string; rcode: number }>> {
  return (await call('GET', '/queries')) as Array<{ ts: string; client: string; name: string; type: string; rcode: number }>;
}

/** The SPF value the portal suggests (DNS_SPF_SUGGESTION default) — includes resolve in the base zones. */
export const SPF_SUGGESTION = 'v=spf1 include:mail.newsletter.test include:mx1.example.test ~all';

/**
 * A zone in which all four checks are green for mx1: MX → mx1.example.test,
 * SPF allowing 203.0.113.24 (through the include), DKIM for the given selector, DMARC.
 */
export function healthyZone(domain: string, dkim: { selector: string; value: string }): ZoneRecords {
  return {
    '@': {
      MX: [{ priority: 10, host: 'mx1.example.test' }],
      TXT: [SPF_SUGGESTION],
    },
    [`${dkim.selector}._domainkey`]: { TXT: [dkim.value] },
    _dmarc: { TXT: [`v=DMARC1; p=none; pct=100; rua=mailto:postmaster@${domain}; adkim=s; aspf=r`] },
  };
}

/** The DNS TXT value of a BIND-style `mail.txt` from opendkim-genkey (`( "v=DKIM1; …" "…" )`). */
export function dkimValueFromBindTxt(bind: string): string {
  return [...bind.matchAll(/"([^"]*)"/g)].map((m) => m[1]).join('');
}
