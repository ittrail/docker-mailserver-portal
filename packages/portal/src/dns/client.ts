/**
 * DNS lookups for the checks. A query goes to one server at a time so the result can
 * say who answered. "No such name" and "no record of this type" are answers (empty);
 * a timeout, a refusal or a server failure is not, and the next server is asked.
 */
import { Resolver } from 'node:dns/promises';
import type { Config } from '../config.js';

export interface DnsClient {
  /** IPs of the zone's nameservers; [] when unknown. */
  nameservers(domain: string): Promise<string[]>;
  /** TXT records, the strings of one record joined; CNAMEs followed. */
  txt(name: string, via?: string): Promise<{ records: string[]; answeredBy: string }>;
  /** `nxdomain`: the server said the name does not exist at all (not merely "no MX"). */
  mx(name: string, via?: string): Promise<{ records: Array<{ priority: number; host: string }>; answeredBy: string; nxdomain?: boolean }>;
  /** A and AAAA. */
  addresses(name: string): Promise<string[]>;
  /** The CNAME of the name itself (not followed); targets lower case, without the trailing dot. */
  cname(name: string, via?: string): Promise<{ records: string[]; answeredBy: string }>;
  /** SRV records; targets lower case, without the trailing dot. */
  srv(name: string, via?: string): Promise<{ records: SrvRecord[]; answeredBy: string }>;
}

export interface SrvRecord {
  priority: number;
  weight: number;
  port: number;
  target: string;
}

const hostOf = (name: string): string => name.toLowerCase().replace(/\.$/, '');

const EMPTY_ANSWER = new Set(['ENODATA', 'ENOTFOUND', 'NOTFOUND', 'ENONAME']);

function isEmptyAnswer(err: unknown): boolean {
  return EMPTY_ANSWER.has((err as { code?: string }).code ?? '');
}

/** c-ares reports NXDOMAIN as ENOTFOUND and "the name exists, no record of this type" as ENODATA. */
function isNxdomain(err: unknown): boolean {
  const code = (err as { code?: string }).code ?? '';
  return code === 'ENOTFOUND' || code === 'NOTFOUND';
}

export const DNS_TIMEOUT_MS = 4000;

export function createDnsClient(config: Config, opts: { timeoutMs?: number } = {}): DnsClient {
  const timeout = opts.timeoutMs ?? DNS_TIMEOUT_MS;
  const defaults = config.dnsServerOverride ? [config.dnsServerOverride] : config.dnsPublicResolvers;

  function resolver(server: string): Resolver {
    const r = new Resolver({ timeout, tries: 1 });
    r.setServers([server]);
    return r;
  }

  /** The first server that answers; an empty answer counts. Throws when none does. */
  async function first<T>(servers: string[], query: (r: Resolver) => Promise<T>, empty: T): Promise<{ value: T; server: string; nxdomain: boolean }> {
    let last: unknown = new Error('no DNS server configured');
    for (const server of servers) {
      try {
        return { value: await query(resolver(server)), server, nxdomain: false };
      } catch (err) {
        if (isEmptyAnswer(err)) return { value: empty, server, nxdomain: isNxdomain(err) };
        last = err;
      }
    }
    throw last;
  }

  const client: DnsClient = {
    async nameservers(domain) {
      if (config.dnsServerOverride) return [];
      try {
        let zone = domain.toLowerCase().replace(/\.$/, '');
        let hosts: string[] = [];
        while (zone.split('.').length >= 2 && hosts.length === 0) {
          hosts = (await first(defaults, (r) => r.resolveNs(zone), [] as string[])).value;
          if (hosts.length === 0) zone = zone.slice(zone.indexOf('.') + 1);
        }
        const ips: string[] = [];
        for (const host of hosts.slice(0, 4)) {
          const found = await client.addresses(host).catch(() => [] as string[]);
          for (const ip of found) if (!ips.includes(ip)) ips.push(ip);
        }
        return ips.slice(0, 6);
      } catch {
        return [];
      }
    },

    async txt(name, via) {
      const servers = via ? [via] : defaults;
      const r = await first(servers, (res) => res.resolveTxt(name), [] as string[][]);
      const records = r.value.map((chunks) => chunks.join(''));
      if (records.length === 0 && via) {
        // An authoritative server answers a CNAME into another zone without the TXT.
        const target = (await first(servers, (res) => res.resolveCname(name), [] as string[]).catch(() => ({ value: [] as string[] }))).value[0];
        if (target) return client.txt(target);
      }
      return { records, answeredBy: r.server };
    },

    async mx(name, via) {
      const r = await first(via ? [via] : defaults, (res) => res.resolveMx(name), [] as Array<{ priority: number; exchange: string }>);
      return {
        records: r.value.map((m) => ({ priority: m.priority, host: m.exchange.toLowerCase().replace(/\.$/, '') })),
        answeredBy: r.server,
        ...(r.nxdomain ? { nxdomain: true } : {}),
      };
    },

    async cname(name, via) {
      const r = await first(via ? [via] : defaults, (res) => res.resolveCname(name), [] as string[]);
      return { records: r.value.map(hostOf), answeredBy: r.server };
    },

    async srv(name, via) {
      const r = await first(via ? [via] : defaults, (res) => res.resolveSrv(name), [] as Array<{ priority: number; weight: number; port: number; name: string }>);
      return { records: r.value.map((s) => ({ priority: s.priority, weight: s.weight, port: s.port, target: hostOf(s.name) })), answeredBy: r.server };
    },

    async addresses(name) {
      const v4 = await first(defaults, (r) => r.resolve4(name), [] as string[]);
      const v6 = await first(defaults, (r) => r.resolve6(name), [] as string[]).catch(() => ({ value: [] as string[] }));
      return [...v4.value, ...v6.value];
    },
  };
  return client;
}
