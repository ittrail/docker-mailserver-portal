/**
 * The DNS check of one domain: MX, SPF, DKIM, DMARC, each with the record
 * to enter, what DNS holds, a level and a reason. The zone's own nameservers are asked
 * first (a record entered a minute ago shows at once); when none answers, the public
 * resolver. Stores nothing; never throws for a DNS failure. Since v0.2 it also reads the
 * optional records for automatic setup, which never rate the domain.
 */
import type { DkimKey, DkimState } from '@mailadmin/contract';
import { dnsSuggestion, type Config } from '../config.js';
import type { DnsClient } from './client.js';
import { evaluateSpf, spfRecords } from './spf.js';

export type Level = 'green' | 'yellow' | 'red' | 'info';

export interface CheckResult {
  check: 'mx' | 'spf' | 'dkim' | 'dmarc';
  level: Level;
  /** The record name the check reads (and where the expected value belongs). */
  name: string;
  /** The value to enter, for copying. */
  expected: string;
  /** What DNS holds there (the records that matter for this check). */
  actual: string[];
  /** A code the pages translate, e.g. `mx_ok`, `spf_plus_all`, `no_answer`. */
  reason: string;
  /** The IP of the server that answered; '' when none did. */
  answeredBy: string;
}

export interface DomainReport {
  domain: string;
  checkedAt: string;
  overall: Level;
  /** False when the MX answered and does not point to this mail server. */
  mailRunsHere: boolean;
  /**
   * False when the domain does not exist in public DNS at all (NXDOMAIN, e.g. test.local).
   * Reports stored before 0.1.2 do not have it; they count as existing.
   */
  inPublicDns?: boolean;
  results: CheckResult[];
  /**
   * The optional records for automatic setup (v0.2). Absent when the domain's mail runs
   * elsewhere, and in reports stored before 0.2. Never part of `overall`.
   */
  setup?: SetupCheck;
}

export type SetupKind = 'autoconfig' | 'autodiscover' | 'imaps' | 'submissions' | 'pop3s';
export type SetupState = 'present' | 'missing' | 'differs';

/** One optional record: what to enter and, once checked, what DNS holds. */
export interface SetupRecord {
  kind: SetupKind;
  type: 'CNAME' | 'SRV';
  name: string;
  /** The value to enter, for copying (`0 1 993 mail.example.org.` for SRV). */
  expected: string;
  /** null while not checked. */
  state: SetupState | null;
  /** What DNS holds, written like `expected`. */
  actual: string[];
}

export interface SetupCheck {
  /** False when a lookup got no answer: the group says "not checked", the states are null. */
  checked: boolean;
  records: SetupRecord[];
}

/**
 * What the pages say about a domain's DNS: rated green/yellow/red
 * only where its mail runs here. "elsewhere" and "missing" are notes, never errors.
 */
export type DnsState = 'green' | 'yellow' | 'red' | 'elsewhere' | 'missing';

export function dnsState(r: Pick<DomainReport, 'overall' | 'mailRunsHere' | 'inPublicDns'>): DnsState {
  if (r.inPublicDns === false) return 'missing';
  if (!r.mailRunsHere || r.overall === 'info') return 'elsewhere';
  return r.overall;
}

/** Whether the single checks count: only where the domain's mail runs through this server. */
export function isRated(state: DnsState): boolean {
  return state === 'green' || state === 'yellow' || state === 'red';
}

export interface DnsProblem {
  check: CheckResult['check'];
  level: 'red' | 'yellow';
  reason: string;
}

/** The stored check of a domain as the list shows it. */
export interface DnsLight {
  state: DnsState;
  checkedAt: string;
  /** The rated checks that are not green, red ones first (in check order). */
  problems: DnsProblem[];
}

export function dnsLight(r: DomainReport): DnsLight {
  const state = dnsState(r);
  const problems = isRated(state)
    ? r.results
        .filter((x): x is CheckResult & { level: 'red' | 'yellow' } => x.level === 'red' || x.level === 'yellow')
        .sort((a, b) => RANK[b.level] - RANK[a.level])
        .map((x) => ({ check: x.check, level: x.level, reason: x.reason }))
    : [];
  return { state, checkedAt: r.checkedAt, problems };
}

export interface CheckOptions {
  /** Upper bound for one query, on top of the client's own timeout. */
  queryTimeoutMs?: number;
}

export const QUERY_TIMEOUT_MS = 5000;

const RANK: Record<Level, number> = { info: 0, green: 1, yellow: 2, red: 3 };

function worst(levels: Level[]): Level {
  return levels.reduce<Level>((a, b) => (RANK[b] > RANK[a] ? b : a), 'green');
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('DNS query timed out'), { code: 'ETIMEOUT' })), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}

const norm = (name: string) => name.toLowerCase().replace(/\.$/, '');

/** Asks the zone's nameservers one after the other, then the default resolver. */
class Asker {
  private servers: Promise<string[]> | null = null;

  constructor(
    private readonly dns: DnsClient,
    private readonly domain: string,
    private readonly config: Config,
    private readonly timeoutMs: number,
  ) {}

  private zoneServers(): Promise<string[]> {
    if (this.config.dnsServerOverride) return Promise.resolve([]);
    this.servers ??= withTimeout(this.dns.nameservers(this.domain), this.timeoutMs).catch(() => []);
    return this.servers;
  }

  async ask<T extends { answeredBy: string }>(query: (via?: string) => Promise<T>): Promise<T | null> {
    for (const via of await this.zoneServers()) {
      try {
        return await withTimeout(query(via), this.timeoutMs);
      } catch {
        // the next one
      }
    }
    try {
      return await withTimeout(query(undefined), this.timeoutMs);
    } catch {
      return null;
    }
  }
}

/** A DNS client whose every query is bounded, for the nested lookups of SPF. */
function bounded(dns: DnsClient, ms: number): DnsClient {
  return {
    nameservers: (d) => withTimeout(dns.nameservers(d), ms),
    txt: (n, via) => withTimeout(dns.txt(n, via), ms),
    mx: (n, via) => withTimeout(dns.mx(n, via), ms),
    addresses: (n) => withTimeout(dns.addresses(n), ms),
    cname: (n, via) => withTimeout(dns.cname(n, via), ms),
    srv: (n, via) => withTimeout(dns.srv(n, via), ms),
  };
}

/* ------------------------------------------------------------------ MX */

async function checkMx(
  asker: Asker,
  dns: DnsClient,
  domain: string,
  config: Config,
): Promise<{ result: CheckResult; runsHere: boolean; inPublicDns: boolean }> {
  const base = { check: 'mx' as const, name: domain, expected: `10 ${config.mailServerName}.` };
  const r = await asker.ask((via) => dns.mx(domain, via));
  if (!r) return { result: { ...base, level: 'red', actual: [], reason: 'no_answer', answeredBy: '' }, runsHere: true, inPublicDns: true };
  const hosts = r.records.map((m) => norm(m.host));
  const actual = [...r.records].sort((a, b) => a.priority - b.priority).map((m) => `${m.priority} ${norm(m.host)}`);
  const here = hosts.includes(config.mailServerName);
  const level: Level = hosts.length === 0 || !here ? 'red' : hosts.every((h) => h === config.mailServerName) ? 'green' : 'yellow';
  const reason = hosts.length === 0 ? 'mx_none' : !here ? 'mx_elsewhere' : level === 'green' ? 'mx_ok' : 'mx_extra';
  return { result: { ...base, level, actual, reason, answeredBy: r.answeredBy }, runsHere: here, inPublicDns: r.nxdomain !== true };
}

/* ------------------------------------------------------------------ SPF */

async function checkSpf(asker: Asker, dns: DnsClient, domain: string, config: Config, timeoutMs: number): Promise<CheckResult> {
  const base = { check: 'spf' as const, name: domain, expected: dnsSuggestion(config.dnsSpfSuggestion, config, domain) };
  const r = await asker.ask((via) => dns.txt(domain, via));
  if (!r) return { ...base, level: 'red', actual: [], reason: 'no_answer', answeredBy: '' };
  const actual = spfRecords(r.records);
  const spf = await evaluateSpf(domain, config.mailServerIp, bounded(dns, timeoutMs), { records: r.records });
  let level: Level;
  let reason: string;
  switch (spf.outcome) {
    case 'none':
      [level, reason] = ['red', 'spf_none'];
      break;
    case 'multiple':
      [level, reason] = ['red', 'spf_multiple'];
      break;
    case 'permerror':
      [level, reason] = ['red', 'spf_permerror'];
      break;
    case 'temperror':
      [level, reason] = ['red', 'spf_temperror'];
      break;
    case 'pass':
      if (spf.all === '+') [level, reason] = ['red', 'spf_plus_all'];
      else if (spf.all === '?') [level, reason] = ['yellow', 'spf_neutral_all'];
      else if (spf.all === null) [level, reason] = ['yellow', 'spf_no_all'];
      else [level, reason] = ['green', 'spf_ok'];
      break;
    default:
      [level, reason] = ['red', spf.all === '+' ? 'spf_plus_all' : 'spf_not_allowed'];
  }
  return { ...base, level, actual, reason, answeredBy: r.answeredBy };
}

/* ------------------------------------------------------------------ DKIM */

/** The tags of a `tag=value; …` record; names lower-cased, values trimmed. */
export function parseTags(record: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const part of record.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim().toLowerCase();
    if (name && !tags.has(name)) tags.set(name, part.slice(eq + 1).trim());
  }
  return tags;
}

function dkimKeyOf(record: string): string | null {
  const tags = parseTags(record);
  const v = tags.get('v');
  if (v !== undefined && v.toUpperCase() !== 'DKIM1') return null;
  const p = tags.get('p');
  return p === undefined ? null : p.replace(/\s+/g, '');
}

async function dkimWith(asker: Asker, dns: DnsClient, key: DkimKey): Promise<CheckResult> {
  const base = { check: 'dkim' as const, name: key.dnsName, expected: key.dnsValue };
  const r = await asker.ask((via) => dns.txt(key.dnsName, via));
  if (!r) return { ...base, level: 'red', actual: [], reason: 'no_answer', answeredBy: '' };
  const keys = r.records.filter((rec) => dkimKeyOf(rec) !== null);
  const want = key.publicKey.replace(/\s+/g, '');
  if (keys.some((rec) => dkimKeyOf(rec) === want && want !== '')) {
    return { ...base, level: 'green', actual: keys, reason: 'dkim_ok', answeredBy: r.answeredBy };
  }
  return { ...base, level: 'red', actual: keys, reason: keys.length ? 'dkim_other' : 'dkim_none', answeredBy: r.answeredBy };
}

/** One key against DNS; used for the active key and for a pending one before switching. */
export async function checkDkimKey(domain: string, key: DkimKey, dns: DnsClient, config?: Config, opts: CheckOptions = {}): Promise<CheckResult> {
  const timeout = opts.queryTimeoutMs ?? QUERY_TIMEOUT_MS;
  const asker = new Asker(dns, domain, config ?? ({ dnsServerOverride: undefined } as Config), timeout);
  return dkimWith(asker, dns, key);
}

/* ------------------------------------------------------------------ DMARC */

async function checkDmarc(asker: Asker, dns: DnsClient, domain: string, config: Config): Promise<CheckResult> {
  const name = `_dmarc.${domain}`;
  const base = { check: 'dmarc' as const, name, expected: dnsSuggestion(config.dnsDmarcSuggestion, config, domain) };
  const r = await asker.ask((via) => dns.txt(name, via));
  if (!r) return { ...base, level: 'red', actual: [], reason: 'no_answer', answeredBy: '' };
  const records = r.records.filter((rec) => /^\s*v\s*=\s*dmarc1\s*(;|$)/i.test(rec));
  const done = (level: Level, reason: string): CheckResult => ({ ...base, level, actual: records, reason, answeredBy: r.answeredBy });
  if (records.length === 0) {
    // a record that names DMARC1 but not first is invalid, not absent
    const misplaced = r.records.filter((rec) => /v\s*=\s*dmarc1/i.test(rec));
    return misplaced.length ? { ...base, level: 'red', actual: misplaced, reason: 'dmarc_invalid', answeredBy: r.answeredBy } : done('red', 'dmarc_none');
  }
  if (records.length > 1) return done('red', 'dmarc_multiple');
  const tags = parseTags(records[0]!);
  const p = tags.get('p');
  if (p === undefined) return done('red', 'dmarc_no_p');
  if (!['none', 'quarantine', 'reject'].includes(p.toLowerCase())) return done('red', 'dmarc_invalid');
  if (!tags.get('rua')) return done('yellow', 'dmarc_no_rua');
  return done('green', 'dmarc_ok');
}

/* ------------------------------------------------------------------ automatic setup */

/** The optional records of a domain with their expected values, not yet checked. */
export function setupRecords(config: Config, domain: string): SetupRecord[] {
  const d = norm(domain);
  const portal = new URL(config.publicUrl);
  const portalHost = norm(portal.hostname);
  const portalPort = Number(portal.port || 443);
  const tls = (list: Config['clientImap']) => list.find((e) => e.security === 'tls');
  const out: SetupRecord[] = [
    { kind: 'autoconfig', type: 'CNAME', name: `autoconfig.${d}`, expected: `${portalHost}.`, state: null, actual: [] },
    { kind: 'autodiscover', type: 'SRV', name: `_autodiscover._tcp.${d}`, expected: `0 0 ${portalPort} ${portalHost}.`, state: null, actual: [] },
  ];
  const srv = (kind: SetupKind, service: string, list: Config['clientImap']) => {
    const e = tls(list);
    if (e) out.push({ kind, type: 'SRV', name: `_${service}._tcp.${d}`, expected: `0 1 ${e.port} ${config.mailServerName}.`, state: null, actual: [] });
  };
  srv('imaps', 'imaps', config.clientImap);
  srv('pop3s', 'pop3s', config.clientPop3);
  srv('submissions', 'submissions', config.clientSmtp);
  return out.sort((a, b) => SETUP_ORDER.indexOf(a.kind) - SETUP_ORDER.indexOf(b.kind));
}

const SETUP_ORDER: SetupKind[] = ['autoconfig', 'autodiscover', 'imaps', 'pop3s', 'submissions'];

async function setupOne(asker: Asker, dns: DnsClient, rec: SetupRecord): Promise<SetupRecord | null> {
  if (rec.type === 'CNAME') {
    const r = await asker.ask((via) => dns.cname(rec.name, via));
    if (!r) return null;
    const want = norm(rec.expected);
    const targets = r.records.map(norm);
    const state: SetupState = targets.length === 0 ? 'missing' : targets.includes(want) ? 'present' : 'differs';
    return { ...rec, state, actual: targets.map((x) => `${x}.`) };
  }
  const r = await asker.ask((via) => dns.srv(rec.name, via));
  if (!r) return null;
  const [, , port, target] = rec.expected.split(' ');
  const found = [...r.records].sort((a, b) => a.priority - b.priority || b.weight - a.weight || a.port - b.port || norm(a.target).localeCompare(norm(b.target)));
  const state: SetupState = found.length === 0 ? 'missing' : found.some((s) => s.port === Number(port) && norm(s.target) === norm(target!)) ? 'present' : 'differs';
  return { ...rec, state, actual: found.map((s) => `${s.priority} ${s.weight} ${s.port} ${norm(s.target)}.`) };
}

/** Each optional record is present, missing or differs; any lookup without an answer makes the group "not checked". */
async function checkSetup(asker: Asker, dns: DnsClient, domain: string, config: Config): Promise<SetupCheck> {
  const expected = setupRecords(config, domain);
  const found = await Promise.all(expected.map((rec) => setupOne(asker, dns, rec)));
  if (found.some((r) => r === null)) return { checked: false, records: expected };
  return { checked: true, records: found as SetupRecord[] };
}

/* ------------------------------------------------------------------ the domain */

export async function checkDomain(domain: string, dkim: DkimState, config: Config, dns: DnsClient, now: Date, opts: CheckOptions = {}): Promise<DomainReport> {
  const d = norm(domain);
  const timeout = opts.queryTimeoutMs ?? QUERY_TIMEOUT_MS;
  const asker = new Asker(dns, d, config, timeout);
  const mxCheck = checkMx(asker, dns, d, config);
  // The optional records only where the domain's mail runs here; asked once the MX is known.
  const setupCheck = mxCheck.then((mx) => (mx.runsHere ? checkSetup(asker, dns, d, config) : undefined));
  const [mx, spf, dk, dmarc, setup] = await Promise.all([
    mxCheck,
    checkSpf(asker, dns, d, config, timeout),
    dkim.active
      ? dkimWith(asker, dns, dkim.active)
      : Promise.resolve<CheckResult>({
          check: 'dkim',
          level: 'red',
          name: dkim.pending?.dnsName ?? `mail._domainkey.${d}`,
          expected: dkim.pending?.dnsValue ?? '',
          actual: [],
          reason: 'dkim_no_key',
          answeredBy: '',
        }),
    checkDmarc(asker, dns, d, config),
    setupCheck,
  ]);
  const results = [mx.result, spf, dk, dmarc];
  return {
    domain: d,
    checkedAt: now.toISOString(),
    overall: mx.runsHere ? worst(results.map((r) => r.level)) : 'info',
    mailRunsHere: mx.runsHere,
    inPublicDns: mx.inPublicDns,
    results,
    ...(setup ? { setup } : {}),
  };
}
