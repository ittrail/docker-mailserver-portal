import { domainOf, type MailboxInfo, type MailboxStatus } from '@mailadmin/contract';
import { redirectedTo, type VirtualFile } from '../mailserver/aliases.js';
import { readQuota, type QuotaEntry } from '../mailserver/quota.js';
import { quotaSourceOf } from '../mailserver/quota-state.js';
import type { MailState } from '../mailserver/state.js';
import { limitOf, type QuotaView } from './quota.js';
import type { TaskContext } from './registry.js';

/** Sizes of all active mailboxes, cached 5 minutes (dropped by every write task). */
export async function sizes(ctx: TaskContext, state: MailState): Promise<Map<string, QuotaEntry>> {
  const load = () => readQuota(ctx.shell, [...state.active.keys()]).catch((err) => {
    ctx.log.warn('reading mailbox sizes failed', { reqId: ctx.reqId, err });
    return new Map<string, QuotaEntry>();
  });
  return (await ctx.cache.quota.get(load)) as Map<string, QuotaEntry>;
}

/**
 * `virtual`: the alias file the result describes (for redirectedTo, contract 1.1.0).
 * `view`: the quota file and configuration (quotaBytes and quotaSource, contract 1.3.0).
 */
export function mailboxInfo(address: string, status: MailboxStatus, quota: Map<string, QuotaEntry>, virtual: VirtualFile, view: QuotaView): MailboxInfo {
  const q = status === 'active' ? quota.get(address) : undefined;
  return {
    address,
    domain: domainOf(address),
    status,
    usedBytes: q?.usedBytes ?? null,
    messages: q?.messages ?? null,
    quotaBytes: limitOf(address, status, quota, view),
    quotaSource: quotaSourceOf(view.qs, address, view.enabled),
    redirectedTo: redirectedTo(address, virtual),
  };
}

export function byAddress(a: { address: string }, b: { address: string }): number {
  return a.address < b.address ? -1 : a.address > b.address ? 1 : 0;
}
