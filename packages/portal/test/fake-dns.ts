/**
 * An in-memory DNS for the checks. Every server holds the same data; a server can be
 * made to fail (`down`, a timeout error) or to never answer (`hang`). CNAMEs are
 * followed the way a resolver does it. Nothing here touches the network.
 */
import type { DnsClient } from '../src/dns/client.js';
import type { DkimKey } from '@mailadmin/contract';

export const PUBLIC_RESOLVER = '192.0.2.53';
export const ZONE_NS = ['198.51.100.1', '198.51.100.2'];

const norm = (name: string) => name.toLowerCase().replace(/\.$/, '');

export interface DnsQuery {
  type: 'ns' | 'txt' | 'mx' | 'addr' | 'cname' | 'srv';
  name: string;
  via: string | null;
}

export class FakeDns implements DnsClient {
  readonly ns = new Map<string, string[]>();
  readonly txtRecords = new Map<string, string[][]>();
  readonly mxRecords = new Map<string, Array<{ priority: number; host: string }>>();
  readonly addressRecords = new Map<string, string[]>();
  readonly cnames = new Map<string, string>();
  readonly srvRecords = new Map<string, Array<{ priority: number; weight: number; port: number; target: string }>>();
  /** Servers (IPs, or PUBLIC_RESOLVER) that answer with a timeout error. */
  readonly down = new Set<string>();
  /** Servers that never answer at all. */
  readonly hang = new Set<string>();
  /** Domains that do not exist (NXDOMAIN for them and every name below them). */
  readonly missing = new Set<string>();
  /** Query types every server answers with a timeout error. */
  readonly downTypes = new Set<DnsQuery['type']>();
  readonly queries: DnsQuery[] = [];

  setTxt(name: string, ...records: Array<string | string[]>): this {
    this.txtRecords.set(norm(name), records.map((r) => (Array.isArray(r) ? r : [r])));
    return this;
  }

  setMx(name: string, ...hosts: Array<[number, string]>): this {
    this.mxRecords.set(norm(name), hosts.map(([priority, host]) => ({ priority, host })));
    return this;
  }

  setCname(name: string, target: string): this {
    this.cnames.set(norm(name), norm(target));
    return this;
  }

  setSrv(name: string, ...records: Array<[number, number, number, string]>): this {
    this.srvRecords.set(norm(name), records.map(([priority, weight, port, target]) => ({ priority, weight, port, target })));
    return this;
  }

  setAddresses(name: string, ...ips: string[]): this {
    this.addressRecords.set(norm(name), ips);
    return this;
  }

  private async serve(via: string | undefined, type?: DnsQuery['type']): Promise<string> {
    const server = via ?? PUBLIC_RESOLVER;
    if (type && this.downTypes.has(type)) throw Object.assign(new Error(`${type} query to ${server} timed out`), { code: 'ETIMEOUT' });
    if (this.hang.has(server)) return new Promise<string>(() => undefined);
    if (this.down.has(server)) throw Object.assign(new Error(`query to ${server} timed out`), { code: 'ETIMEOUT' });
    return server;
  }

  private follow(name: string): string {
    let n = norm(name);
    for (let i = 0; i < 8 && this.cnames.has(n); i++) n = this.cnames.get(n)!;
    return n;
  }

  async nameservers(domain: string): Promise<string[]> {
    this.queries.push({ type: 'ns', name: norm(domain), via: null });
    return [...(this.ns.get(norm(domain)) ?? [])];
  }

  async txt(name: string, via?: string): Promise<{ records: string[]; answeredBy: string }> {
    this.queries.push({ type: 'txt', name: norm(name), via: via ?? null });
    const answeredBy = await this.serve(via);
    return { records: (this.txtRecords.get(this.follow(name)) ?? []).map((parts) => parts.join('')), answeredBy };
  }

  async mx(name: string, via?: string): Promise<{ records: Array<{ priority: number; host: string }>; answeredBy: string; nxdomain?: boolean }> {
    this.queries.push({ type: 'mx', name: norm(name), via: via ?? null });
    const answeredBy = await this.serve(via);
    const n = norm(name);
    if ([...this.missing].some((d) => n === d || n.endsWith(`.${d}`))) return { records: [], answeredBy, nxdomain: true };
    return { records: [...(this.mxRecords.get(this.follow(name)) ?? [])], answeredBy };
  }

  async cname(name: string, via?: string): Promise<{ records: string[]; answeredBy: string }> {
    this.queries.push({ type: 'cname', name: norm(name), via: via ?? null });
    const answeredBy = await this.serve(via, 'cname');
    const target = this.cnames.get(norm(name));
    return { records: target ? [target] : [], answeredBy };
  }

  async srv(name: string, via?: string): Promise<{ records: Array<{ priority: number; weight: number; port: number; target: string }>; answeredBy: string }> {
    this.queries.push({ type: 'srv', name: norm(name), via: via ?? null });
    const answeredBy = await this.serve(via, 'srv');
    return { records: (this.srvRecords.get(this.follow(name)) ?? []).map((r) => ({ ...r, target: norm(r.target) })), answeredBy };
  }

  async addresses(name: string): Promise<string[]> {
    this.queries.push({ type: 'addr', name: norm(name), via: null });
    await this.serve(undefined);
    return [...(this.addressRecords.get(this.follow(name)) ?? [])];
  }
}

/** The mail server of the tests (MAIL_SERVER_NAME / MAIL_SERVER_IP in DNS_ENV). */
export const MAIL_HOST = 'mx1.central.test';
export const MAIL_IP = '203.0.113.24';
export const DNS_ENV = { MAIL_SERVER_NAME: MAIL_HOST, MAIL_SERVER_IP: MAIL_IP, DNS_SPF_SUGGESTION: `v=spf1 include:mail.multi.test include:${MAIL_HOST} ~all` };

/** A record value split into strings of at most `size` characters, as DNS carries long TXT values. */
export function splitTxt(value: string, size = 255): string[] {
  const out: string[] = [];
  for (let i = 0; i < value.length; i += size) out.push(value.slice(i, i + size));
  return out;
}

/** A domain set up the way the operator sets up domains today: everything green. */
export function operatorDomain(dns: FakeDns, domain: string, key: DkimKey): FakeDns {
  dns.ns.set(domain, [...ZONE_NS]);
  dns.setMx(domain, [10, `${MAIL_HOST}.`]);
  dns.setTxt(domain, `v=spf1 include:mail.multi.test include:${MAIL_HOST} ~all`, 'google-site-verification=abc');
  dns.setTxt('mail.multi.test', 'v=spf1 ip4:198.51.100.77 -all');
  dns.setTxt(MAIL_HOST, 'v=spf1 a -all');
  dns.setAddresses(MAIL_HOST, MAIL_IP);
  dns.setTxt(key.dnsName, splitTxt(key.dnsValue, 160));
  dns.setTxt(`_dmarc.${domain}`, `v=DMARC1; p=none; pct=100; rua=mailto:postmaster@${domain}; adkim=s; aspf=r`);
  return dns;
}
