import { isSafeAddress, isValidDomain, domainOf, normalize, type DomainAdminActor, type MailboxInfo, type MailserverQuota, type ServerAdminActor } from '@mailadmin/contract';
import type { Ctx } from '../http/routes.js';
import { HttpError } from '../http/errors.js';
import { html, type SafeHtml } from '../views/html.js';
import { SYSTEM_ACTOR } from '../auth/actor.js';
import type { AdminWho, FlowDeps } from '../flows/common.js';
import { isWorkerError } from '../worker/client.js';

export function flowDeps(ctx: Ctx): FlowDeps {
  const { deps } = ctx;
  return {
    config: deps.config,
    db: deps.db,
    worker: deps.worker,
    log: ctx.log,
    sessions: ctx.sessions,
    outbox: deps.outbox,
    channel: deps.channel,
    background: deps.background,
    dns: deps.dns,
  };
}

export function adminWho(ctx: Ctx): AdminWho {
  const p = ctx.principal;
  if (!p || (p.kind !== 'server_admin' && p.kind !== 'domain_admin')) throw new HttpError(403, 'error.403.text');
  return { actor: ctx.actor() as ServerAdminActor | DomainAdminActor, email: p.email, role: p.kind, ip: ctx.ip, reqId: ctx.reqId, now: ctx.now };
}

/** The `:domain` of the path, normalized; a domain admin outside it is refused before anything else. */
export function requireDomain(ctx: Ctx): string {
  const domain = normalize(ctx.param('domain'));
  if (!isValidDomain(domain)) throw new HttpError(404, 'error.404.generic');
  const p = ctx.principal;
  if (p?.kind === 'domain_admin' && !p.domains.includes(domain)) throw new HttpError(403, 'error.403.text');
  if (p?.kind !== 'domain_admin' && p?.kind !== 'server_admin') throw new HttpError(403, 'error.403.text');
  return domain;
}

/** The `:address` of the path, normalized; it must lie in the domain. */
export function requireAddress(ctx: Ctx, domain: string): string {
  const address = normalize(ctx.param('address'));
  if (!isSafeAddress(address) || domainOf(address) !== domain) throw new HttpError(404, 'error.404.generic');
  return address;
}

export interface WorkerState {
  readOnly: boolean;
  reachable: boolean;
  /** How long the trash keeps a deleted mailbox; null when the worker did not say. */
  trashDays: number | null;
  /** What the mailserver does about quotas (contract 1.3.0); null from an older worker or when it did not answer. */
  quota: MailserverQuota | null;
}

/**
 * Whether quota inputs are offered: only when the mailserver says it enforces quotas.
 * An older worker, an unreadable state or quotas off: no input anywhere.
 */
export function quotaOn(s: WorkerState): boolean {
  return s.quota?.enabled === true;
}

/** Whether this mailbox's limit can be changed here: quotas on, and the worker names the limit's source. */
export function quotaChangeable(s: WorkerState, info: MailboxInfo): boolean {
  return quotaOn(s) && info.quotaSource !== undefined && info.quotaSource !== 'off';
}

/** Read-only and reachability, for the banner and to hide write forms. */
export async function workerState(ctx: Ctx): Promise<WorkerState> {
  try {
    const s = await ctx.deps.worker.call('status.get', SYSTEM_ACTOR, {}, ctx.reqId);
    return { readOnly: s.worker.readOnly, reachable: s.mailserver.reachable && s.mailserver.running, trashDays: s.worker.trashRetentionDays, quota: s.mailserver.quota ?? null };
  } catch (err) {
    if (!isWorkerError(err)) throw err;
    return { readOnly: false, reachable: false, trashDays: null, quota: null };
  }
}

export function stateBanner(ctx: Ctx, s: WorkerState): SafeHtml {
  if (s.readOnly) return html`<div class="banner banner-warn" role="status" data-testid="readonly-banner"><p>${ctx.t('worker.error.READ_ONLY')}</p></div>`;
  if (!s.reachable) return html`<div class="banner banner-warn" role="status" data-testid="unreachable-banner"><p>${ctx.t('worker.error.MAILSERVER_UNAVAILABLE')}</p></div>`;
  return html``;
}

export type DomainTab = 'overview' | 'mailboxes' | 'aliases' | 'trash' | 'dns' | 'dkim';

/** Crumbs and the domain's sections. */
export function domainHead(ctx: Ctx, domain: string, current: DomainTab, title: string, lead?: SafeHtml | string): SafeHtml {
  const base = `/admin/domains/${encodeURIComponent(domain)}`;
  const tabs: Array<[DomainTab, string, string]> = [
    ['overview', base, 'domain.tab.overview'],
    ['mailboxes', `${base}/mailboxes`, 'domain.tab.mailboxes'],
    ['aliases', `${base}/aliases`, 'domain.tab.aliases'],
    ['trash', `${base}/trash`, 'domain.tab.trash'],
    ['dns', `${base}/dns`, 'domain.tab.dns'],
    ['dkim', `${base}/dkim`, 'domain.tab.dkim'],
  ];
  return html`<div class="page-head">
  <p class="crumbs"><a href="/admin/domains" data-testid="crumb-domains">${ctx.t('nav.domains')}</a> / <a href="${base}" data-testid="crumb-domain">${domain}</a></p>
  <h1>${title}</h1>
  ${lead ? html`<p class="lead">${lead}</p>` : ''}
</div>
<nav class="tabs" aria-label="${ctx.t('domain.tabs')}">
  ${tabs.map(([id, href, key]) => html`<a href="${href}" aria-current="${id === current ? 'page' : 'false'}" data-testid="tab-${id}">${ctx.t(key)}</a>`)}
</nav>`;
}
