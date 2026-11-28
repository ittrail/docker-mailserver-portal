import { domainOf, domainVisibleTo, isCatchAll, isValidDomain, type DomainInfo } from '@mailadmin/contract';
import { aliasLines } from '../mailserver/aliases.js';
import { activeKeyFor, readDkimState, readTables, tableDomains } from '../mailserver/dkim.js';
import { loadState } from '../mailserver/state.js';
import { sizes } from './common.js';
import { limitOf, quotaView } from './quota.js';
import type { Handler } from './registry.js';

/**
 * The union of the domains of active and deactivated mailboxes, alias sources, the DKIM
 * tables and pending DKIM keys. A domain admin sees only their own domains.
 */
export const domainsList: Handler<'domains.list'> = async (ctx) => {
  const [state, tables, dkimState] = await Promise.all([loadState(ctx.shell), readTables(ctx.shell), readDkimState(ctx.shell)]);
  const [quota, view] = await Promise.all([sizes(ctx, state), quotaView(ctx)]);
  const names = new Set<string>();
  for (const a of state.active.keys()) names.add(domainOf(a));
  for (const a of state.deactivated.keys()) names.add(domainOf(a));
  const lines = aliasLines(state.virtualFile);
  for (const l of lines) names.add(domainOf(l.alias));
  for (const d of tableDomains(tables.keys)) names.add(d);
  for (const [d, s] of Object.entries(dkimState.domains)) if (s.pending) names.add(d);

  const result: DomainInfo[] = [];
  for (const name of [...names].filter((n) => isValidDomain(n)).sort()) {
    if (!domainVisibleTo(ctx.actor, name)) continue;
    const active = [...state.active.keys()].filter((a) => domainOf(a) === name);
    const domainAliases = lines.filter((l) => domainOf(l.alias) === name);
    const catchAll = domainAliases.find((l) => isCatchAll(l.alias));
    const used = active.map((a) => quota.get(a)?.usedBytes ?? null).filter((v): v is number => v !== null);
    const deactivated = [...state.deactivated.keys()].filter((a) => domainOf(a) === name);
    // Rule 2 compares a budget with this sum: active and deactivated, numbers only.
    const limits = [...active.map((a) => limitOf(a, 'active', quota, view)), ...deactivated.map((a) => limitOf(a, 'deactivated', quota, view))];
    result.push({
      name,
      mailboxes: active.length,
      deactivated: deactivated.length,
      aliases: domainAliases.length,
      catchAllTargets: catchAll ? [...catchAll.targets] : null,
      usedBytes: used.length === 0 ? null : used.reduce((s, v) => s + v, 0),
      quotaAssignedBytes: limits.reduce<number>((s, v) => s + (v ?? 0), 0),
      unlimitedMailboxes: limits.filter((v) => v === null).length,
      dkimActiveSelector: activeKeyFor(name, tables.keys, tables.signing)?.selector ?? null,
      dkimHasPending: dkimState.domains[name]?.pending != null,
    });
  }
  return result;
};
