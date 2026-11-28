/**
 * SPF evaluation (RFC 7208, the parts a check needs): `ip4`, `ip6`, `a`, `mx`,
 * `include`, `redirect`, `all`. `exists` and `ptr` count as DNS lookups but never
 * match. More than 10 lookups is a permerror.
 */
import { BlockList, isIP } from 'node:net';
import type { DnsClient } from './client.js';

export type SpfOutcome = 'pass' | 'softfail' | 'neutral' | 'fail' | 'none' | 'multiple' | 'permerror' | 'temperror';
export type SpfAll = '+' | '-' | '~' | '?';

export interface SpfResult {
  outcome: SpfOutcome;
  /** The qualifier of the `all` that ends the evaluated record (after a redirect: of its target). */
  all: SpfAll | null;
  lookups: number;
}

export const SPF_MAX_LOOKUPS = 10;
const MAX_MX_HOSTS = 10;

class SpfStop extends Error {
  constructor(readonly outcome: 'permerror' | 'temperror') {
    super(outcome);
  }
}

const QUALIFIED: Record<SpfAll, SpfOutcome> = { '+': 'pass', '-': 'fail', '~': 'softfail', '?': 'neutral' };

/** The `v=spf1` records among TXT strings (the version tag compared without regard to case). */
export function spfRecords(txt: string[]): string[] {
  return txt.filter((r) => /^v=spf1(\s|$)/i.test(r.trim()));
}

function matches(ip: string, network: string, prefix: number | null): boolean {
  const family = isIP(network);
  if (family === 0 || family !== isIP(ip)) return false;
  const type = family === 4 ? 'ipv4' : 'ipv6';
  const bits = prefix ?? (family === 4 ? 32 : 128);
  const list = new BlockList();
  list.addSubnet(network, bits, type);
  return list.check(ip, type);
}

function parsePrefix(raw: string | undefined, max: number): number | null {
  if (raw === undefined) return null;
  if (!/^\d{1,3}$/.test(raw)) throw new SpfStop('permerror');
  const n = Number(raw);
  if (n > max) throw new SpfStop('permerror');
  return n;
}

/** `domain-spec/cidr4//cidr6` of `a` and `mx`. */
function parseTarget(arg: string | undefined, current: string): { domain: string; v4: number | null; v6: number | null } {
  const m = /^([^/]*)(?:\/(\d+))?(?:\/\/(\d+))?$/.exec(arg ?? '');
  if (!m) throw new SpfStop('permerror');
  return { domain: m[1] || current, v4: parsePrefix(m[2], 32), v6: parsePrefix(m[3], 128) };
}

interface Evaluation {
  lookups: number;
}

async function fetchRecord(dns: DnsClient, domain: string, given?: string[]): Promise<string | null> {
  let txt: string[];
  if (given) txt = given;
  else {
    try {
      txt = (await dns.txt(domain)).records;
    } catch {
      throw new SpfStop('temperror');
    }
  }
  const found = spfRecords(txt);
  if (found.length > 1) return 'multiple';
  return found[0] ?? null;
}

async function evaluateRecord(
  record: string,
  domain: string,
  ip: string,
  dns: DnsClient,
  ev: Evaluation,
): Promise<{ result: SpfOutcome; all: SpfAll | null }> {
  const terms = record.trim().split(/\s+/).slice(1);
  let all: SpfAll | null = null;
  let redirect: string | null = null;
  const count = () => {
    ev.lookups += 1;
    if (ev.lookups > SPF_MAX_LOOKUPS) throw new SpfStop('permerror');
  };
  const addrsOf = async (name: string) => {
    try {
      return await dns.addresses(name);
    } catch {
      throw new SpfStop('temperror');
    }
  };

  for (const raw of terms) {
    const modifier = /^([a-z][a-z0-9_.-]*)=(.*)$/i.exec(raw);
    if (modifier) {
      if (modifier[1]!.toLowerCase() === 'redirect') redirect = modifier[2]!.toLowerCase();
      continue;
    }
    const m = /^([+\-~?]?)([a-z][a-z0-9]*)(?::(.*)|(\/.*))?$/i.exec(raw);
    if (!m) throw new SpfStop('permerror');
    const qualifier = (m[1] || '+') as SpfAll;
    const name = m[2]!.toLowerCase();
    const arg = m[3] ?? (m[4] !== undefined ? m[4] : undefined);
    let hit = false;
    switch (name) {
      case 'all':
        all = qualifier;
        hit = true;
        break;
      case 'ip4':
      case 'ip6': {
        const [net, prefix] = (arg ?? '').split('/');
        if (isIP(net ?? '') !== (name === 'ip4' ? 4 : 6)) throw new SpfStop('permerror');
        hit = matches(ip, net!, parsePrefix(prefix, name === 'ip4' ? 32 : 128));
        break;
      }
      case 'a': {
        count();
        const t = parseTarget(m[3] !== undefined ? m[3] : m[4], domain);
        hit = (await addrsOf(t.domain)).some((a) => matches(ip, a, isIP(a) === 4 ? t.v4 : t.v6));
        break;
      }
      case 'mx': {
        count();
        const t = parseTarget(m[3] !== undefined ? m[3] : m[4], domain);
        let hosts: Array<{ host: string }>;
        try {
          hosts = (await dns.mx(t.domain)).records;
        } catch {
          throw new SpfStop('temperror');
        }
        for (const h of hosts.slice(0, MAX_MX_HOSTS)) {
          if ((await addrsOf(h.host)).some((a) => matches(ip, a, isIP(a) === 4 ? t.v4 : t.v6))) {
            hit = true;
            break;
          }
        }
        break;
      }
      case 'include': {
        if (!arg) throw new SpfStop('permerror');
        count();
        const target = arg.toLowerCase();
        const inner = await fetchRecord(dns, target);
        if (inner === null || inner === 'multiple') throw new SpfStop('permerror');
        const r = await evaluateRecord(inner, target, ip, dns, ev);
        hit = r.result === 'pass';
        break;
      }
      case 'exists':
      case 'ptr':
        count();
        break;
      default:
        throw new SpfStop('permerror');
    }
    if (hit) return { result: QUALIFIED[qualifier], all: all ?? findAll(terms) };
  }

  if (redirect && all === null) {
    count();
    const inner = await fetchRecord(dns, redirect);
    if (inner === null || inner === 'multiple') throw new SpfStop('permerror');
    return evaluateRecord(inner, redirect, ip, dns, ev);
  }
  return { result: 'neutral', all };
}

/** The qualifier of the record's `all` term, wherever it stands. */
function findAll(terms: string[]): SpfAll | null {
  for (const t of terms) {
    const m = /^([+\-~?]?)all$/i.exec(t);
    if (m) return (m[1] || '+') as SpfAll;
  }
  return null;
}

/**
 * Evaluate the SPF policy of `domain` for a sender at `ip`. `opts.records` hands in the
 * domain's TXT records when the caller fetched them already (from the zone's own servers).
 */
export async function evaluateSpf(domain: string, ip: string, dns: DnsClient, opts: { records?: string[] } = {}): Promise<SpfResult> {
  const ev: Evaluation = { lookups: 0 };
  try {
    const record = await fetchRecord(dns, domain.toLowerCase(), opts.records);
    if (record === null) return { outcome: 'none', all: null, lookups: 0 };
    if (record === 'multiple') return { outcome: 'multiple', all: null, lookups: 0 };
    const r = await evaluateRecord(record, domain.toLowerCase(), ip, dns, ev);
    return { outcome: r.result, all: r.all, lookups: ev.lookups };
  } catch (err) {
    if (err instanceof SpfStop) return { outcome: err.outcome, all: null, lookups: ev.lookups };
    throw err;
  }
}
