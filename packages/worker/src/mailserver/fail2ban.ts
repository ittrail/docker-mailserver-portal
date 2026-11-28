/**
 * Fail2ban inside the mailserver: live bans from `fail2ban-client banned`, their details
 * from fail2ban's own database (`bips`), the runtime ignore lists, and the permanent
 * ignore list in the config volume's `fail2ban-jail.cf` (the image copies it to
 * /etc/fail2ban/jail.d/user-jail.local at start).
 */
import { BlockList, isIP } from 'node:net';
import {
  isValidIp, isValidIpOrCidr, isValidJailName, type BanFilter, type BanInfo, type Fail2banThresholds, type ThresholdKey,
} from '@mailadmin/contract';
import { TaskError } from '../http/errors.js';
import { terminated } from './files.js';
import type { MailserverShell } from './shell.js';

export const LOOPBACK_IGNORE = '127.0.0.1/8';
const MAX_LOGINS = 20;
const MAX_MATCHES = 5;
const MAX_MATCH_CHARS = 500;

/* ------------------------------------------------------------------ logins */

/** `sasl_username=…` (Postfix) and `user=<…>` (Dovecot); lower case, distinct, most frequent first, at most 20. */
export function extractLogins(matches: string[]): string[] {
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const line of matches) {
    for (const m of line.matchAll(/\bsasl_username=([^\s,<>]+)|\buser=<([^<>\s]*)>/g)) {
      const login = (m[1] ?? m[2] ?? '').toLowerCase();
      if (login === '' || login.length > 254 || !/^[\x21-\x7e]+$/.test(login)) continue;
      if (!counts.has(login)) order.push(login);
      counts.set(login, (counts.get(login) ?? 0) + 1);
    }
  }
  return order
    .map((login, i) => ({ login, n: counts.get(login)!, i }))
    .sort((a, b) => b.n - a.n || a.i - b.i)
    .slice(0, MAX_LOGINS)
    .map((x) => x.login);
}

/* ------------------------------------------------------------------ list, filter, page */

export function filterBans(bans: BanInfo[], filter: BanFilter): BanInfo[] {
  return bans.filter((b) => {
    if (filter.ip !== undefined && !b.ip.startsWith(filter.ip)) return false;
    if (filter.login !== undefined && !b.logins.includes(filter.login)) return false;
    if (filter.domain !== undefined && !b.logins.some((l) => l.endsWith('@' + filter.domain))) return false;
    if (filter.jail !== undefined && !b.jails.some((j) => j.jail === filter.jail)) return false;
    return true;
  });
}

export function paginate<T>(items: T[], page: number, pageSize: number): { total: number; page: number; pageSize: number; items: T[] } {
  const start = (page - 1) * pageSize;
  return { total: items.length, page, pageSize, items: items.slice(start, start + pageSize) };
}

/** One row per (ip, jail) as the bans script prints it. */
export interface BanRow {
  ip: string;
  jail: string;
  /** Unix seconds, or null when fail2ban did not say. */
  timeofban: number | null;
  /** Seconds; negative = does not expire; null when unknown. */
  bantime: number | null;
  failures: number;
  matches: string[];
  /**
   * What fail2ban itself says now (`get <jail> banip --with-time`): the start it holds and the
   * ban time it applies. A ban made since fail2ban started follows the jail's ban time in
   * force; a restored ban keeps its stored one (contract request 4). null when fail2ban gave
   * nothing for this address, then the database value counts.
   */
  live?: { time: number; bantime: number } | null;
}

/**
 * Unix seconds at which fail2ban ends the ban, or null for one that does not expire. The ban
 * time comes from fail2ban when it gave one, else from the database. The start is the
 * database's exact Unix time; fail2ban's own (local time, whole seconds) only without a row.
 */
export function banEnd(r: BanRow): number | null {
  const start = r.timeofban ?? r.live?.time ?? null;
  const banTime = r.live ? r.live.bantime : r.bantime;
  return start === null || banTime === null || banTime < 0 ? null : start + banTime;
}

/**
 * Dovecot logs 6+ hex characters of the SHA1 of the *attempted* password with every
 * mismatch (docs/dms-notes.md F8). That part is replaced before a match leaves the worker; a
 * fragment cut off at the end of a line (the bans script cuts at 1000 characters) too.
 */
export function withoutPasswordFingerprint(line: string): string {
  return line.replace(/\(SHA1 of given password:[^)]*\)?/gi, '(SHA1 of given password: removed)');
}

/** Rows grouped per IP: one BanInfo with all its jails; newest ban first. */
export function groupBans(rows: BanRow[]): BanInfo[] {
  const byIp = new Map<string, BanRow[]>();
  for (const r of rows) {
    if (!isValidIp(r.ip) || !isValidJailName(r.jail)) continue;
    const list = byIp.get(r.ip) ?? [];
    list.push(r);
    byIp.set(r.ip, list);
  }
  const iso = (s: number) => new Date(s * 1000).toISOString();
  const out: Array<BanInfo & { newest: number }> = [];
  for (const [ip, list] of byIp) {
    const matches = list.flatMap((r) => r.matches.map((m) => withoutPasswordFingerprint(String(m))));
    const jails = list
      .map((r) => {
        const end = banEnd(r);
        return {
          jail: r.jail,
          bannedAt: r.timeofban === null ? new Date(0).toISOString() : iso(r.timeofban),
          expiresAt: end === null ? null : iso(end),
        };
      })
      .sort((a, b) => (a.jail < b.jail ? -1 : 1));
    out.push({
      ip,
      jails,
      failures: Math.max(0, ...list.map((r) => (Number.isSafeInteger(r.failures) ? r.failures : 0))),
      logins: extractLogins(matches),
      matches: matches.slice(-MAX_MATCHES).map((m) => m.slice(0, MAX_MATCH_CHARS)),
      newest: Math.max(...list.map((r) => r.timeofban ?? 0)),
    });
  }
  return out
    .sort((a, b) => b.newest - a.newest || (a.ip < b.ip ? -1 : 1))
    .map(({ newest: _newest, ...rest }) => rest);
}

/**
 * Prints the live bans as JSON rows (see BanRow): `fail2ban-client banned` for what is
 * banned now, the `bips` table for when, failures and matches (read-only access), and one
 * `get <jail> banip --with-time` per jail with current bans for the start and ban time
 * fail2ban applies (`live`). Its line is `<ip> \t<Y-m-d H:M:S> + <seconds> = <end>`, in the
 * container's local time; a failed call leaves `live` null for that jail's rows. For a ban
 * without a database row, time and ban time come from that answer.
 */
export const BANS_PY = [
  'import sqlite3,json,subprocess,ast,sys,time,re',
  "def f2b(*a):return subprocess.run(['fail2ban-client',*a],capture_output=True,text=True,timeout=60)",
  "r=f2b('banned')",
  "if r.returncode!=0:print('F2B_DOWN');sys.exit(3)",
  'cur=ast.literal_eval(r.stdout.strip() or "[]")',
  'pairs=[(ip,j) for d in cur for j,ips in d.items() for ip in ips]',
  'rows={}',
  'try:',
  " c=sqlite3.connect('file:/var/lib/fail2ban/fail2ban.sqlite3?mode=ro',uri=True,timeout=10)",
  " for ip,j,t,b,n,data in c.execute('select ip,jail,timeofban,bantime,bancount,data from bips'):rows[(ip,j)]=(t,b,data)",
  'except Exception:pass',
  'live={}',
  'for j in sorted(set(j for _,j in pairs)):',
  " r=f2b('get',j,'banip','--with-time')",
  " for line in (r.stdout if r.returncode==0 else '').splitlines():",
  "  m=re.match(r'^(\\S+)\\s+(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d) \\+ (-?\\d+) ',line)",
  "  if m:live[(m.group(1),j)]=[int(time.mktime(time.strptime(m.group(2),'%Y-%m-%d %H:%M:%S'))),int(m.group(3))]",
  'out=[]',
  'for ip,j in pairs:',
  ' w=live.get((ip,j))',
  ' t,b,data=rows.get((ip,j)) or ((w[0],w[1],None) if w else (None,None,None))',
  ' try:d=json.loads(data) if data else {}',
  ' except Exception:d={}',
  " ms=d.get('matches') or []",
  " ms=[(''.join(map(str,x)) if isinstance(x,list) else str(x))[:1000] for x in ms][-200:]",
  " fl=d.get('failures')",
  " out.append({'ip':ip,'jail':j,'timeofban':t,'bantime':b,'failures':fl if isinstance(fl,int) else 0,'matches':ms,'live':w})",
  'print(json.dumps(out))',
].join('\n');

export function parseBanRows(stdout: string): BanRow[] {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new TaskError('COMMAND_FAILED', 'Could not read the fail2ban bans', { applied: 'no' });
  }
  if (!Array.isArray(raw)) return [];
  const num = (v: unknown) => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
  const live = (v: unknown) => {
    if (!Array.isArray(v) || v.length !== 2) return null;
    const [time, bantime] = [num(v[0]), num(v[1])];
    return time === null || bantime === null ? null : { time, bantime };
  };
  return raw
    .filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null)
    .map((r) => ({
      ip: String(r.ip ?? ''),
      jail: String(r.jail ?? ''),
      timeofban: num(r.timeofban),
      bantime: num(r.bantime),
      failures: num(r.failures) ?? 0,
      matches: Array.isArray(r.matches) ? r.matches.map(String) : [],
      live: live(r.live),
    }));
}

/* ------------------------------------------------------------------ fail2ban-client */

const down = () => new TaskError('COMMAND_FAILED', 'fail2ban is not running in the mailserver', { applied: 'no' });

export async function f2b(shell: MailserverShell, args: string[]): Promise<string> {
  const r = await shell.exec(['fail2ban-client', ...args], { timeoutMs: 60_000 });
  if (r.exitCode !== 0) throw down();
  return r.stdout;
}

export async function listJails(shell: MailserverShell): Promise<string[]> {
  const out = await f2b(shell, ['status']);
  const m = /Jail list:\s*(.*)$/m.exec(out);
  return (m ? m[1]!.split(',').map((j) => j.trim()) : []).filter((j) => isValidJailName(j));
}

/** `banned <ip>` → `[['dovecot', 'custom']]`. */
export async function jailsBanning(shell: MailserverShell, ip: string): Promise<string[]> {
  const out = await f2b(shell, ['banned', ip]);
  return [...out.matchAll(/'([^']*)'/g)].map((m) => m[1]!).filter((j) => isValidJailName(j));
}

/** `get <jail> ignoreip` → the entries after `|-` / `` `- ``. */
export function parseIgnoreList(out: string): string[] {
  return out
    .split('\n')
    .map((l) => /^\s*[|`]-\s+(\S+)\s*$/.exec(l)?.[1])
    .filter((x): x is string => x !== undefined && (isValidIpOrCidr(x) || isLoopback(x)));
}

export function isLoopback(entry: string): boolean {
  return /^127\./.test(entry) || entry === '::1' || entry === '::1/128';
}

/** Is `ip` inside `cidr` (or equal to it when it is a single address)? */
export function ipInside(ip: string, cidr: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  const slash = cidr.indexOf('/');
  const net = slash < 0 ? cidr : cidr.slice(0, slash);
  if (isIP(net) !== family) return false;
  const bits = slash < 0 ? (family === 4 ? 32 : 128) : Number(cidr.slice(slash + 1));
  const list = new BlockList();
  list.addSubnet(net, bits, family === 4 ? 'ipv4' : 'ipv6');
  return list.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/* ------------------------------------------------------------------ the permanent list */

interface Section { name: string | null; start: number; end: number }

function sections(lines: string[]): Section[] {
  const out: Section[] = [{ name: null, start: 0, end: lines.length }];
  lines.forEach((l, i) => {
    const m = /^\s*\[([^\]]+)\]\s*$/.exec(l.replace(/\r$/, ''));
    if (m) {
      out[out.length - 1]!.end = i;
      out.push({ name: m[1]!.trim(), start: i, end: lines.length });
    }
  });
  return out;
}

/** The `ignoreip` entry of [DEFAULT]: its first line, how many lines it spans, its tokens. */
function findIgnoreIp(lines: string[]): { section: Section | undefined; index: number; span: number; tokens: string[] } {
  const section = sections(lines).find((s) => s.name === 'DEFAULT');
  if (!section) return { section, index: -1, span: 0, tokens: [] };
  for (let i = section.start + 1; i < section.end; i++) {
    const m = /^ignoreip\s*[=:]\s*(.*)$/i.exec(lines[i]!.replace(/\r$/, ''));
    if (!m) continue;
    let span = 1;
    let value = m[1]!;
    while (i + span < section.end && /^[ \t]+\S/.test(lines[i + span]!) && !/^\s*[#;]/.test(lines[i + span]!)) {
      value += ' ' + lines[i + span]!.trim();
      span++;
    }
    return { section, index: i, span, tokens: value.replace(/[#;].*$/, '').split(/[\s,]+/).filter(Boolean) };
  }
  return { section, index: -1, span: 0, tokens: [] };
}

/** The worker's entries in the permanent list (everything but loopback). */
export function permanentIgnores(configText: string | null): string[] {
  const { tokens } = findIgnoreIp((configText ?? '').split('\n'));
  return tokens.filter((t) => !isLoopback(t));
}

function withIgnoreTokens(configText: string, change: (tokens: string[]) => string[]): string {
  return terminated(withIgnoreTokensRaw(configText, change));
}

function withIgnoreTokensRaw(configText: string, change: (tokens: string[]) => string[]): string {
  const text = configText;
  const lines = text === '' ? [] : text.split('\n');
  const cr = lines.some((l) => l.endsWith('\r')) ? '\r' : '';
  const found = findIgnoreIp(lines);
  const tokens = change(found.tokens);
  const ordered = [LOOPBACK_IGNORE, ...tokens.filter((t) => t !== LOOPBACK_IGNORE)];
  const line = `ignoreip = ${ordered.join(' ')}${cr}`;
  if (found.index >= 0) {
    lines.splice(found.index, found.span, line);
    return lines.join('\n');
  }
  if (found.section) {
    lines.splice(found.section.start + 1, 0, line);
    return lines.join('\n');
  }
  const head = [`[DEFAULT]${cr}`, line];
  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) return head.join('\n') + '\n';
  return [...head, cr, ...lines].join('\n');
}

/** Adds IPs to [DEFAULT] ignoreip (created when missing, always starting with 127.0.0.1/8). Nothing else changes. */
export function mergeIgnoreIp(configText: string, ips: string[]): string {
  return withIgnoreTokens(configText, (tokens) => {
    const out = [...tokens];
    for (const ip of ips) if (!out.includes(ip)) out.push(ip);
    return out;
  });
}

export function removeIgnoreIp(configText: string, ip: string): string {
  return withIgnoreTokens(configText, (tokens) => tokens.filter((t) => t !== ip));
}

/* ------------------------------------------------------------------ thresholds (since 1.2.0) */

type ThresholdOption = 'maxretry' | 'findtime' | 'bantime';

/** The three keys in the order the worker writes and reports them. */
export const THRESHOLDS: ReadonlyArray<{ key: ThresholdKey; option: ThresholdOption; field: keyof Fail2banThresholds }> = [
  { key: 'maxRetry', option: 'maxretry', field: 'maxRetry' },
  { key: 'findTime', option: 'findtime', field: 'findTimeSeconds' },
  { key: 'banTime', option: 'bantime', field: 'banTimeSeconds' },
];

/** fail2ban's own abbreviations (MyTime.str2seconds in 1.1.1); a month is 1/12 of 365.25 days. */
const TIME_UNITS: ReadonlyArray<readonly [RegExp, number]> = [
  [/^(seconds?|sec?|ss?)$/, 1],
  [/^(minutes?|min?|mm?)$/, 60],
  [/^(hours?|hou?|hh?)$/, 3_600],
  [/^(days?|da|dd?)$/, 86_400],
  [/^(weeks?|wee?|ww?)$/, 604_800],
  [/^(months?|mon?)$/, 2_629_800],
  [/^(years?|yea?|yy?)$/, 31_557_600],
];

/**
 * fail2ban time text to seconds: '1w' → 604800, '180d' → 15552000, '10m' → 600,
 * '3600' → 3600, '1h 30m' → 5400. null when not parseable, and for negative values
 * (a permanent ban), which no threshold here can express.
 */
export function parseF2bTime(text: string): number | null {
  const s = text.trim().toLowerCase();
  if (s === '') return null;
  const part = /(\d+(?:\.\d+)?)[ \t]*([a-z]*)[ \t]*/y;
  let total = 0;
  let pos = 0;
  while (pos < s.length) {
    part.lastIndex = pos;
    const m = part.exec(s);
    if (!m) return null;
    const unit = m[2]!;
    const factor = unit === '' ? 1 : TIME_UNITS.find(([re]) => re.test(unit))?.[1];
    if (factor === undefined) return null;
    total += Number(m[1]) * factor;
    pos = part.lastIndex;
  }
  const seconds = Math.round(total);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

/** One `key = value` of a fail2ban configuration file, with the lines it spans. */
interface Entry {
  section: string | null;
  /** Lower case, as fail2ban's parser sees option names. */
  option: string;
  index: number;
  span: number;
  value: string;
}

/**
 * The entries as Python's configparser (fail2ban's flavour) reads them: a key starts in the
 * first column, an indented line continues the value before it, comment lines start with
 * `#` or `;`, and `;` after white space starts an inline comment.
 */
function entries(lines: string[]): Entry[] {
  const out: Entry[] = [];
  let section: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r$/, '');
    const head = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (head) {
      section = head[1]!.trim();
      continue;
    }
    const m = /^([^\s=:#;[][^=:]*?)\s*[=:]\s*(.*)$/.exec(line);
    if (!m) continue;
    let span = 1;
    let value = m[2]!;
    while (i + span < lines.length && /^[ \t]+\S/.test(lines[i + span]!) && !/^\s*[#;]/.test(lines[i + span]!)) {
      value += ' ' + lines[i + span]!.replace(/\r$/, '').trim();
      span++;
    }
    out.push({ section, option: m[1]!.toLowerCase(), index: i, span, value: value.replace(/(^|\s);.*$/, '').trim() });
    i += span - 1;
  }
  return out;
}

function isThresholdOption(option: string): option is ThresholdOption {
  return option === 'maxretry' || option === 'findtime' || option === 'bantime';
}

function parseThreshold(option: ThresholdOption, value: string): number | null {
  if (option === 'maxretry') return /^\d{1,9}$/.test(value) ? Number(value) : null;
  return parseF2bTime(value);
}

/** The three keys as one section of this text sets them; the last value wins; unreadable values are absent. */
export function readSectionThresholds(configText: string | null, section: string): Partial<Fail2banThresholds> {
  const out: Partial<Fail2banThresholds> = {};
  for (const e of entries((configText ?? '').split('\n'))) {
    if (e.section !== section || !isThresholdOption(e.option)) continue;
    const field = THRESHOLDS.find((t) => t.option === e.option)!.field;
    const value = parseThreshold(e.option, e.value);
    if (value === null) delete out[field];
    else out[field] = value;
  }
  return out;
}

/** The three keys as set in `[DEFAULT]` of this text; absent keys are absent. */
export function readThresholds(configText: string | null): Partial<Fail2banThresholds> {
  return readSectionThresholds(configText, 'DEFAULT');
}

/** True when `[DEFAULT]` names at least one of the three keys, readable or not. */
export function hasThresholdKeys(configText: string | null): boolean {
  return entries((configText ?? '').split('\n')).some((e) => e.section === 'DEFAULT' && isThresholdOption(e.option));
}

/** Per section name other than DEFAULT: which of the three keys it sets (in THRESHOLDS order). */
export function ownThresholdKeys(configText: string | null): Map<string, ThresholdKey[]> {
  const found = new Map<string, Set<ThresholdOption>>();
  for (const e of entries((configText ?? '').split('\n'))) {
    if (e.section === null || e.section === 'DEFAULT' || !isThresholdOption(e.option)) continue;
    found.set(e.section, (found.get(e.section) ?? new Set()).add(e.option));
  }
  const out = new Map<string, ThresholdKey[]>();
  for (const [section, options] of found) out.set(section, THRESHOLDS.filter((t) => options.has(t.option)).map((t) => t.key));
  return out;
}

/**
 * Sets the three keys in `[DEFAULT]` (creating the section when missing), values as plain
 * seconds. A key that is there keeps its line, its spelling and the space around `=`; a
 * missing key gets a line right after the first `[DEFAULT]` header. Every other byte stays,
 * line ends (LF or CRLF) and a missing final newline included.
 */
export function mergeThresholds(configText: string, t: Fail2banThresholds): string {
  const lines = configText === '' ? [] : configText.split('\n');
  const cr = lines.some((l) => l.endsWith('\r')) ? '\r' : '';
  const value: Record<ThresholdOption, number> = { maxretry: t.maxRetry, findtime: t.findTimeSeconds, bantime: t.banTimeSeconds };
  const found = entries(lines).filter((e) => e.section === 'DEFAULT' && isThresholdOption(e.option));
  for (const e of [...found].reverse()) {
    const prefix = /^[^=:]*[=:][ \t]*/.exec(lines[e.index]!)![0];
    lines.splice(e.index, e.span, `${prefix}${value[e.option as ThresholdOption]}${cr}`);
  }
  const missing = THRESHOLDS.filter((k) => !found.some((e) => e.option === k.option)).map((k) => `${k.option} = ${value[k.option]}${cr}`);
  if (missing.length === 0) return lines.join('\n');
  const header = lines.findIndex((l) => /^\s*\[DEFAULT\]\s*$/.test(l.replace(/\r$/, '')));
  if (header >= 0) {
    lines.splice(header + 1, 0, ...missing);
    return lines.join('\n');
  }
  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) return [`[DEFAULT]${cr}`, ...missing].join('\n') + '\n';
  return [`[DEFAULT]${cr}`, ...missing, cr, ...lines].join('\n');
}

/** Removes the three keys from `[DEFAULT]`; removes nothing else and keeps an emptied section. */
export function removeThresholds(configText: string): string {
  const lines = configText.split('\n');
  const found = entries(lines).filter((e) => e.section === 'DEFAULT' && isThresholdOption(e.option));
  for (const e of [...found].reverse()) lines.splice(e.index, e.span);
  return lines.join('\n');
}
