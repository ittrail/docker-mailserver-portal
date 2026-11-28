import type { BanPage, MailboxInfo, WorkerStatus } from '@mailadmin/contract';
import type { Ctx, RouteSpec } from '../http/routes.js';
import { html, type SafeHtml } from '../views/html.js';
import { sendPage } from './render.js';
import { isWorkerError, type CallOptions } from '../worker/client.js';
import { formatBytes, formatNumber } from '../i18n/format.js';
import { dnsLights, type DnsLight } from '../db/dns.js';
import { listDomainRows, overBudget, type DomainRow } from '../flows/domains.js';
import { nearlyFullByDomain } from './admin-domains.js';
import { PORTAL_VERSION } from '../version.js';
import { adminWho, flowDeps } from './admin-common.js';

/**
 * How long the overview waits for each worker read. The three run in parallel, so a slow
 * or hung worker delays the page by at most this; what did not come in time shows a dash.
 */
export const OVERVIEW_TIMEOUT_MS = 1500;

function statusPanel(ctx: Ctx, status: WorkerStatus | null): SafeHtml {
  const yesNo = (on: boolean, testid: string, onKey: string, offKey: string, onTone: string, offTone: string) =>
    html`<span class="badge badge-${on ? onTone : offTone}" data-testid="${testid}">${ctx.t(on ? onKey : offKey)}</span>`;
  const portal = html`<dt>${ctx.t('home.status.version.portal')}</dt>
    <dd class="mono" data-testid="version-portal">${PORTAL_VERSION}</dd>`;
  if (!status) {
    return html`<div class="banner banner-warn" data-testid="worker-unreachable"><p>${ctx.t('worker.error.WORKER_UNREACHABLE')}</p></div>
<section class="panel" data-testid="portal-status">
  <h2>${ctx.t('home.status.title')}</h2>
  <dl class="kv">
    ${portal}
  </dl>
</section>`;
  }
  return html`<section class="panel" data-testid="server-status">
  <h2>${ctx.t('home.status.title')}</h2>
  <dl class="kv">
    <dt>${ctx.t('home.status.mailserver')}</dt>
    <dd>${yesNo(status.mailserver.reachable && status.mailserver.running, 'badge-mailserver', 'home.status.up', 'home.status.down', 'green', 'red')}</dd>
    <dt>${ctx.t('home.status.readonly')}</dt>
    <dd>${yesNo(status.worker.readOnly, 'badge-readonly', 'home.status.readonly.on', 'home.status.readonly.off', 'yellow', 'green')}</dd>
    <dt>${ctx.t('home.status.breaker')}</dt>
    <dd>${ctx.t('home.status.breaker.value', { n: status.worker.maxDeletesPerHour })}</dd>
    <dt>${ctx.t('home.status.trash')}</dt>
    <dd>${ctx.t('home.status.trash.value', { n: status.worker.trashRetentionDays })}</dd>
    <dt>${ctx.t('home.status.quota')}</dt>
    <dd data-testid="status-quota">${quotaStatus(ctx, status)}</dd>
    ${portal}
    <dt>${ctx.t('home.status.version.worker')}</dt>
    <dd class="mono" data-testid="version-worker">${status.worker.version}</dd>
    <dt>${ctx.t('home.status.version.mailserver')}</dt>
    <dd class="mono" data-testid="version-mailserver">${status.mailserver.version ?? ctx.t('home.status.version.unknown')}</dd>
    ${signinWays(ctx)}
  </dl>
</section>`;
}

/** Whether the mailserver does quotas (contract 1.3.0); without them the quota inputs are missing, and this says why. */
function quotaStatus(ctx: Ctx, status: WorkerStatus): SafeHtml {
  const q = status.mailserver.quota;
  if (q?.enabled === true) {
    const rest = q.defaultBytes === null ? ctx.t('home.status.quota.on.nodefault') : ctx.t('home.status.quota.on.default', { size: formatBytes(ctx.lang, q.defaultBytes) });
    return html`<span class="badge badge-green" data-testid="badge-quota-on">${ctx.t('home.status.quota.on')}</span> ${rest}`;
  }
  if (q?.enabled === false) {
    return html`<span class="badge badge-muted" data-testid="badge-quota-off">${ctx.t('home.status.quota.off')}</span> <span class="hint">${ctx.t('home.status.quota.off.text')}</span>`;
  }
  return html`<span class="badge badge-yellow" data-testid="badge-quota-unknown">${ctx.t('home.status.quota.unknown')}</span> <span class="hint">${ctx.t('home.status.quota.unknown.text')}</span>`;
}

/** The admin sign-in ways that are switched on. */
function signinWays(ctx: Ctx): SafeHtml {
  const { adminSignin, adminMailboxSignin } = ctx.deps.config;
  const ways: SafeHtml[] = [];
  if (adminSignin !== 'off') ways.push(html`<li data-testid="status-way-service">${ctx.t('home.status.signin.service')}</li>`);
  if (adminMailboxSignin) {
    ways.push(html`<li data-testid="status-way-mailbox">${ctx.t(adminSignin === 'off' ? 'home.status.signin.mailbox_bootstrap' : 'home.status.signin.mailbox')}</li>`);
  }
  return html`<dt>${ctx.t('home.status.signin')}</dt>
    <dd data-testid="status-signin-ways"><ul class="targets">${ways}</ul></dd>`;
}

/* ------------------------------------------------------------------ counters */

interface Counter {
  id: 'dns-red' | 'dns-yellow' | 'bans' | 'nearly-full' | 'over-budget';
  href: string;
  label: string;
  tone: 'red' | 'yellow' | 'info';
  /** null: the number did not come in time (or the worker is down). */
  value: number | null;
  /** The line under the number: "von 12 Domains", "über alle Jails". */
  of: string;
}

/**
 * A counter is a link to the page that lists what it counts. Zero is plain; a non-zero
 * count gets a mark, a heavier number and a border besides the tone colour; an unknown
 * one a dash and a note, and keeps its link.
 */
function counterHtml(ctx: Ctx, c: Counter): SafeHtml {
  const state = c.value === null ? 'unavailable' : c.value === 0 ? 'zero' : 'attention';
  const cls = state === 'attention' ? `counter counter-alert counter-${c.tone}` : 'counter';
  return html`<li><a class="${cls}" href="${c.href}" data-testid="counter-${c.id}" data-state="${state}">
  <span class="counter-value">${c.value === null ? '–' : formatNumber(ctx.lang, c.value)}</span>
  <span class="counter-label">${c.label}</span>
  <span class="counter-of">${c.value === null ? ctx.t('home.counter.unavailable') : c.of}</span>${
    state === 'attention' ? html`
  <span class="counter-mark" aria-hidden="true">!</span>` : ''
  }
</a></li>`;
}

function countersHtml(ctx: Ctx, list: Counter[]): SafeHtml {
  return html`<section class="counters-block" aria-labelledby="home-counters-title" data-testid="home-counters">
  <h2 id="home-counters-title">${ctx.t('home.counters.title')}</h2>
  <ul class="counters">${list.map((c) => counterHtml(ctx, c))}</ul>
</section>`;
}

/** DNS counters over `names`, from the stored checks; null names: the list did not come in time. */
function dnsCounters(ctx: Ctx, names: string[] | null, lights: Map<string, DnsLight | null>): Counter[] {
  const count = (state: 'red' | 'yellow') => (names === null ? null : names.filter((n) => lights.get(n)?.state === state).length);
  const of = names === null ? '' : ctx.t('home.counter.of', { total: formatNumber(ctx.lang, names.length) });
  return [
    { id: 'dns-red', href: '/admin/domains?dns=red', label: ctx.t('home.counter.dns_red'), tone: 'red', value: count('red'), of },
    { id: 'dns-yellow', href: '/admin/domains?dns=yellow', label: ctx.t('home.counter.dns_yellow'), tone: 'yellow', value: count('yellow'), of },
  ];
}

/**
 * Since 0.3.0: mailboxes from 90 % of their limit, and domains over their
 * budget; null inputs: the read did not come in time.
 */
function storageCounters(ctx: Ctx, rows: DomainRow[] | null, boxes: MailboxInfo[] | null): Counter[] {
  const nearly = boxes === null ? null : [...nearlyFullByDomain(boxes).values()].reduce((a, b) => a + b, 0);
  const withBudget = rows === null ? null : rows.filter((r) => r.budgetBytes !== null);
  return [
    { id: 'nearly-full', href: '/admin/domains?storage=full', label: ctx.t('home.counter.nearly_full'), tone: 'yellow', value: nearly, of: ctx.t('home.counter.nearly_full.of') },
    {
      id: 'over-budget',
      href: '/admin/domains?storage=over',
      label: ctx.t('home.counter.over_budget'),
      tone: 'yellow',
      value: withBudget === null ? null : withBudget.filter((r) => overBudget(r) !== null).length,
      of: withBudget === null ? '' : ctx.t('home.counter.over_budget.of', { total: formatNumber(ctx.lang, withBudget.length) }),
    },
  ];
}

/** A worker read that may fail or time out without failing the page. */
async function soft<T>(ctx: Ctx, task: string, p: Promise<T>): Promise<T | null> {
  try {
    return await p;
  } catch (err) {
    if (!isWorkerError(err)) throw err;
    ctx.log.warn('overview: worker read unavailable', { task, errorCode: err.code });
    return null;
  }
}

async function home(ctx: Ctx): Promise<void> {
  const p = ctx.principal;
  if (!p || (p.kind !== 'server_admin' && p.kind !== 'domain_admin')) throw new Error('admin route without an admin');
  const roleLabel = ctx.t(p.kind === 'server_admin' ? 'role.server_admin' : 'role.domain_admin');
  const head = html`<div class="page-head">
  <h1>${ctx.t('home.title')}</h1>
  <p class="lead" data-testid="signed-in-as">${ctx.t('home.signedin', { email: p.email, role: roleLabel })}</p>
</div>`;
  let body: SafeHtml;
  if (p.kind === 'server_admin') {
    // three reads in parallel, each bounded: the page waits at most OVERVIEW_TIMEOUT_MS
    const who = adminWho(ctx);
    const opts: CallOptions = { timeoutMs: OVERVIEW_TIMEOUT_MS };
    const [status, rows, bans, boxes] = await Promise.all([
      soft<WorkerStatus>(ctx, 'status.get', ctx.deps.worker.call('status.get', who.actor, {}, ctx.reqId, opts)),
      soft<DomainRow[]>(ctx, 'domains.list', listDomainRows(flowDeps(ctx), who, opts)),
      soft<BanPage>(ctx, 'fail2ban.bans.list', ctx.deps.worker.call('fail2ban.bans.list', who.actor, { page: 1, pageSize: 1 }, ctx.reqId, opts)),
      soft<MailboxInfo[]>(ctx, 'mailboxes.list', ctx.deps.worker.call('mailboxes.list', who.actor, {}, ctx.reqId, opts)),
    ]);
    const counters = [
      ...dnsCounters(ctx, rows?.map((r) => r.name) ?? null, new Map((rows ?? []).map((r) => [r.name, r.dns]))),
      { id: 'bans', href: '/admin/fail2ban', label: ctx.t('home.counter.bans'), tone: 'info', value: bans?.total ?? null, of: ctx.t('home.counter.bans.of') } satisfies Counter,
      ...storageCounters(ctx, rows, boxes),
    ];
    const way = (href: string, testid: string, title: string, text: string) =>
      html`<li><a href="${href}" data-testid="${testid}"><span class="way-title">${title}</span><span class="way-text">${text}</span></a></li>`;
    body = html`${head}
${countersHtml(ctx, counters)}
${statusPanel(ctx, status)}
<ul class="ways">
  ${way('/admin/domains', 'home-domains', ctx.t('nav.domains'), ctx.t('home.way.domains'))}
  ${way('/admin/fail2ban', 'home-fail2ban', ctx.t('nav.fail2ban'), ctx.t('home.way.fail2ban'))}
  ${way('/admin/admins', 'home-admins', ctx.t('nav.admins'), ctx.t('home.way.admins'))}
  ${way('/admin/audit', 'home-audit', ctx.t('nav.audit'), ctx.t('home.way.audit'))}
</ul>`;
  } else {
    // DNS from the stored checks of the admin's own domains; storage from two bounded reads as the admin
    const lights = dnsLights(ctx.deps.db);
    const own = new Map(p.domains.map((d) => [d, lights.get(d) ?? null]));
    const who = adminWho(ctx);
    const opts: CallOptions = { timeoutMs: OVERVIEW_TIMEOUT_MS };
    const [rows, boxes] = await Promise.all([
      soft<DomainRow[]>(ctx, 'domains.list', listDomainRows(flowDeps(ctx), who, opts)),
      soft<MailboxInfo[]>(ctx, 'mailboxes.list', ctx.deps.worker.call('mailboxes.list', who.actor, {}, ctx.reqId, opts)),
    ]);
    body = html`${head}
${countersHtml(ctx, [...dnsCounters(ctx, p.domains, own), ...storageCounters(ctx, rows, boxes)])}
<h2>${ctx.t('home.yourdomains')}</h2>
<ul class="rows" data-testid="home-domain-list">
  ${p.domains.map(
    (d) => html`<li class="row"><div class="row-main"><div class="row-title"><a href="/admin/domains/${encodeURIComponent(d)}" data-testid="domain-link-${d}">${d}</a></div></div></li>`,
  )}
</ul>`;
  }
  sendPage(ctx, 200, ctx.t('home.title'), body);
}

export const adminHomeRoutes: RouteSpec[] = [{ method: 'GET', path: '/admin', role: 'domain_admin', handler: home }];
