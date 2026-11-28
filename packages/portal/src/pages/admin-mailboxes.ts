/**
 * Mailboxes, aliases and the trash of one domain. Thin: parse the
 * request, call the flow, render. The domain check comes before any worker call.
 */
import { isValidTrashId, LIMITS, type AliasInfo, type AliasesPointingTo, type MailboxInfo, type TrashItem } from '@mailadmin/contract';
import type { Ctx, RouteSpec } from '../http/routes.js';
import { html, type SafeHtml } from '../views/html.js';
import { csrfField } from '../views/common.js';
import { oneTimeLink, passwordFields, type PasswordError } from '../views/forms.js';
import { sendPage } from './render.js';
import { flashHtml, setFlash, takeFlash } from '../http/flash.js';
import { HttpError, workerErrorKey, workerErrorStatus } from '../http/errors.js';
import { WorkerCallError, type WorkerErrorCode } from '../worker/client.js';
import { formatBytes, formatDate, formatDateTime, formatNumber } from '../i18n/format.js';
import { verifiedRecoveryContact } from '../db/recovery.js';
import { recoveryBlocked } from '../auth/mailbox-signin.js';
import { getBudget } from '../db/storage.js';
import { sizeField, sizeForInput, usageBadge, usageLevel, usageText } from '../views/size.js';
import { maskAddress } from '../flows/selfservice.js';
import { FlowError, type AdminWho } from '../flows/common.js';
import * as mb from '../flows/mailboxes.js';
import * as al from '../flows/aliases.js';
import { adminWho, domainHead, flowDeps, quotaChangeable, quotaOn, requireAddress, requireDomain, stateBanner, workerState, type WorkerState } from './admin-common.js';

/* ------------------------------------------------------------------ paths */

/** Paths keep the `@` readable; addresses reaching here passed `isSafeAddress`. */
function seg(value: string): string {
  return encodeURIComponent(value).replace(/%40/g, '@');
}
const domainBase = (domain: string) => `/admin/domains/${seg(domain)}`;
const mailboxPath = (domain: string, address: string) => `${domainBase(domain)}/mailboxes/${seg(address)}`;

/* ------------------------------------------------------------------ errors next to forms */

interface FormError {
  form: string;
  code: string;
  field?: string;
  worker?: boolean;
  /** CONFLICT because a mail directory with mail is left over (contract: `details.conflict`). */
  maildir?: boolean;
  /** A refusal of the quota rules (contract 1.3.0): `code` is its kind, `details` carry its numbers. */
  quota?: Record<string, unknown>;
}

const PASSWORD_ERRORS = new Set<string>(['shape', 'is_address', 'common', 'mismatch']);

const FLOW_ERROR_KEYS: Record<string, string> = {
  local: 'form.error.local',
  limit: 'form.error.limit',
  confirm: 'form.error.confirm',
  deactivated: 'form.error.deactivated',
  not_found: 'form.error.not_found',
  invalid: 'mbox.recovery.error.invalid',
  self: 'mbox.recovery.error.self',
  blocked: 'mbox.recovery.error.blocked',
  target: 'form.error.target',
  alias: 'form.error.alias',
  delivery: 'form.error.delivery',
  not_switchable: 'form.error.not_switchable',
  size_empty: 'form.error.size_empty',
  size_not_a_number: 'form.error.size_not_a_number',
  size_ambiguous: 'form.error.size_ambiguous',
  size_not_whole_mb: 'form.error.size_not_whole_mb',
  size_too_small: 'form.error.size_too_small',
  size_too_large: 'form.error.size_too_large',
  size_unit: 'form.error.size_unit',
  // per form, where one code needs other words
  'link:blocked': 'linkform.error.blocked',
};

/** The forms whose worker refusals of the quota rules have words of their own. */
const QUOTA_FORMS = new Set(['quota', 'create']);

/** A refusal becomes an error next to the form; a scope refusal is a plain 403. */
function formFailure(err: unknown, form: string): { status: number; error: FormError } {
  if (err instanceof FlowError) return { status: err.status, error: { form, code: err.code, field: err.field } };
  if (err instanceof WorkerCallError) {
    if (err.code === 'FORBIDDEN_SCOPE') throw new HttpError(403, 'error.403.text');
    const kind = QUOTA_FORMS.has(form) ? mb.quotaConflictOf(err) : null;
    if (kind) return { status: workerErrorStatus(err.code), error: { form, code: kind, field: 'size', quota: err.details ?? {} } };
    const maildir = err.code === 'CONFLICT' && err.details?.conflict === 'maildir';
    return { status: workerErrorStatus(err.code), error: { form, code: err.code, worker: true, ...(maildir ? { maildir } : {}) } };
  }
  throw err;
}

function formErrors(ctx: Ctx, e: FormError | null, form: string): SafeHtml {
  if (!e || e.form !== form) return html``;
  if (e.field === 'password' && PASSWORD_ERRORS.has(e.code)) return html``;
  if (e.maildir) return html`<p class="field-error" role="alert" data-testid="error-conflict-maildir">${ctx.t('worker.error.conflict_maildir')}</p>`;
  if (e.worker) return html`<p class="field-error" role="alert" data-testid="worker-error-${e.code}">${ctx.t(workerErrorKey(e.code as WorkerErrorCode))}</p>`;
  if (e.quota) return html`<p class="field-error" role="alert" data-testid="${form}-error-${e.code}">${quotaRefusal(ctx, form, e.code, e.quota)}</p>`;
  const sizes = { min: formatBytes(ctx.lang, LIMITS.QUOTA_MIN_BYTES), max: formatBytes(ctx.lang, LIMITS.QUOTA_MAX_BYTES) };
  return html`<p class="field-error" role="alert" data-testid="${form}-error-${e.code}">${ctx.t(FLOW_ERROR_KEYS[`${form}:${e.code}`] ?? FLOW_ERROR_KEYS[e.code] ?? 'form.error.generic', sizes)}</p>`;
}

/** A refusal of the quota rules in plain words, with the numbers the worker gave (rule 2 to 5). */
function quotaRefusal(ctx: Ctx, form: string, kind: string, details: Record<string, unknown>): string {
  const bytes = (key: string) => (typeof details[key] === 'number' ? (details[key] as number) : null);
  switch (kind) {
    case 'budget': {
      const budget = bytes('budgetBytes');
      const assigned = bytes('assignedBytes');
      const left = budget !== null && assigned !== null ? Math.max(0, budget - assigned) : null;
      return ctx.t('quota.error.budget', { budget: formatBytes(ctx.lang, budget), assigned: formatBytes(ctx.lang, assigned), left: formatBytes(ctx.lang, left) });
    }
    case 'usage':
      return ctx.t('quota.error.usage', { used: formatBytes(ctx.lang, bytes('usedBytes')) });
    case 'quota_required':
      return ctx.t(form === 'create' ? 'create.error.quota_required' : 'quota.error.quota_required');
    case 'quota_off':
      return ctx.t('quota.error.quota_off');
    default:
      return ctx.t('form.error.deactivated');
  }
}

function passwordErrorOf(e: FormError | null, form: string): PasswordError | null {
  return e && e.form === form && e.field === 'password' && PASSWORD_ERRORS.has(e.code) ? (e.code as PasswordError) : null;
}

function invalid(e: FormError | null, form: string, field: string): 'true' | 'false' {
  return e && e.form === form && e.field === field ? 'true' : 'false';
}

function sizeInvalid(e: FormError | null, form: string): 'size' | 'unit' | null {
  return e && e.form === form && (e.field === 'size' || e.field === 'unit') ? e.field : null;
}

/** A worker failure while loading a page: the page frame with the reason. */
function sendLoadFailure(ctx: Ctx, err: unknown, domain: string, tab: 'mailboxes' | 'aliases' | 'trash', title: string): void {
  if (!(err instanceof WorkerCallError)) throw err;
  if (err.code === 'FORBIDDEN_SCOPE') throw new HttpError(403, 'error.403.text');
  if (err.code === 'NOT_FOUND') throw new HttpError(404, 'error.404.generic');
  const body = html`${domainHead(ctx, domain, tab, title)}
<div class="banner banner-warn" role="alert" data-testid="worker-error-${err.code}"><p>${ctx.t(workerErrorKey(err.code))}</p></div>`;
  sendPage(ctx, workerErrorStatus(err.code), title, body);
}

/* ------------------------------------------------------------------ small pieces */

function stateBadge(ctx: Ctx, m: MailboxInfo, suffix: string): SafeHtml {
  return m.status === 'active'
    ? html`<span class="badge badge-green" data-testid="badge-active${suffix}">${ctx.t('mailbox.state.active')}</span>`
    : html`<span class="badge badge-yellow" data-testid="badge-deactivated${suffix}">${ctx.t('mailbox.state.deactivated')}</span>`;
}

function recoveryBadge(ctx: Ctx, has: boolean, suffix: string): SafeHtml {
  return has
    ? html`<span class="badge badge-info" data-testid="badge-recovery-yes${suffix}">${ctx.t('mailbox.recovery.yes')}</span>`
    : html`<span class="badge badge-muted" data-testid="badge-recovery-no${suffix}">${ctx.t('mailbox.recovery.no')}</span>`;
}

function protectedBadge(ctx: Ctx, suffix: string): SafeHtml {
  return html`<span class="badge badge-protected" title="${ctx.t('mailbox.protected.hint')}" data-testid="badge-protected${suffix}">${ctx.t('mailbox.protected')}</span>`;
}

/** The switch to "receives its own mail" (identity line, F5); `back` returns to the list. */
function receivingForm(ctx: Ctx, domain: string, address: string, back: 'list' | 'mailbox', label: string): SafeHtml {
  return html`<form method="post" action="${mailboxPath(domain, address)}/receive" class="inline-form" data-testid="mailbox-make-receiving">${csrfField(ctx.csrfToken())}${
    back === 'list' ? html`<input type="hidden" name="back" value="list">` : ''
  }<button class="button secondary small" type="submit" data-testid="mailbox-make-receiving-submit">${ctx.t(label)}</button></form>`;
}

/**
 * How the mailbox receives mail. Send-only under a catch-all, "receives
 * its own mail" and a forwarding without a copy are all setups an admin chooses, so all
 * are shown neutrally, each with the switch for whoever may change aliases on the
 * address. Red is kept for real dangers (a login with another mailbox's password).
 */
function receptionNote(ctx: Ctx, domain: string, address: string, rec: mb.Reception, canSwitch: boolean, back: 'list' | 'mailbox'): SafeHtml {
  const inline = back === 'list';
  switch (rec.kind) {
    case 'own':
      return inline ? html`` : html`<p data-testid="delivery-own">${ctx.t('delivery.own')}</p>`;
    case 'copy':
      return html`<p class="${inline ? 'small' : ''}" data-testid="delivery-copy-${address}">${ctx.t('delivery.own_and_forward', { targets: rec.targets.join(', ') })}</p>`;
    case 'send_only':
      return html`<div class="reception"><span class="badge badge-info" data-testid="mailbox-redirected">${ctx.t('reception.send_only', { targets: rec.targets.join(', ') })}</span>${
        inline ? '' : html`<p class="hint">${ctx.t('reception.send_only.why')}</p>`
      }${canSwitch ? receivingForm(ctx, domain, address, back, 'reception.make_receiving') : ''}</div>`;
    case 'own_line':
      return html`<div class="reception"><span class="badge badge-green" data-testid="mailbox-receiving">${ctx.t('reception.own_line')}</span>${
        inline ? '' : html`<p class="hint">${ctx.t('reception.own_line.why', { targets: rec.catchAll.join(', ') })}</p>`
      }${canSwitch ? html`<a class="button secondary small" href="${mailboxPath(domain, address)}/send-only" data-testid="mailbox-make-sendonly">${ctx.t('reception.make_sendonly')}</a>` : ''}</div>`;
    case 'forward_only':
      return html`<div class="reception"><p class="hint" data-testid="mailbox-forward-only">${ctx.t('reception.forward_only', { targets: rec.targets.join(', ') })}</p>${
        canSwitch ? receivingForm(ctx, domain, address, back, 'reception.keep_copy') : ''
      }</div>`;
  }
}

function sendOnlyList(ctx: Ctx, addresses: string[], testid: string, intro: string, none: string): SafeHtml {
  return addresses.length
    ? html`<p>${ctx.t(intro, { n: addresses.length })}</p><ul class="targets" data-testid="${testid}">${addresses.map((x) => html`<li class="mono" data-testid="${testid}-${x}">${x}</li>`)}</ul>`
    : html`<p data-testid="${testid}-none">${ctx.t(none)}</p>`;
}

/**
 * What a further catch-all target changes. Without a catch-all: the mailboxes that would
 * become send-only, listed. With one, the box above already lists them, so one sentence
 * points there (nothing is said twice).
 */
function catchAllEffect(ctx: Ctx, catchAll: string[] | null, sendOnly: string[]): SafeHtml {
  if (catchAll && sendOnly.length) return html`<p data-testid="catchall-add-existing">${ctx.t('catchall.add.existing')}</p>`;
  return sendOnlyList(ctx, sendOnly, 'catchall-add-sendonly', 'catchall.add.sendonly', 'catchall.add.none');
}

function catchAllBanner(ctx: Ctx, domain: string, targets: string[] | null, sendOnly: string[]): SafeHtml {
  if (!targets) return html``;
  return html`<div class="banner banner-info" data-testid="catchall-banner">
  <p><strong>${ctx.t('catchall.banner.title')}</strong></p>
  <p>${ctx.t('catchall.banner.text', { domain, targets: targets.join(', ') })}</p>
  ${sendOnlyList(ctx, sendOnly, 'catchall-sendonly', 'catchall.banner.sendonly', 'catchall.banner.none')}
</div>`;
}

/** Size in the list: "3,2 von 5 GB" with "fast voll" or "voll" for a mailbox with a limit, else what it holds. */
function sizeMeta(ctx: Ctx, m: MailboxInfo): SafeHtml {
  const used =
    m.quotaBytes !== null
      ? html`<span data-testid="quota-usage-${m.address}">${usageText(ctx.lang, m.usedBytes, m.quotaBytes)}</span> ${usageBadge(ctx.lang, usageLevel(m.usedBytes, m.quotaBytes), `-${m.address}`)}`
      : html`<span>${ctx.t('mailbox.used', { size: formatBytes(ctx.lang, m.usedBytes) })}</span>`;
  return html`${used}
<span>${ctx.t('mailbox.messages', { n: m.messages === null ? '–' : formatNumber(ctx.lang, m.messages) })}</span>`;
}

/** The server's default limit in words: "5 GB" or "keine Grenze". */
function defaultLimit(ctx: Ctx, s: WorkerState): string {
  const bytes = s.quota?.defaultBytes ?? null;
  return bytes === null ? ctx.t('quota.default.none') : formatBytes(ctx.lang, bytes);
}

/** The size field of the create form: required for a domain admin in a domain with a budget. */
function createSizeField(ctx: Ctx, who: AdminWho, domain: string, state: WorkerState, error: FormError | null, values: Record<string, string>): SafeHtml {
  if (!quotaOn(state)) return html``;
  const budget = who.role === 'domain_admin' ? (getBudget(ctx.deps.db, domain)?.budgetBytes ?? null) : null;
  const hint =
    budget !== null
      ? html`<p class="hint" id="create-size-hint" data-testid="create-size-required">${ctx.t('create.size.required', { budget: formatBytes(ctx.lang, budget) })}</p>`
      : html`<p class="hint" id="create-size-hint" data-testid="create-size-optional">${ctx.t('create.size.optional', { size: defaultLimit(ctx, state) })}</p>`;
  return html`${sizeField({
    lang: ctx.lang,
    id: 'create-size',
    testid: 'create-size',
    label: ctx.t('create.size'),
    value: { text: values.size ?? '', unit: values.unit ?? 'GB' },
    required: budget !== null,
    invalid: sizeInvalid(error, 'create'),
    describedBy: 'create-size-hint',
  })}
${hint}
<p class="hint">${ctx.t('quota.hint.limits', { min: formatBytes(ctx.lang, LIMITS.QUOTA_MIN_BYTES), max: formatBytes(ctx.lang, LIMITS.QUOTA_MAX_BYTES) })} ${ctx.t('quota.hint.full')}</p>`;
}

function linkHours(ctx: Ctx): number {
  return Math.round(ctx.deps.config.adminLinkTtlSeconds / 3600);
}

function modeChoice(ctx: Ctx, idPrefix: string, chosen: string): SafeHtml {
  const isPassword = chosen === 'password';
  return html`<fieldset>
  <legend>${ctx.t('create.mode')}</legend>
  <label class="check" for="${idPrefix}mode-link"><input type="radio" id="${idPrefix}mode-link" name="mode" value="link" ${isPassword ? '' : 'checked'} data-testid="mode-link"><span>${ctx.t('create.mode.link', { hours: linkHours(ctx) })}</span></label>
  <label class="check" for="${idPrefix}mode-password"><input type="radio" id="${idPrefix}mode-password" name="mode" value="password" ${isPassword ? 'checked' : ''} data-testid="mode-password"><span>${ctx.t('create.mode.password')}</span></label>
</fieldset>`;
}

/* ------------------------------------------------------------------ mailbox list */

async function listPage(ctx: Ctx, domain: string, status = 200, error: FormError | null = null, values: Record<string, string> = {}): Promise<void> {
  const who = adminWho(ctx);
  const title = ctx.t('mailboxes.title');
  let state: WorkerState;
  let data: mb.DomainMailboxes;
  try {
    [state, data] = await Promise.all([workerState(ctx), mb.listMailboxes(flowDeps(ctx), who, domain)]);
  } catch (err) {
    return sendLoadFailure(ctx, err, domain, 'mailboxes', title);
  }
  const writable = !state.readOnly;
  // since 0.3.0: the storage block's and the overview's links lead here
  const filter = ctx.req.method === 'GET' ? ctx.query('filter') : '';
  const kept =
    filter === 'unlimited'
      ? data.rows.filter((r) => r.quotaBytes === null)
      : filter === 'full'
        ? data.rows.filter((r) => ['nearly_full', 'full'].includes(usageLevel(r.usedBytes, r.quotaBytes) ?? ''))
        : data.rows;
  const filterNote =
    kept === data.rows
      ? ''
      : html`<p class="muted" data-testid="mailbox-filter-${filter}">${ctx.t(`mailboxes.filter.${filter}`)} <a href="${domainBase(domain)}/mailboxes" data-testid="mailbox-filter-clear">${ctx.t('mailboxes.filter.clear')}</a></p>`;
  const rows = kept.map(
    (r) => html`<li class="row" data-testid="mailbox-row-${r.address}">
  <div class="row-main">
    <div class="row-title"><a href="${mailboxPath(domain, r.address)}" data-testid="mailbox-link-${r.address}">${r.address}</a></div>
    <div class="row-meta">${stateBadge(ctx, r, `-${r.address}`)} ${recoveryBadge(ctx, r.hasRecovery, `-${r.address}`)} ${r.isProtected ? protectedBadge(ctx, `-${r.address}`) : ''} ${sizeMeta(ctx, r)}</div>
    ${receptionNote(ctx, domain, r.address, r.reception, writable && al.mayEditAlias(who, r.address), 'list')}
  </div>
</li>`,
  );
  const counts = html`<ul class="counts" data-testid="mailbox-counts">
  <li>${ctx.t('mailboxes.count', { n: data.rows.length })}</li>
  <li data-testid="mailbox-limit">${data.limit === null ? ctx.t('mailboxes.nolimit') : ctx.t('mailboxes.limit', { n: data.limit })}</li>
</ul>`;
  const create = writable
    ? html`<section class="panel" data-testid="create-panel">
  <h2>${ctx.t('create.title')}</h2>
  <form method="post" action="${domainBase(domain)}/mailboxes" class="form" data-testid="create-form">
    ${csrfField(ctx.csrfToken())}
    ${formErrors(ctx, error, 'create')}
    <div class="field">
      <label for="local">${ctx.t('field.address')}</label>
      <div class="addr"><input type="text" id="local" name="local" required maxlength="64" autocapitalize="none" autocomplete="off" spellcheck="false" value="${values.local ?? ''}" aria-invalid="${invalid(error, 'create', 'local')}" aria-describedby="local-hint" data-testid="create-local"><span>@${domain}</span></div>
      <p class="hint" id="local-hint">${ctx.t('create.local.hint')}</p>
    </div>
    ${modeChoice(ctx, 'create-', values.mode ?? 'link')}
    ${passwordFields(ctx.t, passwordErrorOf(error, 'create'), { required: false })}
    ${createSizeField(ctx, who, domain, state, error, values)}
    ${
      data.catchAll
        ? html`<fieldset data-testid="create-delivery" aria-invalid="${invalid(error, 'create', 'delivery')}">
      <legend>${ctx.t('create.delivery')}</legend>
      <label class="check" for="delivery-own"><input type="radio" id="delivery-own" name="delivery" value="own" required ${values.delivery === 'own' ? 'checked' : ''} data-testid="create-delivery-own"><span>${ctx.t('create.delivery.own')}</span></label>
      <label class="check" for="delivery-sendonly"><input type="radio" id="delivery-sendonly" name="delivery" value="sendonly" required ${values.delivery === 'sendonly' ? 'checked' : ''} data-testid="create-delivery-sendonly"><span>${ctx.t('create.delivery.sendonly', { targets: data.catchAll.join(', ') })}</span></label>
      <p class="hint">${ctx.t('create.delivery.hint', { domain })}</p>
    </fieldset>`
        : ''
    }
    <div class="actions"><button class="button" type="submit" data-testid="create-submit">${ctx.t('create.submit')}</button></div>
  </form>
</section>`
    : '';
  const body = html`${domainHead(ctx, domain, 'mailboxes', title)}
${stateBanner(ctx, state)}
${flashHtml(ctx, takeFlash(ctx))}
${formErrors(ctx, error, 'receive')}
${catchAllBanner(ctx, domain, data.catchAll, data.sendOnly)}
${counts}
${filterNote}
${rows.length ? html`<ul class="rows" data-testid="mailbox-list">${rows}</ul>` : html`<p class="muted" data-testid="mailboxes-empty">${ctx.t('mailboxes.empty')}</p>`}
${create}`;
  sendPage(ctx, status, `${title} · ${domain}`, body);
}

async function listGet(ctx: Ctx): Promise<void> {
  await listPage(ctx, requireDomain(ctx));
}

async function createPost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  const who = adminWho(ctx);
  const mode: mb.CreateMode = ctx.field('mode') === 'password' ? 'password' : 'link';
  const choice = ctx.field('delivery');
  const delivery = choice === 'own' ? 'own' : choice === 'sendonly' ? 'send_only' : null;
  // no size field (quotas off, an older worker): no size
  const size = ctx.field('size') !== '' || ctx.field('unit') !== '' ? { text: ctx.field('size'), unit: ctx.field('unit') } : undefined;
  const input = { local: ctx.field('local'), mode, password: ctx.field('password'), password2: ctx.field('password2'), delivery, size } as const;
  let r: mb.Created;
  try {
    r = await mb.createMailbox(flowDeps(ctx), who, domain, input);
  } catch (err) {
    const f = formFailure(err, 'create');
    await listPage(ctx, domain, f.status, f.error, { local: input.local, mode, delivery: choice, size: size?.text ?? '', unit: size?.unit ?? '' });
    return;
  }
  const address = r.info.address;
  const failed = r.reception === 'send_only_failed' ? { address, targets: (r.incomingTo ?? []).join(', ') } : null;
  const over = r.overBudget ? { address, assigned: formatBytes(ctx.lang, r.overBudget.assignedBytes), budget: formatBytes(ctx.lang, r.overBudget.budgetBytes) } : null;
  if (r.token) return shownLinkPage(ctx, domain, address, r.token, null, 201, 'created', failed, over);
  setFlash(
    ctx,
    failed
      ? { tone: 'warn', key: 'flash.created_receiving_failed', vars: failed, testid: 'create-receiving-failed' }
      : over
        ? { tone: 'warn', key: 'flash.created_over_budget', vars: over, testid: 'flash-created-over-budget' }
        : { tone: 'ok', key: 'flash.created', vars: { address }, testid: 'flash-created' },
  );
  ctx.res.redirect(303, mailboxPath(domain, address));
}

/** The page after an admin made a link: shown once, never again. */
function shownLinkPage(
  ctx: Ctx,
  domain: string,
  address: string,
  token: string,
  sentTo: string | null,
  status: number,
  why: 'created' | 'restored' | 'link',
  receivingFailed: { address: string; targets: string } | null = null,
  overBudget: { address: string; assigned: string; budget: string } | null = null,
): void {
  const url = `${ctx.deps.config.publicUrl}/reset/${token}`;
  const body = html`${domainHead(ctx, domain, 'mailboxes', address)}
<div class="flash flash-ok" role="status" data-testid="flash-${why}"><p>${ctx.t(`shown.${why}`, { address })}</p></div>
${
  receivingFailed
    ? html`<div class="flash flash-warn" role="alert" data-testid="create-receiving-failed"><p>${ctx.t('flash.created_receiving_failed', receivingFailed)}</p>${receivingForm(ctx, domain, address, 'mailbox', 'reception.make_receiving')}</div>`
    : ''
}
${overBudget ? html`<div class="flash flash-warn" role="status" data-testid="flash-created-over-budget"><p>${ctx.t('flash.created_over_budget', overBudget)}</p></div>` : ''}
${oneTimeLink(ctx.t, url, { sentTo, hours: linkHours(ctx) })}
<p><a class="button secondary" href="${mailboxPath(domain, address)}" data-testid="back-to-mailbox">${ctx.t('shown.back')}</a></p>`;
  sendPage(ctx, status, address, body);
}

/* ------------------------------------------------------------------ one mailbox */

/** Where the limit of a mailbox comes from, in words: "5 GB", "2 GB (Standard des Servers)", "keine", "aus". */
function quotaFact(ctx: Ctx, info: MailboxInfo): string {
  if (info.quotaSource === 'off') return ctx.t('quota.source.off');
  if (info.quotaBytes === null) return ctx.t('mailbox.fact.noquota');
  const size = formatBytes(ctx.lang, info.quotaBytes);
  return info.quotaSource === 'default' ? ctx.t('quota.source.default', { size }) : size;
}

/**
 * The quota of one mailbox: size and unit, "Quota setzen" and, for a quota
 * of its own, "Quota entfernen" (not for a domain admin in a domain with a budget). The
 * form keeps what was typed when it comes back with an error.
 */
function quotaPanel(ctx: Ctx, who: AdminWho, domain: string, info: MailboxInfo, state: WorkerState, csrf: string, error: FormError | null, values: { text: string; unit: string } | null): SafeHtml {
  const base = mailboxPath(domain, info.address);
  const active = info.status === 'active';
  const budget = getBudget(ctx.deps.db, domain)?.budgetBytes ?? null;
  const bound = who.role === 'domain_admin' && budget !== null;
  const value = values ?? (info.quotaSource === 'own' && info.quotaBytes !== null ? sizeForInput(info.quotaBytes) : { text: '', unit: 'GB' });
  const mayRemove = info.quotaSource === 'own' && !bound;
  return html`<section class="panel" data-testid="quota-panel">
  <h2>${ctx.t('quota.title')}</h2>
  <p class="hint" data-testid="quota-hint-full">${ctx.t('quota.hint.full')}</p>
  ${bound ? html`<p class="hint" data-testid="quota-budget-note">${ctx.t('quota.budget_note', { budget: formatBytes(ctx.lang, budget) })}</p>` : ''}
  ${active ? '' : html`<p class="hint" data-testid="quota-deactivated-note">${ctx.t('quota.deactivated')}</p>`}
  <form method="post" action="${base}/quota" class="form" data-testid="quota-form">
    ${csrfField(csrf)}
    ${formErrors(ctx, error, 'quota')}
    ${sizeField({ lang: ctx.lang, id: 'quota-size', testid: 'quota-size', label: ctx.t('quota.field'), value, required: true, invalid: sizeInvalid(error, 'quota'), describedBy: 'quota-limits' })}
    <p class="hint" id="quota-limits">${ctx.t('quota.hint.limits', { min: formatBytes(ctx.lang, LIMITS.QUOTA_MIN_BYTES), max: formatBytes(ctx.lang, LIMITS.QUOTA_MAX_BYTES) })}</p>
    <div class="actions"><button class="button" type="submit" ${active ? '' : 'disabled'} data-testid="quota-submit">${ctx.t('quota.submit')}</button></div>
  </form>
  ${
    mayRemove
      ? html`<form method="post" action="${base}/quota/remove" class="form" data-testid="quota-remove-form">
    ${csrfField(csrf)}
    <p class="hint">${ctx.t('quota.remove.hint', { size: defaultLimit(ctx, state) })}</p>
    <div class="actions"><button class="button secondary" type="submit" ${active ? '' : 'disabled'} data-testid="quota-remove-submit">${ctx.t('quota.remove')}</button></div>
  </form>`
      : ''
  }
</section>`;
}

async function detailPage(
  ctx: Ctx,
  domain: string,
  address: string,
  status = 200,
  error: FormError | null = null,
  values: { text: string; unit: string } | null = null,
): Promise<void> {
  const who = adminWho(ctx);
  const d = flowDeps(ctx);
  let state: WorkerState;
  let info: MailboxInfo;
  let aliases: AliasInfo[];
  try {
    [state, info, aliases] = await Promise.all([
      workerState(ctx),
      d.worker.call('mailbox.get', who.actor, { address }, ctx.reqId),
      d.worker.call('aliases.list', who.actor, { domain }, ctx.reqId),
    ]);
  } catch (err) {
    return sendLoadFailure(ctx, err, domain, 'mailboxes', address);
  }
  const contact = verifiedRecoveryContact(ctx.deps.db, address);
  const recoveryOff = recoveryBlocked(ctx.deps.db, ctx.deps.config, address);
  const reception = mb.receptionOf(info, aliases);
  const isProtected = mbIsProtected(who, address, ctx);
  const writable = !state.readOnly && mb.mayChange(who, address);
  const base = mailboxPath(domain, address);
  const csrf = writable ? ctx.csrfToken() : '';
  const active = info.status === 'active';
  const quotaShown = writable && quotaChangeable(state, info);

  const facts = html`<section class="panel" data-testid="mailbox-facts">
  ${formErrors(ctx, error, 'receive')}
  ${quotaShown ? '' : formErrors(ctx, error, 'quota')}
  <div class="row-meta">${stateBadge(ctx, info, '')} ${recoveryBadge(ctx, contact !== null, '')} ${isProtected ? protectedBadge(ctx, '') : ''}</div>
  <dl class="kv">
    <dt>${ctx.t('mailbox.fact.used')}</dt><dd>${info.quotaBytes !== null ? usageText(ctx.lang, info.usedBytes, info.quotaBytes) : formatBytes(ctx.lang, info.usedBytes)} ${usageBadge(ctx.lang, usageLevel(info.usedBytes, info.quotaBytes), '')}</dd>
    <dt>${ctx.t('mailbox.fact.messages')}</dt><dd>${info.messages === null ? '–' : formatNumber(ctx.lang, info.messages)}</dd>
    <dt>${ctx.t('mailbox.fact.quota')}</dt><dd data-testid="mailbox-quota">${quotaFact(ctx, info)}</dd>
    <dt>${ctx.t('mailbox.fact.recovery')}</dt><dd data-testid="mailbox-recovery">${contact ? maskAddress(contact.value) : ctx.t('mbox.recovery.none')}</dd>
    <dt>${ctx.t('mailbox.fact.delivery')}</dt><dd>${receptionNote(ctx, domain, address, reception, !state.readOnly && al.mayEditAlias(who, address), 'mailbox')}</dd>
  </dl>
  ${isProtected && !writable && who.role === 'domain_admin' ? html`<p class="hint" data-testid="protected-note">${ctx.t('mailbox.protected.note')}</p>` : ''}
</section>`;


  const forms = writable
    ? html`${quotaShown ? quotaPanel(ctx, who, domain, info, state, csrf, error, values) : ''}
<section class="panel" data-testid="admin-password-panel">
  <h2>${ctx.t('adminpw.title')}</h2>
  <p class="hint">${ctx.t('adminpw.hint')}</p>
  <form method="post" action="${base}/password" class="form" data-testid="admin-password-form">
    ${csrfField(csrf)}
    ${formErrors(ctx, error, 'password')}
    ${passwordFields(ctx.t, passwordErrorOf(error, 'password'))}
    <div class="actions"><button class="button" type="submit" ${active ? '' : 'disabled'} data-testid="admin-password-submit">${ctx.t('adminpw.submit')}</button></div>
  </form>
</section>
<section class="panel" data-testid="admin-link-form-panel">
  <h2>${ctx.t('linkform.title')}</h2>
  ${
    recoveryOff
      ? html`${formErrors(ctx, error, 'link')}<p class="hint" data-testid="admin-link-blocked">${ctx.t('linkform.blocked')}</p>`
      : html`<p class="hint">${ctx.t('linkform.hint', { hours: linkHours(ctx) })}</p>
  <form method="post" action="${base}/link" class="form" data-testid="admin-link-form">
    ${csrfField(csrf)}
    ${formErrors(ctx, error, 'link')}
    ${contact ? html`<label class="check" for="send"><input type="checkbox" id="send" name="send" value="on" data-testid="link-send"><span>${ctx.t('linkform.send', { masked: maskAddress(contact.value) })}</span></label>` : ''}
    <div class="actions"><button class="button secondary" type="submit" ${active ? '' : 'disabled'} data-testid="admin-link-submit">${ctx.t('linkform.submit')}</button></div>
  </form>`
  }
</section>
<section class="panel" data-testid="admin-recovery-panel">
  <h2>${ctx.t('adminrec.title')}</h2>
  ${
    recoveryOff
      ? html`${formErrors(ctx, error, 'recovery')}<p class="hint" data-testid="admin-recovery-blocked">${ctx.t('adminrec.blocked')}</p>`
      : html`<form method="post" action="${base}/recovery" class="form" data-testid="admin-recovery-form">
    ${csrfField(csrf)}
    ${formErrors(ctx, error, 'recovery')}
    <div class="field">
      <label for="recovery-address">${ctx.t('adminrec.field')}</label>
      <input type="email" id="recovery-address" name="address" required maxlength="254" autocomplete="off" inputmode="email" autocapitalize="none" spellcheck="false" aria-invalid="${invalid(error, 'recovery', 'address')}" aria-describedby="recovery-hint" data-testid="admin-recovery-address">
      <p class="hint" id="recovery-hint">${ctx.t('adminrec.hint')}</p>
    </div>
    <div class="actions"><button class="button secondary" type="submit" data-testid="admin-recovery-submit">${ctx.t('adminrec.submit')}</button></div>
  </form>`
  }
</section>
<section class="panel panel-danger" data-testid="state-panel">
  <h2>${ctx.t('state.title')}</h2>
  ${formErrors(ctx, error, 'state')}
  <div class="actions">
    ${
      active
        ? html`<a class="button secondary" href="${base}/deactivate" data-testid="deactivate-link">${ctx.t('state.deactivate')}</a>`
        : html`<form method="post" action="${base}/reactivate" class="inline-form" data-testid="reactivate-form">${csrfField(csrf)}<button class="button secondary" type="submit" data-testid="reactivate-submit">${ctx.t('state.reactivate')}</button></form>`
    }
    <a class="button danger" href="${base}/delete" data-testid="delete-link">${ctx.t('state.delete')}</a>
  </div>
</section>`
    : '';

  const body = html`${domainHead(ctx, domain, 'mailboxes', address)}
${stateBanner(ctx, state)}
${flashHtml(ctx, takeFlash(ctx))}
${facts}
${forms}`;
  sendPage(ctx, status, address, body);
}

function mbIsProtected(who: AdminWho, address: string, ctx: Ctx): boolean {
  if (who.actor.kind === 'domain_admin') return who.actor.protectedAddresses.includes(address);
  // a server admin sees the same mark, from the same rule
  return mb.isProtectedAddress(ctx.deps.db, ctx.deps.config.bootstrapAddresses, address);
}

async function detailGet(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  await detailPage(ctx, domain, requireAddress(ctx, domain));
}

/** A POST on one mailbox: run, then back to the mailbox page with a message, or the error next to the form. */
function mailboxAction(form: string, run: (ctx: Ctx, who: AdminWho, domain: string, address: string) => Promise<{ flash: string; testid: string } | void>): RouteSpec['handler'] {
  return async (ctx) => {
    const domain = requireDomain(ctx);
    const address = requireAddress(ctx, domain);
    const who = adminWho(ctx);
    try {
      const done = await run(ctx, who, domain, address);
      if (!done) return;
      setFlash(ctx, { tone: 'ok', key: done.flash, vars: { address }, testid: done.testid });
      ctx.res.redirect(303, mailboxPath(domain, address));
    } catch (err) {
      const f = formFailure(err, form);
      await detailPage(ctx, domain, address, f.status, f.error);
    }
  };
}

const passwordPost = mailboxAction('password', async (ctx, who, _domain, address) => {
  await mb.adminSetPassword(flowDeps(ctx), who, address, ctx.field('password'), ctx.field('password2'));
  return { flash: 'flash.password_set', testid: 'flash-password-set' };
});

const linkPost = mailboxAction('link', async (ctx, who, domain, address) => {
  const r = await mb.adminCreateLink(flowDeps(ctx), who, address, ctx.field('send') === 'on');
  shownLinkPage(ctx, domain, address, r.token, r.sentTo, 200, 'link');
});

const recoveryPost = mailboxAction('recovery', async (ctx, who, _domain, address) => {
  await mb.adminSetRecovery(flowDeps(ctx), who, address, ctx.field('address'));
  return { flash: 'flash.recovery_set', testid: 'flash-recovery-set' };
});

async function receivePost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  const address = requireAddress(ctx, domain);
  const toList = ctx.field('back') === 'list';
  try {
    await mb.makeReceiving(flowDeps(ctx), adminWho(ctx), address);
    setFlash(ctx, { tone: 'ok', key: 'flash.made_receiving', vars: { address }, testid: 'flash-made-receiving' });
    ctx.res.redirect(303, toList ? `${domainBase(domain)}/mailboxes` : mailboxPath(domain, address));
  } catch (err) {
    const f = formFailure(err, 'receive');
    if (toList) await listPage(ctx, domain, f.status, f.error);
    else await detailPage(ctx, domain, address, f.status, f.error);
  }
}

/** "Switch to send-only": a confirmation that names where incoming mail goes afterwards. */
async function sendOnlyPage(ctx: Ctx, domain: string, address: string, status = 200, error: FormError | null = null): Promise<void> {
  const who = adminWho(ctx);
  if (!al.mayEditAlias(who, address)) throw new HttpError(403, 'error.403.text');
  const title = ctx.t('sendonly.title', { address });
  let state: WorkerState;
  let aliases: AliasInfo[];
  try {
    [state, aliases] = await Promise.all([workerState(ctx), ctx.deps.worker.call('aliases.list', who.actor, { domain }, ctx.reqId)]);
  } catch (err) {
    return sendLoadFailure(ctx, err, domain, 'mailboxes', title);
  }
  const targets = mb.sendOnlyTargets(address, aliases);
  const base = mailboxPath(domain, address);
  const body = targets
    ? html`${domainHead(ctx, domain, 'mailboxes', title)}
${stateBanner(ctx, state)}
<p class="lead" data-testid="sendonly-what">${ctx.t('sendonly.what', { address })}</p>
<p data-testid="sendonly-target">${ctx.t('sendonly.target', { targets: targets.join(', ') })}</p>
${
  state.readOnly
    ? ''
    : html`<form method="post" action="${base}/send-only" class="form" data-testid="sendonly-form">
  ${csrfField(ctx.csrfToken())}
  ${formErrors(ctx, error, 'sendonly')}
  <div class="actions"><button class="button" type="submit" data-testid="sendonly-submit">${ctx.t('reception.make_sendonly')}</button><a href="${base}" class="button secondary" data-testid="confirm-cancel">${ctx.t('confirm.cancel')}</a></div>
</form>`
}`
    : html`${domainHead(ctx, domain, 'mailboxes', title)}
<p data-testid="sendonly-not-possible">${ctx.t('sendonly.not_possible', { address })}</p>
<p><a class="button secondary" href="${base}" data-testid="back-to-mailbox">${ctx.t('shown.back')}</a></p>`;
  sendPage(ctx, targets ? status : 409, title, body);
}

async function sendOnlyGet(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  await sendOnlyPage(ctx, domain, requireAddress(ctx, domain));
}

async function sendOnlyPost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  const address = requireAddress(ctx, domain);
  try {
    const targets = await mb.makeSendOnly(flowDeps(ctx), adminWho(ctx), domain, address);
    setFlash(ctx, { tone: 'ok', key: 'flash.made_sendonly', vars: { address, targets: targets.join(', ') }, testid: 'flash-made-sendonly' });
    ctx.res.redirect(303, mailboxPath(domain, address));
  } catch (err) {
    const f = formFailure(err, 'sendonly');
    await sendOnlyPage(ctx, domain, address, f.status, f.error);
  }
}

/* ------------------------------------------------------------------ quota */

/** After a quota change: what is in force now; a warning when a server admin took the domain over its budget. */
function quotaFlash(ctx: Ctx, address: string, r: mb.QuotaChange, removed: boolean): void {
  const size = r.info.quotaBytes === null ? ctx.t('quota.default.none') : formatBytes(ctx.lang, r.info.quotaBytes);
  if (r.overBudget) {
    const vars = { address, size, assigned: formatBytes(ctx.lang, r.overBudget.assignedBytes), budget: formatBytes(ctx.lang, r.overBudget.budgetBytes) };
    return setFlash(ctx, { tone: 'warn', key: 'flash.quota_over_budget', vars, testid: 'flash-quota-over-budget' });
  }
  setFlash(ctx, removed ? { tone: 'ok', key: 'flash.quota_removed', vars: { address, size }, testid: 'flash-quota-removed' } : { tone: 'ok', key: 'flash.quota_set', vars: { address, size }, testid: 'flash-quota-set' });
}

function quotaAction(removed: boolean): RouteSpec['handler'] {
  return async (ctx) => {
    const domain = requireDomain(ctx);
    const address = requireAddress(ctx, domain);
    const who = adminWho(ctx);
    const size = { text: ctx.field('size'), unit: ctx.field('unit') };
    try {
      const r = removed ? await mb.removeQuota(flowDeps(ctx), who, address) : await mb.setQuota(flowDeps(ctx), who, address, size);
      quotaFlash(ctx, address, r, removed);
      ctx.res.redirect(303, mailboxPath(domain, address));
    } catch (err) {
      const f = formFailure(err, 'quota');
      await detailPage(ctx, domain, address, f.status, f.error, removed ? null : size);
    }
  };
}

const reactivatePost = mailboxAction('state', async (ctx, who, _domain, address) => {
  await mb.reactivate(flowDeps(ctx), who, address);
  return { flash: 'flash.reactivated', testid: 'flash-reactivated' };
});

/* ------------------------------------------------------------------ deactivate and delete */

type ConfirmKind = 'deactivate' | 'delete';

async function confirmPage(ctx: Ctx, domain: string, address: string, kind: ConfirmKind, status = 200, error: FormError | null = null): Promise<void> {
  const who = adminWho(ctx);
  if (!mb.mayChange(who, address)) throw new HttpError(403, 'error.403.text');
  const d = flowDeps(ctx);
  const title = ctx.t(`confirm.${kind}.title`, { address });
  let state: WorkerState;
  let info: MailboxInfo;
  let pointing: AliasesPointingTo;
  let aliases: AliasInfo[];
  try {
    [state, info, pointing, aliases] = await Promise.all([
      workerState(ctx),
      d.worker.call('mailbox.get', who.actor, { address }, ctx.reqId),
      d.worker.call('aliases.pointingTo', who.actor, { address }, ctx.reqId),
      // every visible domain: an alias pointing here may live in another one (F11 warning)
      d.worker.call('aliases.list', who.actor, {}, ctx.reqId),
    ]);
  } catch (err) {
    return sendLoadFailure(ctx, err, domain, 'mailboxes', title);
  }
  const catchAll = mb.catchAllOf(aliases.filter((a) => a.domain === domain));
  const foreignLogins = kind === 'deactivate' ? aliases.filter((a) => a.loginPasswordOf && a.targets.includes(address)) : [];
  const base = mailboxPath(domain, address);
  const pointingHtml = html`<section class="panel" data-testid="pointing-aliases">
  <h2>${ctx.t('confirm.pointing.title')}</h2>
  ${
    pointing.aliases.length
      ? html`<ul class="targets">${pointing.aliases.map((a) => html`<li class="mono" data-testid="pointing-${a}">${a}</li>`)}</ul>
  <p class="hint">${ctx.t(`confirm.pointing.${kind}`)}</p>`
      : html`<p data-testid="pointing-none">${ctx.t('confirm.pointing.none')}</p>`
  }
  ${pointing.outOfScopeCount > 0 ? html`<p data-testid="pointing-foreign">${ctx.t('confirm.pointing.foreign', { n: pointing.outOfScopeCount })}</p>` : ''}
</section>`;
  const catchAllNote = !catchAll
    ? ''
    : catchAll.includes(address)
      ? html`<div class="banner banner-warn" data-testid="${kind}-catchall-target"><p>${ctx.t('confirm.catchall_target', { domain })}</p></div>`
      : html`<div class="banner banner-info" data-testid="${kind}-catchall"><p>${ctx.t('confirm.catchall', { address, targets: catchAll.join(', ') })}</p></div>`;
  const days = state.trashDays;
  const what = kind === 'delete' ? ctx.t('confirm.delete.what', { days: days ?? '–' }) : ctx.t('confirm.deactivate.what');
  const form = state.readOnly
    ? ''
    : kind === 'deactivate'
      ? html`<form method="post" action="${base}/deactivate" class="form" data-testid="deactivate-form">
  ${csrfField(ctx.csrfToken())}
  ${formErrors(ctx, error, 'deactivate')}
  <div class="actions"><button class="button danger" type="submit" ${info.status === 'active' ? '' : 'disabled'} data-testid="deactivate-submit">${ctx.t('confirm.deactivate.submit')}</button><a href="${base}" class="button secondary" data-testid="confirm-cancel">${ctx.t('confirm.cancel')}</a></div>
</form>`
      : html`<form method="post" action="${base}/delete" class="form" data-testid="delete-form">
  ${csrfField(ctx.csrfToken())}
  ${formErrors(ctx, error, 'delete')}
  <div class="field">
    <label for="confirm">${ctx.t('confirm.delete.type', { address })}</label>
    <input type="text" id="confirm" name="confirm" required maxlength="254" autocomplete="off" autocapitalize="none" spellcheck="false" data-confirm-match="${address}" aria-invalid="${invalid(error, 'delete', 'confirm')}" data-testid="delete-confirm">
  </div>
  <div class="actions"><button class="button danger" type="submit" data-testid="delete-submit">${ctx.t('confirm.delete.submit')}</button><a href="${base}" class="button secondary" data-testid="confirm-cancel">${ctx.t('confirm.cancel')}</a></div>
</form>`;
  const body = html`${domainHead(ctx, domain, 'mailboxes', title)}
${stateBanner(ctx, state)}
<p class="lead" data-testid="${kind}-what">${what}</p>
${foreignLogins.map(
  (a) => html`<div class="banner banner-danger" role="alert" data-testid="alias-login-foreign-password"><p>${ctx.t('confirm.login_foreign', { alias: a.alias, other: a.loginPasswordOf ?? '', address })}</p></div>`,
)}
${catchAllNote}
${pointingHtml}
${form}`;
  sendPage(ctx, status, title, body);
}

function confirmGet(kind: ConfirmKind): RouteSpec['handler'] {
  return async (ctx) => {
    const domain = requireDomain(ctx);
    await confirmPage(ctx, domain, requireAddress(ctx, domain), kind);
  };
}

async function deactivatePost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  const address = requireAddress(ctx, domain);
  try {
    await mb.deactivate(flowDeps(ctx), adminWho(ctx), address);
    setFlash(ctx, { tone: 'ok', key: 'flash.deactivated', vars: { address }, testid: 'flash-deactivated' });
    ctx.res.redirect(303, mailboxPath(domain, address));
  } catch (err) {
    const f = formFailure(err, 'deactivate');
    await confirmPage(ctx, domain, address, 'deactivate', f.status, f.error);
  }
}

async function deletePost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  const address = requireAddress(ctx, domain);
  try {
    const item = await mb.deleteMailbox(flowDeps(ctx), adminWho(ctx), address, ctx.field('confirm'));
    setFlash(ctx, { tone: 'ok', key: 'flash.deleted', vars: { address, date: formatDate(ctx.lang, item.purgeAt, ctx.deps.config.timeZone) }, testid: 'flash-deleted' });
    ctx.res.redirect(303, `${domainBase(domain)}/mailboxes`);
  } catch (err) {
    const f = formFailure(err, 'delete');
    await confirmPage(ctx, domain, address, 'delete', f.status, f.error);
  }
}

/* ------------------------------------------------------------------ aliases */

const KIND_TONE: Record<AliasInfo['kind'], string> = { catch_all: 'yellow', mailbox_forward: 'info', alias: 'muted' };

function sortAliases(list: AliasInfo[]): AliasInfo[] {
  return [...list].sort((a, b) => (a.kind === 'catch_all' ? -1 : b.kind === 'catch_all' ? 1 : a.alias.localeCompare(b.alias)));
}

async function aliasesPage(ctx: Ctx, domain: string, status = 200, error: FormError | null = null, values: Record<string, string> = {}): Promise<void> {
  const who = adminWho(ctx);
  const title = ctx.t('aliases.title');
  let state: WorkerState;
  let list: AliasInfo[];
  let boxes: MailboxInfo[];
  try {
    [state, list, boxes] = await Promise.all([
      workerState(ctx),
      ctx.deps.worker.call('aliases.list', who.actor, { domain }, ctx.reqId),
      // every visible mailbox: a target in another domain can be redirected too
      ctx.deps.worker.call('mailboxes.list', who.actor, {}, ctx.reqId),
    ]);
  } catch (err) {
    return sendLoadFailure(ctx, err, domain, 'aliases', title);
  }
  const writable = !state.readOnly;
  const csrf = writable ? ctx.csrfToken() : '';
  const base = domainBase(domain);
  const redirectOf = new Map(
    boxes.map((m) => [m.address, m.redirectedTo !== undefined ? m.redirectedTo : m.domain === domain ? mb.redirectedOf(m, list) : null] as const),
  );
  const domainBoxes = boxes.filter((m) => m.domain === domain).map((m) => m.address).sort();
  const catchAll = mb.catchAllOf(list);
  const rows = sortAliases(list).map((a) => {
    const editable = writable && al.mayEditAlias(who, a.alias);
    const targets = a.targets.map((target) => {
      const onward = target === a.alias ? null : (redirectOf.get(target) ?? null);
      return html`<li><span class="mono">${target}</span>
  ${a.danglingTargets.includes(target) ? html`<span class="badge badge-red" data-testid="dangling-${a.alias}-${target}">${ctx.t('aliases.dangling')}</span>` : ''}
  ${onward ? html`<span class="badge badge-info" data-testid="target-redirected-${a.alias}-${target}">${ctx.t('aliases.target_redirected', { targets: onward.join(', ') })}</span>` : ''}
  ${
    editable
      ? html`<form method="post" action="${base}/aliases/remove" class="inline-form" data-testid="alias-remove-form-${a.alias}-${target}">${csrfField(csrf)}<input type="hidden" name="alias" value="${a.alias}"><input type="hidden" name="target" value="${target}"><button class="link-button small" type="submit" data-testid="alias-remove-${a.alias}-${target}">${ctx.t('aliases.remove')}</button></form>`
      : ''
  }
</li>`;
    });
    return html`<li class="row" data-testid="alias-row-${a.alias}">
  <div class="row-main">
    <div class="row-title"><span class="mono">${a.alias}</span> <span class="badge badge-${KIND_TONE[a.kind]}" data-testid="alias-kind-${a.kind}-${a.alias}">${ctx.t(`aliases.kind.${a.kind}`)}</span></div>
    ${
      a.loginPasswordOf
        ? html`<p class="small field-error" role="alert" data-testid="alias-login-foreign-password">${ctx.t('aliases.login_foreign', { alias: a.alias, other: a.loginPasswordOf, target: a.targets[0] ?? '' })}</p>`
        : ''
    }
    ${a.kind === 'mailbox_forward' && a.keepsLocalCopy === false ? html`<p class="hint" data-testid="forward-no-copy-${a.alias}">${ctx.t('aliases.nocopy')}</p>` : ''}
    <ul class="targets" aria-label="${ctx.t('aliases.targets')}">${targets}</ul>
  </div>
</li>`;
  });
  const add = writable
    ? html`<section class="panel" data-testid="alias-add-panel">
  <h2>${ctx.t('aliases.add.title')}</h2>
  <form method="post" action="${base}/aliases/add" class="form" data-testid="alias-add-form">
    ${csrfField(csrf)}
    ${formErrors(ctx, error, 'alias')}
    <div class="field">
      <label for="alias-local">${ctx.t('aliases.add.local')}</label>
      <div class="addr"><input type="text" id="alias-local" name="local" required maxlength="64" autocapitalize="none" autocomplete="off" spellcheck="false" value="${values.local ?? ''}" aria-invalid="${invalid(error, 'alias', 'local')}" data-testid="alias-local"><span>@${domain}</span></div>
      <p class="hint">${ctx.t('aliases.add.local.hint')}</p>
    </div>
    <div class="field">
      <label for="alias-target">${ctx.t('aliases.add.target')}</label>
      <input type="email" id="alias-target" name="target" required maxlength="254" autocapitalize="none" autocomplete="off" spellcheck="false" inputmode="email" value="${values.target ?? ''}" aria-invalid="${invalid(error, 'alias', 'target')}" data-testid="alias-target">
      <p class="hint">${ctx.t('aliases.add.target.hint')}</p>
    </div>
    <div class="actions"><button class="button" type="submit" data-testid="alias-add-submit">${ctx.t('aliases.add.submit')}</button></div>
  </form>
</section>
${
  who.role === 'server_admin'
    ? html`<section class="panel" data-testid="catchall-panel">
  <h2>${ctx.t('catchall.add.title')}</h2>
  <p>${ctx.t('catchall.add.warn', { domain })}</p>
  ${catchAllEffect(ctx, catchAll, mb.sendOnlyUnder(domainBoxes, list, catchAll))}
  <form method="post" action="${base}/aliases/add" class="form" data-testid="catchall-form">
    ${csrfField(csrf)}
    <input type="hidden" name="catch_all" value="on">
    ${formErrors(ctx, error, 'catchall')}
    <div class="field">
      <label for="catchall-target">${ctx.t('aliases.add.target')}</label>
      <input type="email" id="catchall-target" name="target" required maxlength="254" autocapitalize="none" autocomplete="off" spellcheck="false" inputmode="email" data-testid="catchall-target">
    </div>
    <div class="actions"><button class="button secondary" type="submit" data-testid="catchall-submit">${ctx.t('catchall.add.submit')}</button></div>
  </form>
</section>`
    : ''
}`
    : '';
  const body = html`${domainHead(ctx, domain, 'aliases', title)}
${stateBanner(ctx, state)}
${flashHtml(ctx, takeFlash(ctx))}
${catchAllBanner(ctx, domain, catchAll, catchAll ? mb.sendOnlyUnder(domainBoxes, list, catchAll) : [])}
<p class="hint" data-testid="aliases-login-note">${ctx.t('aliases.login_note')}</p>
${rows.length ? html`<ul class="rows" data-testid="alias-list">${rows}</ul>` : html`<p class="muted" data-testid="aliases-empty">${ctx.t('aliases.empty')}</p>`}
${add}`;
  sendPage(ctx, status, `${title} · ${domain}`, body);
}

async function aliasesGet(ctx: Ctx): Promise<void> {
  await aliasesPage(ctx, requireDomain(ctx));
}

async function aliasAddPost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  const catchAll = ctx.field('catch_all') === 'on';
  const input = { local: ctx.field('local'), catchAll, target: ctx.field('target') };
  try {
    const r = await al.addAliasTarget(flowDeps(ctx), adminWho(ctx), domain, input);
    setFlash(ctx, { tone: 'ok', key: 'flash.alias_added', vars: { alias: r.alias, target: input.target.trim().toLowerCase() }, testid: 'flash-alias-added' });
    ctx.res.redirect(303, `${domainBase(domain)}/aliases`);
  } catch (err) {
    const f = formFailure(err, catchAll ? 'catchall' : 'alias');
    await aliasesPage(ctx, domain, f.status, f.error, catchAll ? {} : { local: input.local, target: input.target });
  }
}

async function aliasRemovePost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  const alias = ctx.field('alias');
  const target = ctx.field('target');
  try {
    const left = await al.removeAliasTarget(flowDeps(ctx), adminWho(ctx), domain, alias, target);
    setFlash(ctx, {
      tone: 'ok',
      key: left ? 'flash.alias_target_removed' : 'flash.alias_removed',
      vars: { alias: alias.trim().toLowerCase(), target: target.trim().toLowerCase() },
      testid: 'flash-alias-removed',
    });
    ctx.res.redirect(303, `${domainBase(domain)}/aliases`);
  } catch (err) {
    const f = formFailure(err, 'alias');
    await aliasesPage(ctx, domain, f.status, f.error);
  }
}

/* ------------------------------------------------------------------ trash */

async function trashPage(ctx: Ctx, domain: string, status = 200, error: FormError | null = null): Promise<void> {
  const who = adminWho(ctx);
  const title = ctx.t('trash.title');
  let state: WorkerState;
  let items: TrashItem[];
  try {
    [state, items] = await Promise.all([workerState(ctx), ctx.deps.worker.call('trash.list', who.actor, { domain }, ctx.reqId)]);
  } catch (err) {
    return sendLoadFailure(ctx, err, domain, 'trash', title);
  }
  const mayRestore = who.role === 'server_admin' && !state.readOnly;
  const base = domainBase(domain);
  const rows = [...items]
    .sort((a, b) => b.deletedAt.localeCompare(a.deletedAt))
    .map(
      (item) => html`<li class="row" data-testid="trash-row-${item.address}">
  <div class="row-main">
    <div class="row-title">${item.address}</div>
    <div class="row-meta">
      <span>${ctx.t('trash.deleted', { when: formatDateTime(ctx.lang, item.deletedAt, ctx.deps.config.timeZone) })}</span>
      <span data-testid="trash-purge-${item.address}">${ctx.t('trash.purge', { when: formatDate(ctx.lang, item.purgeAt, ctx.deps.config.timeZone) })}</span>
      <span>${formatBytes(ctx.lang, item.sizeBytes)}</span>
    </div>
  </div>
  ${
    mayRestore
      ? html`<details class="row-detail" ${error?.form === `restore-${item.id}` ? 'open' : ''}>
    <summary data-testid="restore-open-${item.id}">${ctx.t('trash.restore')}</summary>
    <form method="post" action="${base}/trash/${seg(item.id)}/restore" class="form" data-testid="restore-form-${item.id}">
      ${csrfField(ctx.csrfToken())}
      ${formErrors(ctx, error, `restore-${item.id}`)}
      ${modeChoice(ctx, `r-${item.id}-`, 'link')}
      ${passwordFields(ctx.t, passwordErrorOf(error, `restore-${item.id}`), { idPrefix: `r-${item.id}-`, required: false })}
      <p class="hint">${ctx.t('trash.restore.hint')}</p>
      <div class="actions"><button class="button" type="submit" data-testid="restore-submit-${item.id}">${ctx.t('trash.restore.submit')}</button></div>
    </form>
  </details>`
      : ''
  }
</li>`,
    );
  const lead = state.trashDays === null ? ctx.t('trash.lead.unknown') : ctx.t('trash.lead', { days: state.trashDays });
  const body = html`${domainHead(ctx, domain, 'trash', title, lead)}
${stateBanner(ctx, state)}
${flashHtml(ctx, takeFlash(ctx))}
${error && !error.form.startsWith('restore-') ? formErrors(ctx, error, error.form) : ''}
${rows.length ? html`<ul class="rows" data-testid="trash-list">${rows}</ul>` : html`<p class="muted" data-testid="trash-empty">${ctx.t('trash.empty')}</p>`}
${who.role === 'domain_admin' && rows.length ? html`<p class="hint" data-testid="trash-ask">${ctx.t('trash.ask')}</p>` : ''}`;
  sendPage(ctx, status, `${title} · ${domain}`, body);
}

async function trashGet(ctx: Ctx): Promise<void> {
  await trashPage(ctx, requireDomain(ctx));
}

async function restorePost(ctx: Ctx): Promise<void> {
  const domain = requireDomain(ctx);
  const id = ctx.param('id');
  if (!isValidTrashId(id)) throw new HttpError(404, 'error.404.generic');
  const mode: mb.CreateMode = ctx.field('mode') === 'password' ? 'password' : 'link';
  try {
    const r = await mb.restoreMailbox(flowDeps(ctx), adminWho(ctx), domain, id, mode, ctx.field('password'), ctx.field('password2'));
    if (r.token) return shownLinkPage(ctx, domain, r.info.address, r.token, null, 201, 'restored');
    setFlash(ctx, { tone: 'ok', key: 'flash.restored', vars: { address: r.info.address }, testid: 'flash-restored' });
    ctx.res.redirect(303, mailboxPath(domain, r.info.address));
  } catch (err) {
    const f = formFailure(err, err instanceof FlowError && err.code === 'not_found' ? 'trash' : `restore-${id}`);
    await trashPage(ctx, domain, f.status, f.error);
  }
}

/* ------------------------------------------------------------------ routes */

const M = '/admin/domains/:domain/mailboxes';
const ONE = `${M}/:address`;

export const adminMailboxRoutes: RouteSpec[] = [
  { method: 'GET', path: M, role: 'domain_admin', handler: listGet },
  { method: 'POST', path: M, role: 'domain_admin', handler: createPost },
  { method: 'GET', path: ONE, role: 'domain_admin', handler: detailGet },
  { method: 'POST', path: `${ONE}/password`, role: 'domain_admin', handler: passwordPost },
  { method: 'POST', path: `${ONE}/link`, role: 'domain_admin', handler: linkPost },
  { method: 'POST', path: `${ONE}/recovery`, role: 'domain_admin', handler: recoveryPost },
  { method: 'POST', path: `${ONE}/quota`, role: 'domain_admin', handler: quotaAction(false) },
  { method: 'POST', path: `${ONE}/quota/remove`, role: 'domain_admin', handler: quotaAction(true) },
  { method: 'POST', path: `${ONE}/receive`, role: 'domain_admin', handler: receivePost },
  { method: 'GET', path: `${ONE}/send-only`, role: 'domain_admin', handler: sendOnlyGet },
  { method: 'POST', path: `${ONE}/send-only`, role: 'domain_admin', handler: sendOnlyPost },
  { method: 'GET', path: `${ONE}/deactivate`, role: 'domain_admin', handler: confirmGet('deactivate') },
  { method: 'POST', path: `${ONE}/deactivate`, role: 'domain_admin', handler: deactivatePost },
  { method: 'POST', path: `${ONE}/reactivate`, role: 'domain_admin', handler: reactivatePost },
  { method: 'GET', path: `${ONE}/delete`, role: 'domain_admin', handler: confirmGet('delete') },
  { method: 'POST', path: `${ONE}/delete`, role: 'domain_admin', handler: deletePost },
  { method: 'GET', path: '/admin/domains/:domain/aliases', role: 'domain_admin', handler: aliasesGet },
  { method: 'POST', path: '/admin/domains/:domain/aliases/add', role: 'domain_admin', handler: aliasAddPost },
  { method: 'POST', path: '/admin/domains/:domain/aliases/remove', role: 'domain_admin', handler: aliasRemovePost },
  { method: 'GET', path: '/admin/domains/:domain/trash', role: 'domain_admin', handler: trashGet },
  { method: 'POST', path: '/admin/domains/:domain/trash/:id/restore', role: 'server_admin', handler: restorePost },
];
