/**
 * Domains: the overview as the union of what the mailserver knows and what
 * was added in the portal; adding a domain; the mailbox limit; running the DNS check.
 */
import { isValidDomain, normalize, type Actor, type DkimState } from '@mailadmin/contract';
import { LIMITS } from '@mailadmin/contract';
import { getDomain, listDomains, setMailboxLimit, upsertDomain } from '../db/domains.js';
import { getBudget, listBudgets, setBudget } from '../db/storage.js';
import { isSizeUnit, parseSize } from '../views/size.js';
import { WorkerCallError } from '../worker/client.js';
import { listDomainAdmins } from '../db/admins.js';
import { dnsLights, saveDnsReport, type DnsLight } from '../db/dns.js';
import { checkDomain, type DomainReport } from '../dns/check.js';
import { assertScope, audited, FlowError, type AdminWho, type FlowDeps } from './common.js';
import type { CallOptions } from '../worker/client.js';

export interface DomainRow {
  name: string;
  mailboxes: number;
  deactivated: number;
  aliases: number;
  usedBytes: number | null;
  catchAllTargets: string[] | null;
  dkimActiveSelector: string | null;
  dkimHasPending: boolean;
  limit: number | null;
  /** Since 0.3.0: the domain's storage budget in bytes; null: none. */
  budgetBytes: number | null;
  /** Since 0.3.0 (contract 1.3.0): the sum of the limits in force; null from an older worker. */
  quotaAssignedBytes: number | null;
  /** Since 0.3.0: mailboxes without any limit; null from an older worker. */
  unlimitedMailboxes: number | null;
  admins: string[];
  dns: DnsLight | null;
  /** Where the domain is known: on the mailserver, only in the portal, or both. */
  known: 'mailserver' | 'portal' | 'both';
}

export async function listDomainRows(d: FlowDeps, who: AdminWho, opts?: CallOptions): Promise<DomainRow[]> {
  const infos = await d.worker.call('domains.list', who.actor, {}, who.reqId, opts);
  const visible = (name: string) => who.actor.kind === 'server_admin' || who.actor.domains.includes(name);
  const portal = new Map(listDomains(d.db).map((p) => [p.name, p]));
  const lights = dnsLights(d.db);
  const admins = new Map<string, string[]>();
  for (const a of listDomainAdmins(d.db)) admins.set(a.domain, [...(admins.get(a.domain) ?? []), a.email]);
  const rows = new Map<string, DomainRow>();
  const budgets = listBudgets(d.db);
  const base = (name: string) => ({
    limit: portal.get(name)?.mailboxLimit ?? null,
    budgetBytes: budgets.get(name)?.budgetBytes ?? null,
    admins: admins.get(name) ?? [],
    dns: lights.get(name) ?? null,
  });
  for (const i of infos) {
    if (!visible(i.name)) continue;
    rows.set(i.name, {
      name: i.name,
      mailboxes: i.mailboxes,
      deactivated: i.deactivated,
      aliases: i.aliases,
      usedBytes: i.usedBytes,
      catchAllTargets: i.catchAllTargets,
      dkimActiveSelector: i.dkimActiveSelector,
      dkimHasPending: i.dkimHasPending,
      quotaAssignedBytes: i.quotaAssignedBytes ?? null,
      unlimitedMailboxes: i.unlimitedMailboxes ?? null,
      known: portal.has(i.name) ? 'both' : 'mailserver',
      ...base(i.name),
    });
  }
  for (const name of portal.keys()) {
    if (rows.has(name) || !visible(name)) continue;
    rows.set(name, {
      name,
      mailboxes: 0,
      deactivated: 0,
      aliases: 0,
      usedBytes: null,
      catchAllTargets: null,
      dkimActiveSelector: null,
      dkimHasPending: false,
      quotaAssignedBytes: 0,
      unlimitedMailboxes: 0,
      known: 'portal',
      ...base(name),
    });
  }
  return [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Add a domain: store it and make its first DKIM key (pending until its DNS record is in). */
export async function addDomain(d: FlowDeps, who: AdminWho, raw: string): Promise<DkimState> {
  const name = normalize(raw);
  return audited(
    d,
    who,
    'domain.add',
    name,
    async () => {
      if (!isValidDomain(name)) throw new FlowError(400, 'domain', 'domain');
      assertScope(who, 'dkim.createPending', { domain: name });
      const known = (await d.worker.call('domains.list', who.actor, {}, who.reqId)).some((i) => i.name === name);
      if (known || getDomain(d.db, name)) throw new FlowError(409, 'exists', 'domain');
      upsertDomain(d.db, name, who.email, who.now);
      return d.worker.call('dkim.createPending', who.actor, { domain: name }, who.reqId);
    },
    { domain: name, detail: (s) => s.pending?.selector ?? null },
  );
}

const LIMIT_MAX = 100_000;

/** '' clears the limit; otherwise a whole number 0 … 100000. */
export async function setMailboxLimitFlow(d: FlowDeps, who: AdminWho, domain: string, raw: string): Promise<number | null> {
  return audited(
    d,
    who,
    'domain.limit',
    domain,
    () => {
      assertScope(who, 'dkim.createPending', { domain });
      const text = raw.trim();
      let limit: number | null = null;
      if (text !== '') {
        if (!/^\d{1,6}$/.test(text) || Number(text) > LIMIT_MAX) throw new FlowError(400, 'limit', 'limit');
        limit = Number(text);
      }
      setMailboxLimit(d.db, domain, limit, who.email, who.now);
      return limit;
    },
    { domain, detail: (l) => (l === null ? 'none' : String(l)) },
  );
}

/**
 * Whether a domain is over its budget: more assigned than the budget (what
 * binds a domain admin), or more used. Null without a budget or when neither is above it.
 */
export function overBudget(row: Pick<DomainRow, 'budgetBytes' | 'quotaAssignedBytes' | 'usedBytes'>): 'assigned' | 'used' | null {
  if (row.budgetBytes === null) return null;
  if (row.quotaAssignedBytes !== null && row.quotaAssignedBytes > row.budgetBytes) return 'assigned';
  if (row.usedBytes !== null && row.usedBytes > row.budgetBytes) return 'used';
  return null;
}

export interface BudgetChange {
  before: number | null;
  after: number | null;
  /** The domain's assigned sum when it is above the new budget; null when not, or when it could not be read. */
  aboveAssigned: number | null;
}

const budgetValue = (v: number | null): string => (v === null ? 'none' : String(v));

/**
 * The storage budget of a domain (server admins). An empty size clears it; otherwise whole
 * MB from 10 MB to 1024 TB. A budget below what is assigned is saved with a warning.
 */
export async function setBudgetFlow(d: FlowDeps, who: AdminWho, domain: string, size: { text: string; unit: string }): Promise<BudgetChange> {
  return audited(
    d,
    who,
    'domain.budget_set',
    domain,
    async () => {
      // the same rule as the mailbox limit: a task only a server admin may run
      assertScope(who, 'dkim.createPending', { domain });
      let after: number | null = null;
      if (size.text.trim() !== '') {
        if (!isSizeUnit(size.unit)) throw new FlowError(400, 'size_unit', 'unit');
        const r = parseSize(size.text, size.unit, { minBytes: LIMITS.BUDGET_MIN_BYTES, maxBytes: LIMITS.BUDGET_MAX_BYTES });
        if (!r.ok) throw new FlowError(400, `size_${r.reason}`, 'size');
        after = r.bytes;
      }
      const before = getBudget(d.db, domain)?.budgetBytes ?? null;
      setBudget(d.db, domain, after, who.email, who.now);
      let aboveAssigned: number | null = null;
      if (after !== null) {
        try {
          const info = (await d.worker.call('domains.list', who.actor, {}, who.reqId)).find((i) => i.name === domain);
          const assigned = info?.quotaAssignedBytes ?? null;
          aboveAssigned = assigned !== null && assigned > after ? assigned : null;
        } catch (err) {
          if (!(err instanceof WorkerCallError)) throw err;
        }
      }
      return { before, after, aboveAssigned };
    },
    { domain, detail: (r) => `${budgetValue(r.before)}>${budgetValue(r.after)}` },
  );
}

/** Check a domain's DNS now and keep the report. `actor` may be the system (daily job). */
export async function runDnsCheck(d: FlowDeps, actor: Actor, domain: string, now: Date, reqId = 'dns-check'): Promise<DomainReport> {
  const dkim = await d.worker.call('dkim.get', actor, { domain }, reqId);
  const report = await checkDomain(domain, dkim, d.config, d.dns, now);
  saveDnsReport(d.db, report);
  return report;
}
