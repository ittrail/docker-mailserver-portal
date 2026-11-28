/**
 * Domains, DNS check and DKIM.
 */
import { LIMITS, type DkimKey, type DkimState, type MailboxInfo } from '@mailadmin/contract';
import type { Ctx, RouteSpec } from '../http/routes.js';
import { html, type SafeHtml } from '../views/html.js';
import { csrfField } from '../views/common.js';
import { sendPage } from './render.js';
import { flashHtml, setFlash, takeFlash } from '../http/flash.js';
import { HttpError, workerErrorKey, workerErrorStatus } from '../http/errors.js';
import { WorkerCallError } from '../worker/client.js';
import { formatBytes, formatDate, formatDateTime } from '../i18n/format.js';
import { dnsSuggestion } from '../config.js';
import { getDnsReport, type DnsLight } from '../db/dns.js';
import { checkDkimKey, dnsLight, dnsState, isRated, setupRecords, type CheckResult, type DnsState, type Level, type SetupCheck } from '../dns/check.js';
import { problemText } from '../dns/text.js';
import { FlowError } from '../flows/common.js';
import { addDomain, listDomainRows, overBudget, runDnsCheck, setBudgetFlow, setMailboxLimitFlow, type DomainRow } from '../flows/domains.js';
import { sizeField, sizeForInput, usageLevel, usageMeter } from '../views/size.js';
import { createPendingKey, discardPendingKey, quotedForm, removableFrom, switchKey, type SwitchOutcome } from '../flows/dkim.js';
import { adminWho, domainHead, flowDeps, requireDomain, stateBanner, workerState, type WorkerState } from './admin-common.js';

const base = (domain: string) => `/admin/domains/${encodeURIComponent(domain)}`;

const LEVEL_TONE: Record<Level, string> = { green: 'green', yellow: 'yellow', red: 'red', info: 'info' };

/** Tone and testid suffix per state; "info" stays the suffix of "mail runs elsewhere" (since 0.1.0). */
const LIGHT: Record<DnsState, { tone: string; suffix: string; key: string }> = {
  green: { tone: 'green', suffix: 'green', key: 'dns.light.green' },
  yellow: { tone: 'yellow', suffix: 'yellow', key: 'dns.light.yellow' },
  red: { tone: 'red', suffix: 'red', key: 'dns.light.red' },
  elsewhere: { tone: 'info', suffix: 'info', key: 'dns.light.info' },
  missing: { tone: 'info', suffix: 'missing', key: 'dns.light.missing' },
};

/** The stored DNS check of a domain in one badge; red and yellow name the checks ("DKIM fehlt"). */
function lightBadge(ctx: Ctx, domain: string, light: DnsLight | null): SafeHtml {
  if (!light) return html`<span class="badge badge-muted" data-testid="dns-light-${domain}-none">${ctx.t('dns.light.none')}</span>`;
  const l = LIGHT[light.state];
  const text = (light.state === 'red' || light.state === 'yellow' ? problemText(ctx.lang, light.problems) : '') || ctx.t(l.key);
  return html`<span class="badge badge-${l.tone}" data-testid="dns-light-${domain}-${l.suffix}">${text}</span>`;
}

/** The filter of the list: part of the name, DNS state. Both live in the URL (GET form). */
const DNS_FILTERS = ['red', 'yellow', 'green', 'elsewhere', 'missing', 'none'] as const;
type DnsFilter = (typeof DNS_FILTERS)[number];
const FILTER_LABEL: Record<DnsFilter, string> = {
  red: 'dns.light.red',
  yellow: 'dns.light.yellow',
  green: 'dns.light.green',
  elsewhere: 'dns.light.info',
  missing: 'dns.light.missing',
  none: 'dns.light.none',
};

/** Since 0.3.0: domains over their budget, or with nearly full mailboxes (the two counters of the overview). */
const STORAGE_FILTERS = ['over', 'full'] as const;
type StorageFilter = (typeof STORAGE_FILTERS)[number];

interface DomainFilter {
  q: string;
  dns: DnsFilter | '';
  storage: StorageFilter | '';
}

function parseDomainFilter(ctx: Ctx): DomainFilter {
  const q = ctx.query('q').trim().toLowerCase().slice(0, 253);
  const dns = ctx.query('dns');
  const storage = ctx.query('storage');
  return {
    q,
    dns: (DNS_FILTERS as readonly string[]).includes(dns) ? (dns as DnsFilter) : '',
    storage: (STORAGE_FILTERS as readonly string[]).includes(storage) ? (storage as StorageFilter) : '',
  };
}

/** Mailboxes from 90 % of their limit (spec), counted per domain. */
export function nearlyFullByDomain(boxes: MailboxInfo[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const m of boxes) {
    const level = usageLevel(m.usedBytes, m.quotaBytes);
    if (level === 'nearly_full' || level === 'full') counts.set(m.domain, (counts.get(m.domain) ?? 0) + 1);
  }
  return counts;
}

function matchesFilter(row: DomainRow, f: DomainFilter, nearlyFull: Map<string, number> | null): boolean {
  if (f.q && !row.name.includes(f.q)) return false;
  if (f.storage === 'over' && overBudget(row) === null) return false;
  if (f.storage === 'full' && !(nearlyFull?.get(row.name) ?? 0)) return false;
  if (f.dns === 'none') return row.dns === null;
  if (f.dns) return row.dns?.state === f.dns;
  return true;
}

function filterForm(ctx: Ctx, f: DomainFilter): SafeHtml {
  return html`<form method="get" action="/admin/domains" class="filters" role="search" aria-label="${ctx.t('domains.filter.title')}" data-testid="domain-filter-form">
  <div class="field">
    <label for="domain-q">${ctx.t('domains.filter.q')}</label>
    <input type="search" id="domain-q" name="q" value="${f.q}" maxlength="253" autocomplete="off" autocapitalize="none" spellcheck="false" data-testid="domain-filter-q">
  </div>
  <div class="field">
    <label for="domain-dns">${ctx.t('domains.filter.dns')}</label>
    <select id="domain-dns" name="dns" data-testid="domain-filter-dns">
      <option value="">${ctx.t('domains.filter.dns.all')}</option>
      ${DNS_FILTERS.map((v) => html`<option value="${v}" ${f.dns === v ? 'selected' : ''}>${ctx.t(FILTER_LABEL[v])}</option>`)}
    </select>
  </div>
  <div class="field">
    <label for="domain-storage">${ctx.t('domains.filter.storage')}</label>
    <select id="domain-storage" name="storage" data-testid="domain-filter-storage">
      <option value="">${ctx.t('domains.filter.dns.all')}</option>
      ${STORAGE_FILTERS.map((v) => html`<option value="${v}" ${f.storage === v ? 'selected' : ''}>${ctx.t(`domains.filter.storage.${v}`)}</option>`)}
    </select>
  </div>
  <div class="actions"><button class="button secondary" type="submit" data-testid="domain-filter-submit">${ctx.t('f2b.filter.submit')}</button>${
    f.q || f.dns || f.storage ? html`<a href="/admin/domains" data-testid="domain-filter-clear">${ctx.t('f2b.filter.clear')}</a>` : ''
  }</div>
</form>`;
}

function copyRecord(ctx: Ctx, id: string, value: string, testid: string): SafeHtml {
  return html`<div class="record" data-testid="${testid}"><code id="${id}">${value}</code><button type="button" class="copy button small secondary" data-copy-target="${id}" data-copied="${ctx.t('copy.done')}" hidden>${ctx.t('copy')}</button></div>`;
}

function loadFailure(ctx: Ctx, err: unknown): never {
  if (err instanceof WorkerCallError) {
    if (err.code === 'FORBIDDEN_SCOPE') throw new HttpError(403, 'error.403.text');
    if (err.code === 'NOT_FOUND') throw new HttpError(404, 'error.404.generic');
  }
  throw err;
}

function workerProblem(ctx: Ctx, err: unknown): { status: number; html: SafeHtml } {
  if (!(err instanceof WorkerCallError)) throw err;
  if (err.code === 'FORBIDDEN_SCOPE') throw new HttpError(403, 'error.403.text');
  return {
    status: workerErrorStatus(err.code),
    html: html`<div class="flash flash-error" role="alert" data-testid="worker-error-${err.code}"><p>${ctx.t(workerErrorKey(err.code))}</p></div>`,
  };
}

/* ------------------------------------------------------------------ overview */

async function overviewPage(ctx: Ctx, status = 200, problem: SafeHtml | null = null, value = ''): Promise<void> {
  const who = adminWho(ctx);
  let rows: DomainRow[];
  let state: WorkerState;
  try {
    [rows, state] = await Promise.all([listDomainRows(flowDeps(ctx), who), workerState(ctx)]);
  } catch (err) {
    const p = workerProblem(ctx, err);
    sendPage(ctx, p.status, ctx.t('domains.title'), html`<div class="page-head"><h1>${ctx.t('domains.title')}</h1></div>${p.html}`);
    return;
  }
  const filter = parseDomainFilter(ctx);
  // only this filter needs the mailboxes: which domains hold nearly full ones
  let nearlyFull: Map<string, number> | null = null;
  if (filter.storage === 'full') {
    try {
      nearlyFull = nearlyFullByDomain(await ctx.deps.worker.call('mailboxes.list', who.actor, {}, ctx.reqId));
    } catch (err) {
      const p = workerProblem(ctx, err);
      sendPage(ctx, p.status, ctx.t('domains.title'), html`<div class="page-head"><h1>${ctx.t('domains.title')}</h1></div>${p.html}`);
      return;
    }
  }
  const shown = rows.filter((r) => matchesFilter(r, filter, nearlyFull));
  const list = shown.map(
    (r) => html`<li class="row" data-testid="domain-row-${r.name}">
  <div class="row-main">
    <div class="row-title"><a href="${base(r.name)}" data-testid="domain-link-${r.name}">${r.name}</a></div>
    <div class="row-meta">
      ${lightBadge(ctx, r.name, r.dns)}
      <span data-testid="domain-counts-${r.name}">${ctx.t('domains.counts', { mailboxes: r.mailboxes, deactivated: r.deactivated, aliases: r.aliases })}</span>
      <span data-testid="domain-storage-${r.name}">${
        r.budgetBytes === null
          ? ctx.t('domains.storage', { used: formatBytes(ctx.lang, r.usedBytes) })
          : ctx.t('domains.storage.budget', { used: formatBytes(ctx.lang, r.usedBytes), budget: formatBytes(ctx.lang, r.budgetBytes) })
      }</span>
      ${overBudget(r) ? html`<span class="badge badge-yellow" data-testid="domain-over-budget-${r.name}">${ctx.t('domains.over_budget')}</span>` : ''}
      ${
        nearlyFull?.get(r.name)
          ? html`<a href="${base(r.name)}/mailboxes?filter=full" data-testid="domain-nearly-full-${r.name}">${ctx.t('domains.nearly_full', { n: nearlyFull.get(r.name)! })}</a>`
          : ''
      }
      <span>${r.limit === null ? ctx.t('mailboxes.nolimit') : ctx.t('mailboxes.limit', { n: r.limit })}</span>
      ${r.known === 'portal' ? html`<span class="badge badge-muted" data-testid="domain-portal-only-${r.name}">${ctx.t('domains.portalonly')}</span>` : ''}
    </div>
    ${r.admins.length ? html`<div class="row-meta">${ctx.t('domains.admins', { list: r.admins.join(', ') })}</div>` : ''}
  </div>
</li>`,
  );
  const add =
    who.role === 'server_admin' && !state.readOnly
      ? html`<section class="panel" data-testid="domain-add-panel">
  <h2>${ctx.t('domains.add.title')}</h2>
  <p class="hint">${ctx.t('domains.add.hint')}</p>
  <form method="post" action="/admin/domains" class="form" data-testid="domain-add-form">
    ${csrfField(ctx.csrfToken())}
    ${problem ?? ''}
    <div class="field">
      <label for="domain-name">${ctx.t('domains.add.name')}</label>
      <input type="text" id="domain-name" name="name" required maxlength="253" autocapitalize="none" autocomplete="off" spellcheck="false" value="${value}" data-testid="domain-add-name">
    </div>
    <div class="actions"><button class="button" type="submit" data-testid="domain-add-submit">${ctx.t('domains.add.submit')}</button></div>
  </form>
</section>`
      : '';
  const body = html`<div class="page-head"><h1>${ctx.t('domains.title')}</h1><p class="lead">${ctx.t(who.role === 'server_admin' ? 'domains.lead.server' : 'domains.lead.domain')}</p></div>
${stateBanner(ctx, state)}
${flashHtml(ctx, takeFlash(ctx))}
${
  rows.length
    ? html`${filterForm(ctx, filter)}
<p class="muted" data-testid="domain-count">${ctx.t('domains.shown', { n: shown.length, total: rows.length })}</p>
${list.length ? html`<ul class="rows" data-testid="domain-list">${list}</ul>` : html`<p class="muted" data-testid="domains-none-match">${ctx.t('domains.nomatch')}</p>`}`
    : html`<p class="muted" data-testid="domains-empty">${ctx.t('domains.empty')}</p>`
}
${add}`;
  sendPage(ctx, status, ctx.t('domains.title'), body);
}

async function overviewGet(ctx: Ctx): Promise<void> {
  await overviewPage(ctx);
}

const FIELD_ERRORS: Record<string, string> = { domain: 'form.error.domain', exists: 'form.error.domain_exists', limit: 'form.error.limit_value' };

function flowProblem(ctx: Ctx, err: unknown, form: string): { status: number; html: SafeHtml } {
  if (err instanceof FlowError) {
    return { status: err.status, html: html`<p class="field-error" role="alert" data-testid="${form}-error-${err.code}">${ctx.t(FIELD_ERRORS[err.code] ?? 'form.error.generic')}</p>` };
  }
  return workerProblem(ctx, err);
}

async function addPost(ctx: Ctx): Promise<void> {
  const name = ctx.field('name');
  try {
    const state = await addDomain(flowDeps(ctx), adminWho(ctx), name);
    setFlash(ctx, { tone: 'ok', key: 'flash.domain_added', vars: { domain: state.domain }, testid: 'flash-domain-added' });
    ctx.res.redirect(303, `${base(state.domain)}/dns`);
  } catch (err) {
    const p = flowProblem(ctx, err, 'domain');
    await overviewPage(ctx, p.status, p.html, name);
  }
}

/* ------------------------------------------------------------------ one domain */

async function findRow(ctx: Ctx, domain: string): Promise<DomainRow> {
  let rows: DomainRow[];
  try {
    rows = await listDomainRows(flowDeps(ctx), adminWho(ctx));
  } catch (err) {
    return loadFailure(ctx, err);
  }
  const row = rows.find((r) => r.name === domain);
  if (!row) throw new HttpError(404, 'error.404.generic');
  return row;
}

/**
 * The storage block of a domain: used and assigned, with the budget and
 * bars when it has one, what is left, and the mailboxes without a limit. What an older
 * worker does not send is left out.
 */
function storageBlock(ctx: Ctx, domain: string, row: DomainRow): SafeHtml {
  const fb = (b: number | null) => formatBytes(ctx.lang, b);
  const budget = row.budgetBytes;
  const used = row.usedBytes;
  const assigned = row.quotaAssignedBytes;
  const over = overBudget(row);
  const unlimited = row.unlimitedMailboxes;
  return html`<section class="panel" data-testid="storage-block">
  <h2>${ctx.t('storage.title')}</h2>
  <dl class="kv">
    <dt>${ctx.t('storage.used')}</dt>
    <dd data-testid="storage-used">${fb(used)}${
      budget !== null
        ? html` ${used !== null ? usageMeter(used, budget, 'storage-used-meter', ctx.t('storage.used')) : ''} <span data-testid="storage-budget">${ctx.t('storage.of_budget', { budget: fb(budget) })}</span>`
        : ''
    }</dd>
    ${
      assigned !== null
        ? html`<dt>${ctx.t('storage.assigned')}</dt>
    <dd data-testid="storage-assigned">${fb(assigned)}${
      budget !== null
        ? html` ${usageMeter(assigned, budget, 'storage-assigned-meter', ctx.t('storage.assigned'))} <span data-testid="storage-left">${ctx.t('storage.left', { size: fb(Math.max(0, budget - assigned)) })}</span>`
        : ''
    }</dd>`
        : ''
    }
  </dl>
  ${over ? html`<p class="field-error" data-testid="storage-over">${ctx.t(`storage.over.${over}`)}</p>` : ''}
  ${
    unlimited !== null && unlimited > 0
      ? html`<p data-testid="storage-unlimited">${ctx.t('storage.unlimited', { n: unlimited })} ${budget !== null ? ctx.t('storage.unlimited.budget', { n: unlimited }) : ''} <a href="${base(domain)}/mailboxes?filter=unlimited" data-testid="storage-unlimited-link">${ctx.t('storage.unlimited.show')}</a></p>`
      : ''
  }
</section>`;
}

interface BudgetProblem {
  html: SafeHtml;
  field: 'size' | 'unit' | null;
  values: { text: string; unit: string };
}

function budgetPanel(ctx: Ctx, domain: string, row: DomainRow, problem: BudgetProblem | null): SafeHtml {
  const value = problem?.values ?? (row.budgetBytes !== null ? sizeForInput(row.budgetBytes) : { text: '', unit: 'GB' });
  return html`<section class="panel" data-testid="budget-panel">
  <h2>${ctx.t('budget.title')}</h2>
  <p class="hint">${ctx.t('budget.hint')}</p>
  <form method="post" action="${base(domain)}/budget" class="form" data-testid="budget-form">
    ${csrfField(ctx.csrfToken())}
    ${problem?.html ?? ''}
    ${sizeField({ lang: ctx.lang, id: 'budget-size', testid: 'budget-size', label: ctx.t('budget.field'), value, invalid: problem?.field ?? null, describedBy: 'budget-limits' })}
    <p class="hint" id="budget-limits">${ctx.t('budget.limits', { min: formatBytes(ctx.lang, LIMITS.BUDGET_MIN_BYTES), max: formatBytes(ctx.lang, LIMITS.BUDGET_MAX_BYTES) })}</p>
    <div class="actions"><button class="button secondary" type="submit" data-testid="budget-submit">${ctx.t('budget.submit')}</button></div>
  </form>
</section>`;
}

async function domainPage(ctx: Ctx, domain: string, status = 200, problem: SafeHtml | null = null, budgetProblem: BudgetProblem | null = null): Promise<void> {
  const who = adminWho(ctx);
  const [row, state] = await Promise.all([findRow(ctx, domain), workerState(ctx)]);
  const limitForm =
    who.role === 'server_admin'
      ? html`<section class="panel" data-testid="limit-panel">
  <h2>${ctx.t('limit.title')}</h2>
  <p class="hint">${ctx.t('limit.hint')}</p>
  <form method="post" action="${base(domain)}/limit" class="form" data-testid="limit-form">
    ${csrfField(ctx.csrfToken())}
    ${problem ?? ''}
    <div class="field">
      <label for="limit">${ctx.t('limit.field')}</label>
      <input type="number" id="limit" name="limit" min="0" max="100000" step="1" inputmode="numeric" value="${row.limit === null ? '' : String(row.limit)}" data-testid="limit-input">
    </div>
    <div class="actions"><button class="button secondary" type="submit" data-testid="limit-submit">${ctx.t('limit.submit')}</button></div>
  </form>
</section>`
      : '';
  const body = html`${domainHead(ctx, domain, 'overview', domain)}
${stateBanner(ctx, state)}
${flashHtml(ctx, takeFlash(ctx))}
<section class="panel" data-testid="domain-facts">
  <dl class="kv">
    <dt>${ctx.t('domain.fact.mailboxes')}</dt><dd data-testid="domain-mailboxes">${ctx.t('domain.fact.mailboxes.value', { active: row.mailboxes, deactivated: row.deactivated })}</dd>
    <dt>${ctx.t('domain.fact.aliases')}</dt><dd>${row.aliases}</dd>
    <dt>${ctx.t('domain.fact.size')}</dt><dd>${formatBytes(ctx.lang, row.usedBytes)}</dd>
    <dt>${ctx.t('domain.fact.limit')}</dt><dd data-testid="domain-limit">${row.limit === null ? ctx.t('mailboxes.nolimit') : String(row.limit)}</dd>
    <dt>${ctx.t('domain.fact.catchall')}</dt><dd>${row.catchAllTargets ? row.catchAllTargets.join(', ') : ctx.t('domain.fact.none')}</dd>
    <dt>${ctx.t('domain.fact.dkim')}</dt><dd>${row.dkimActiveSelector ?? ctx.t('domain.fact.unsigned')}${row.dkimHasPending ? html` <span class="badge badge-yellow">${ctx.t('dkim.pending.badge')}</span>` : ''}</dd>
    <dt>${ctx.t('domain.fact.dns')}</dt><dd>${lightBadge(ctx, domain, row.dns)}${row.dns ? html` <span class="muted small">${formatDateTime(ctx.lang, row.dns.checkedAt, ctx.deps.config.timeZone)}</span>` : ''}</dd>
    <dt>${ctx.t('domain.fact.admins')}</dt><dd data-testid="domain-admins">${row.admins.length ? row.admins.join(', ') : ctx.t('domain.fact.none')}</dd>
  </dl>
</section>
${storageBlock(ctx, domain, row)}
${who.role === 'server_admin' ? budgetPanel(ctx, domain, row, budgetProblem) : ''}
${limitForm}`;
  sendPage(ctx, status, domain, body);
}

async function domainGet(ctx: Ctx): Promise<void> {
  await domainPage(ctx, requireDomain(ctx));
}

async function limitPost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  try {
    const limit = await setMailboxLimitFlow(flowDeps(ctx), adminWho(ctx), domain, ctx.field('limit'));
    setFlash(ctx, { tone: 'ok', key: limit === null ? 'flash.limit_cleared' : 'flash.limit_set', vars: { n: limit ?? 0 }, testid: 'flash-limit' });
    ctx.res.redirect(303, base(domain));
  } catch (err) {
    const p = flowProblem(ctx, err, 'limit');
    await domainPage(ctx, domain, p.status, p.html);
  }
}

const BUDGET_ERRORS: Record<string, string> = {
  size_too_small: 'budget.error.size_too_small',
  size_too_large: 'budget.error.size_too_large',
};

async function budgetPost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  const size = { text: ctx.field('size'), unit: ctx.field('unit') };
  try {
    const r = await setBudgetFlow(flowDeps(ctx), adminWho(ctx), domain, size);
    const vars = { size: formatBytes(ctx.lang, r.after) };
    if (r.after === null) setFlash(ctx, { tone: 'ok', key: 'flash.budget_cleared', testid: 'flash-budget-cleared' });
    else if (r.aboveAssigned !== null) setFlash(ctx, { tone: 'warn', key: 'flash.budget_below_assigned', vars: { ...vars, assigned: formatBytes(ctx.lang, r.aboveAssigned) }, testid: 'flash-budget-below-assigned' });
    else setFlash(ctx, { tone: 'ok', key: 'flash.budget_set', vars, testid: 'flash-budget-set' });
    ctx.res.redirect(303, base(domain));
  } catch (err) {
    if (!(err instanceof FlowError)) {
      const p = workerProblem(ctx, err);
      return domainPage(ctx, domain, p.status, null, { html: p.html, field: null, values: size });
    }
    const key = BUDGET_ERRORS[err.code] ?? `form.error.${err.code}`;
    const sizes = { min: formatBytes(ctx.lang, LIMITS.BUDGET_MIN_BYTES), max: formatBytes(ctx.lang, LIMITS.BUDGET_MAX_BYTES) };
    const problemHtml = html`<p class="field-error" role="alert" data-testid="budget-error-${err.code}">${ctx.t(key, sizes)}</p>`;
    await domainPage(ctx, domain, err.status, null, { html: problemHtml, field: err.field === 'unit' ? 'unit' : 'size', values: size });
  }
}

/* ------------------------------------------------------------------ DNS */

/**
 * One check with its level. Not rated (the domain's mail runs elsewhere, or public DNS does
 * not know it): shown neutral as "nicht bewertet"; the testid keeps the computed level.
 */
function resultHtml(ctx: Ctx, r: CheckResult, rated = true): SafeHtml {
  const badge = rated
    ? html`<span class="badge badge-${LEVEL_TONE[r.level]}" data-testid="level-${r.check}-${r.level}">${ctx.t(`dns.level.${r.level}`)}</span>`
    : html`<span class="badge badge-muted" data-testid="level-${r.check}-${r.level}" data-rated="no">${ctx.t('dns.level.unrated')}</span>`;
  return html`<div class="check-head">
  ${badge}
  <span>${ctx.t(`dns.reason.${r.reason}`)}</span>
</div>
${r.actual.length ? html`<p class="small muted">${ctx.t('dns.actual')}</p><ul class="loglines">${r.actual.map((a) => html`<li>${a}</li>`)}</ul>` : ''}
<p class="small muted" data-testid="answered-${r.check}">${r.answeredBy ? ctx.t('dns.answeredby', { server: r.answeredBy }) : ctx.t('dns.noanswer')}</p>`;
}

/**
 * The optional records for automatic setup: what to enter, and from the last
 * check whether it is there. Always neutral; they are not part of the domain's rating.
 */
function setupGroup(ctx: Ctx, domain: string, check: SetupCheck | undefined): SafeHtml {
  const unchecked = check && !check.checked
    ? html`<div class="banner banner-info" data-testid="setup-unchecked"><p>${ctx.t('dns.setup.unchecked')}</p></div>`
    : '';
  const items = setupRecords(ctx.deps.config, domain).map((rec) => {
    // a state counts only for the value asked for now (the settings may have changed since)
    const found = check?.checked ? check.records.find((r) => r.kind === rec.kind && r.expected === rec.expected) : undefined;
    const hint = rec.kind === 'autoconfig' || rec.kind === 'autodiscover' ? `dns.setup.hint.${rec.kind}` : 'dns.setup.hint.srv';
    const state = found?.state
      ? html`<div class="check-head"><span class="badge badge-muted" data-testid="setup-state-${rec.kind}-${found.state}">${ctx.t(`dns.setup.state.${found.state}`)}</span></div>
${found.state === 'differs' && found.actual.length ? html`<p class="small muted">${ctx.t('dns.actual')}</p><ul class="loglines">${found.actual.map((v) => html`<li>${v}</li>`)}</ul>` : ''}`
      : '';
    return html`<li class="check-item" data-testid="setup-record-${rec.kind}">
  <h3>${ctx.t(`dns.setup.kind.${rec.kind}`)}</h3>
  <p class="small muted">${ctx.t('dns.record', { type: rec.type, name: rec.name })}</p>
  ${copyRecord(ctx, `setup-${rec.kind}`, rec.expected, `setup-value-${rec.kind}`)}
  <p class="small muted">${ctx.t(hint)}</p>
  ${state}
</li>`;
  });
  return html`<section data-testid="dns-setup">
<h2>${ctx.t('dns.setup.title')}</h2>
<p class="muted">${ctx.t('dns.setup.lead')}</p>
${unchecked}
<ul class="check-list" data-testid="setup-records">${items}</ul>
</section>`;
}

async function dnsPage(ctx: Ctx, domain: string): Promise<void> {
  const who = adminWho(ctx);
  let dkim: DkimState;
  try {
    dkim = await ctx.deps.worker.call('dkim.get', who.actor, { domain }, ctx.reqId);
  } catch (err) {
    return loadFailure(ctx, err);
  }
  const config = ctx.deps.config;
  const report = getDnsReport(ctx.deps.db, domain);
  const state = report ? dnsState(report) : null;
  const rated = state === null || isRated(state);
  const key = dkim.active ?? dkim.pending;
  const records: Array<{ check: CheckResult['check']; name: string; value: string; type: string }> = [
    { check: 'mx', name: domain, value: `10 ${config.mailServerName}.`, type: 'MX' },
    { check: 'spf', name: domain, value: dnsSuggestion(config.dnsSpfSuggestion, config, domain), type: 'TXT' },
    ...(key ? [{ check: 'dkim' as const, name: key.dnsName, value: key.dnsValue, type: 'TXT' }] : []),
    { check: 'dmarc', name: `_dmarc.${domain}`, value: dnsSuggestion(config.dnsDmarcSuggestion, config, domain), type: 'TXT' },
  ];
  const items = records.map((rec) => {
    const result = report?.results.find((r) => r.check === rec.check);
    return html`<li class="check-item" data-testid="record-${rec.check}">
  <h3>${ctx.t(`dns.check.${rec.check}`)}</h3>
  <p class="small muted">${ctx.t('dns.record', { type: rec.type, name: rec.name })}</p>
  ${copyRecord(ctx, `rec-${rec.check}`, rec.value, `record-value-${rec.check}`)}
  ${result ? resultHtml(ctx, result, rated) : ''}
</li>`;
  });
  const note =
    state === 'elsewhere'
      ? html`<div class="banner banner-info" data-testid="dns-not-here"><p>${ctx.t('dns.nothere', { server: config.mailServerName })}</p></div>`
      : state === 'missing'
        ? html`<div class="banner banner-info" data-testid="dns-missing"><p>${ctx.t('dns.missing', { domain })}</p></div>`
        : '';
  const body = html`${domainHead(ctx, domain, 'dns', ctx.t('dns.title'), ctx.t('dns.lead'))}
${flashHtml(ctx, takeFlash(ctx))}
${
  report
    ? html`<p data-testid="dns-checked">${ctx.t('dns.checkedat', { when: formatDateTime(ctx.lang, report.checkedAt, ctx.deps.config.timeZone) })} ${lightBadge(ctx, domain, dnsLight(report))}</p>
${note}`
    : html`<p class="muted" data-testid="dns-unchecked">${ctx.t('dns.unchecked')}</p>`
}
<form method="post" action="${base(domain)}/dns/check" class="form inline" data-testid="dns-check-form">
  ${csrfField(ctx.csrfToken())}
  <button class="button secondary" type="submit" data-testid="dns-check-submit">${ctx.t('dns.checknow')}</button>
</form>
<ul class="check-list" data-testid="dns-records">${items}</ul>
${state === 'elsewhere' || state === 'missing' ? '' : setupGroup(ctx, domain, report?.setup)}`;
  sendPage(ctx, 200, `${ctx.t('dns.title')} · ${domain}`, body);
}

async function dnsGet(ctx: Ctx): Promise<void> {
  await dnsPage(ctx, requireDomain(ctx));
}

async function dnsCheckPost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  const who = adminWho(ctx);
  try {
    const report = await runDnsCheck(flowDeps(ctx), who.actor, domain, ctx.now, ctx.reqId);
    setFlash(ctx, { tone: dnsState(report) === 'red' ? 'warn' : 'ok', key: 'flash.dns_checked', testid: 'flash-dns-checked' });
  } catch (err) {
    if (!(err instanceof WorkerCallError) || err.code === 'FORBIDDEN_SCOPE') throw err;
    setFlash(ctx, { tone: 'error', key: workerErrorKey(err.code), testid: `flash-worker-error-${err.code}` });
  }
  ctx.res.redirect(303, `${base(domain)}/dns`);
}

/* ------------------------------------------------------------------ DKIM */

function keyHtml(ctx: Ctx, key: DkimKey, slot: string, check: CheckResult | null): SafeHtml {
  return html`<dl class="kv">
  <dt>${ctx.t('dkim.selector')}</dt><dd class="mono">${key.selector}</dd>
  <dt>${ctx.t('dkim.bits')}</dt><dd>${key.bits}</dd>
  <dt>${ctx.t('dkim.created')}</dt><dd>${formatDate(ctx.lang, key.createdAt, ctx.deps.config.timeZone)}</dd>
  <dt>${ctx.t('dkim.name')}</dt><dd class="mono">${key.dnsName}</dd>
</dl>
<p class="small muted">${ctx.t('dkim.value.oneline')}</p>
${copyRecord(ctx, `dkim-${slot}-value`, key.dnsValue, `dkim-oneline-${slot}`)}
<details>
  <summary>${ctx.t('dkim.value.split')}</summary>
  ${copyRecord(ctx, `dkim-${slot}-split`, quotedForm(key.dnsValue), slot === 'active' ? 'dkim-split' : `dkim-split-${slot}`)}
</details>
${check ? html`<div class="check-result" data-testid="dkim-check-${slot}">${resultHtml(ctx, check)}</div>` : ''}`;
}

async function dkimPage(ctx: Ctx, domain: string, status = 200, notice: SafeHtml | null = null, pendingCheck: CheckResult | null = null): Promise<void> {
  const who = adminWho(ctx);
  let state: DkimState;
  let ws: WorkerState;
  try {
    [state, ws] = await Promise.all([ctx.deps.worker.call('dkim.get', who.actor, { domain }, ctx.reqId), workerState(ctx)]);
  } catch (err) {
    return loadFailure(ctx, err);
  }
  const [activeCheck, pendingLive] = await Promise.all([
    state.active ? checkDkimKey(domain, state.active, ctx.deps.dns, ctx.deps.config) : Promise.resolve(null),
    state.pending && !pendingCheck ? checkDkimKey(domain, state.pending, ctx.deps.dns, ctx.deps.config) : Promise.resolve(pendingCheck),
  ]);
  const may = who.role === 'server_admin' && !ws.readOnly;
  const csrf = may ? ctx.csrfToken() : '';
  const form = (action: string, testid: string, label: string, tone: string) =>
    html`<form method="post" action="${base(domain)}/dkim/${action}" class="inline-form" data-testid="dkim-${testid}-form">${csrfField(csrf)}<button class="button ${tone}" type="submit" data-testid="dkim-${testid}-submit">${label}</button></form>`;
  const body = html`${domainHead(ctx, domain, 'dkim', ctx.t('dkim.title'), ctx.t('dkim.lead'))}
${stateBanner(ctx, ws)}
${flashHtml(ctx, takeFlash(ctx))}
${notice ?? ''}
<section class="panel" data-testid="dkim-active">
  <h2>${ctx.t('dkim.active.title')}</h2>
  ${state.active ? keyHtml(ctx, state.active, 'active', activeCheck) : html`<p data-testid="dkim-unsigned">${ctx.t('dkim.active.none')}</p>`}
</section>
<section class="panel" data-testid="dkim-pending">
  <h2>${ctx.t('dkim.pending.title')}</h2>
  ${
    state.pending
      ? html`<p class="hint">${ctx.t('dkim.pending.hint')}</p>${keyHtml(ctx, state.pending, 'pending', pendingLive)}
  ${may ? html`<div class="actions">${form('switch', 'switch', ctx.t('dkim.switch'), '')} ${form('discard', 'discard', ctx.t('dkim.discard'), 'secondary')}</div>` : ''}`
      : html`<p data-testid="dkim-no-pending">${ctx.t('dkim.pending.none')}</p>
  ${may ? html`<div class="actions">${form('create', 'create', ctx.t('dkim.create'), 'secondary')}</div>` : ''}`
  }
</section>
${
  state.retired.length
    ? html`<section class="panel" data-testid="dkim-retired">
  <h2>${ctx.t('dkim.retired.title')}</h2>
  <ul class="rows">${state.retired.map(
    (k) => html`<li class="row" data-testid="dkim-retired-${k.selector}">
    <div class="row-main">
      <div class="row-title mono">${k.dnsName}</div>
      <div class="row-meta"><span>${ctx.t('dkim.retired.at', { when: formatDate(ctx.lang, k.retiredAt, ctx.deps.config.timeZone) })}</span>
      <span data-testid="dkim-removable-${k.selector}">${ctx.t('dkim.retired.removable', { when: formatDate(ctx.lang, removableFrom(k.retiredAt), ctx.deps.config.timeZone) })}</span></div>
    </div>
  </li>`,
  )}</ul>
</section>`
    : ''
}`;
  sendPage(ctx, status, `${ctx.t('dkim.title')} · ${domain}`, body);
}

async function dkimGet(ctx: Ctx): Promise<void> {
  await dkimPage(ctx, requireDomain(ctx));
}

function dkimAction(run: (ctx: Ctx, domain: string) => Promise<{ flash: string; testid: string }>): RouteSpec['handler'] {
  return async (ctx) => {
    const domain = requireDomain(ctx);
    try {
      const done = await run(ctx, domain);
      setFlash(ctx, { tone: 'ok', key: done.flash, vars: { domain }, testid: done.testid });
      ctx.res.redirect(303, `${base(domain)}/dkim`);
    } catch (err) {
      const p = workerProblem(ctx, err);
      await dkimPage(ctx, domain, p.status, p.html);
    }
  };
}

const createPost = dkimAction(async (ctx, domain) => {
  await createPendingKey(flowDeps(ctx), adminWho(ctx), domain);
  return { flash: 'flash.dkim_created', testid: 'flash-dkim-created' };
});

const discardPost = dkimAction(async (ctx, domain) => {
  await discardPendingKey(flowDeps(ctx), adminWho(ctx), domain);
  return { flash: 'flash.dkim_discarded', testid: 'flash-dkim-discarded' };
});

async function switchPost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  let outcome: SwitchOutcome;
  try {
    outcome = await switchKey(flowDeps(ctx), adminWho(ctx), domain);
  } catch (err) {
    const p = workerProblem(ctx, err);
    return dkimPage(ctx, domain, p.status, p.html);
  }
  switch (outcome.kind) {
    case 'switched':
      setFlash(ctx, { tone: 'ok', key: 'flash.dkim_switched', vars: { selector: outcome.state.active?.selector ?? '' }, testid: 'flash-switched' });
      ctx.res.redirect(303, `${base(domain)}/dkim`);
      return;
    case 'dns_not_green':
      return dkimPage(
        ctx,
        domain,
        409,
        html`<div class="flash flash-error" role="alert" data-testid="switch-refused"><p>${ctx.t('dkim.switch.refused', { reason: ctx.t(`dns.reason.${outcome.check.reason}`) })}</p></div>`,
        outcome.check,
      );
    case 'rolled_back':
      return dkimPage(ctx, domain, 502, html`<div class="flash flash-error" role="alert" data-testid="switch-rolled-back"><p>${ctx.t('dkim.switch.rolledback')}</p></div>`);
    case 'no_pending':
      return dkimPage(ctx, domain, 409, html`<div class="flash flash-error" role="alert" data-testid="switch-no-pending"><p>${ctx.t('dkim.switch.nopending')}</p></div>`);
  }
}

/* ------------------------------------------------------------------ routes */

const D = '/admin/domains/:domain';

export const adminDomainRoutes: RouteSpec[] = [
  { method: 'GET', path: '/admin/domains', role: 'domain_admin', handler: overviewGet },
  { method: 'POST', path: '/admin/domains', role: 'server_admin', handler: addPost },
  { method: 'GET', path: D, role: 'domain_admin', handler: domainGet },
  { method: 'POST', path: `${D}/limit`, role: 'server_admin', handler: limitPost },
  { method: 'POST', path: `${D}/budget`, role: 'server_admin', handler: budgetPost },
  { method: 'GET', path: `${D}/dns`, role: 'domain_admin', handler: dnsGet },
  { method: 'POST', path: `${D}/dns/check`, role: 'domain_admin', handler: dnsCheckPost },
  { method: 'GET', path: `${D}/dkim`, role: 'domain_admin', handler: dkimGet },
  { method: 'POST', path: `${D}/dkim/create`, role: 'server_admin', handler: createPost },
  { method: 'POST', path: `${D}/dkim/discard`, role: 'server_admin', handler: discardPost },
  { method: 'POST', path: `${D}/dkim/switch`, role: 'server_admin', handler: switchPost },
];
