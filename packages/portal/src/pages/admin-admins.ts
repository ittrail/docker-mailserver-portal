/**
 * Admins and the audit trail, server admins only.
 */
import { isValidDomain, normalize } from '@mailadmin/contract';
import type { Ctx, RouteSpec } from '../http/routes.js';
import { html, type SafeHtml } from '../views/html.js';
import { csrfField } from '../views/common.js';
import { passwordFields, type PasswordError } from '../views/forms.js';
import { sendPage } from './render.js';
import { flashHtml, setFlash, takeFlash } from '../http/flash.js';
import { HttpError, workerErrorKey, workerErrorStatus } from '../http/errors.js';
import { WorkerCallError } from '../worker/client.js';
import { formatDateTime, formatNumber, isCalendarDay, startOfDayInZone } from '../i18n/format.js';
import { FlowError } from '../flows/common.js';
import {
  addDomainAdminFlow,
  addServerAdminFlow,
  adminsView,
  grantMailboxSignin,
  hasRole,
  removeDomainAdminFlow,
  removeServerAdminFlow,
  revokeMailboxSignin,
  type AdminsView,
  type ReleaseState,
} from '../flows/admins.js';
import { auditActions, listAudit, type AuditFilter, type AuditRow } from '../db/audit.js';
import { auditActionName, describeAudit } from './audit-text.js';
import { adminWho, flowDeps } from './admin-common.js';

interface FormError {
  form: 'server' | 'domain' | 'remove';
  code: string;
}

const ERROR_KEYS: Record<string, string> = {
  email: 'admins.error.email',
  exists: 'admins.error.exists',
  last: 'admins.error.last',
  not_found: 'admins.error.not_found',
  domain: 'form.error.domain',
  domain_unknown: 'admins.error.domain_unknown',
};

function errorHtml(ctx: Ctx, e: FormError | null, form: FormError['form']): SafeHtml {
  if (!e || e.form !== form) return html``;
  if (e.code.startsWith('worker-')) {
    const code = e.code.slice('worker-'.length) as Parameters<typeof workerErrorKey>[0];
    return html`<p class="field-error" role="alert" data-testid="worker-error-${code}">${ctx.t(workerErrorKey(code))}</p>`;
  }
  return html`<p class="field-error" role="alert" data-testid="admins-error-${e.code}">${ctx.t(ERROR_KEYS[e.code] ?? 'form.error.generic')}</p>`;
}

function failure(err: unknown, form: FormError['form']): { status: number; error: FormError } {
  if (err instanceof FlowError) return { status: err.status, error: { form, code: err.code } };
  if (err instanceof WorkerCallError) {
    if (err.code === 'FORBIDDEN_SCOPE') throw new HttpError(403, 'error.403.text');
    return { status: workerErrorStatus(err.code), error: { form, code: `worker-${err.code}` } };
  }
  throw err;
}

/* ------------------------------------------------------------------ the mailbox-password sign-in */

const RELEASE_TONE: Record<ReleaseState, string> = { released: 'green', not_released: 'muted', stale: 'yellow', bootstrap: 'info', no_mailbox: 'muted', no_role: 'muted' };

/**
 * Who may sign in with the mailbox password, per admin address, while the switch is on.
 * While it is off: the stored releases only, to be taken back, since each
 * still blocks "forgot password" and the recovery address.
 */
function releaseSection(ctx: Ctx, releases: NonNullable<AdminsView['releases']>, csrf: string): SafeHtml {
  const when = (at: string) => formatDateTime(ctx.lang, at, ctx.deps.config.timeZone);
  const { switchOn, rows } = releases;
  return html`<section class="panel" data-testid="mailbox-signin">
  <h2>${ctx.t('msignin.title')}</h2>
  ${switchOn ? html`<p class="hint">${ctx.t('msignin.hint')}</p>` : html`<p class="hint" data-testid="mailbox-signin-off">${ctx.t('msignin.off')}</p>`}
  <ul class="rows">${rows.map(
    (r) => html`<li class="row" data-testid="mailbox-signin-row-${r.email}"><div class="row-main"><div class="row-title mono">${r.email}</div><div class="row-meta"><span class="badge badge-${RELEASE_TONE[r.state]}" data-state="${r.state}" data-testid="mailbox-signin-state-${r.email}">${ctx.t(`msignin.state.${r.state}`)}</span>${
      r.grant && r.state !== 'bootstrap' ? html` <span>${ctx.t('msignin.granted', { when: when(r.grant.grantedAt), by: r.grant.grantedBy })}</span>` : ''
    }</div></div><div class="row-actions">${
      switchOn && (r.state === 'not_released' || r.state === 'stale')
        ? html`<a class="button small secondary" href="/admin/admins/mailbox-signin?email=${encodeURIComponent(r.email)}" data-testid="mailbox-signin-grant-${r.email}">${ctx.t(r.state === 'stale' ? 'msignin.grant.again' : 'msignin.grant')}</a>`
        : ''
    }${
      r.grant && r.state !== 'bootstrap'
        ? html`<form method="post" action="/admin/admins/mailbox-signin/remove" class="inline-form" data-testid="mailbox-signin-remove-${r.email}">${csrfField(csrf)}<input type="hidden" name="email" value="${r.email}"><button class="link-button small" type="submit" data-testid="mailbox-signin-remove-${r.email}-submit">${ctx.t('msignin.remove')}</button></form>`
        : ''
    }</div></li>`,
  )}</ul>
</section>`;
}

interface GrantProblem {
  status: number;
  code: string;
  password: PasswordError | null;
  mode: string;
}

const GRANT_ERRORS: Record<string, string> = {
  email: 'admins.error.email',
  mode: 'msignin.error.mode',
  no_role: 'msignin.error.no_role',
  no_mailbox: 'msignin.error.no_mailbox',
  deactivated: 'msignin.error.deactivated',
  bootstrap: 'msignin.error.bootstrap',
};
const PASSWORD_REASONS = new Set(['shape', 'is_address', 'common', 'mismatch']);

/** The dialog of a release: what it means, and one choice: a new password now (default) or keep the present one. */
function grantDialog(ctx: Ctx, email: string, problem: GrantProblem | null): void {
  const title = ctx.t('msignin.dialog.title');
  const mode = problem?.mode === 'keep' ? 'keep' : 'new';
  const error = problem
    ? problem.code.startsWith('worker-')
      ? html`<p class="field-error" role="alert" data-testid="worker-error-${problem.code.slice('worker-'.length)}">${ctx.t(workerErrorKey(problem.code.slice('worker-'.length) as Parameters<typeof workerErrorKey>[0]))}</p>`
      : problem.password
        ? html``
        : html`<p class="field-error" role="alert" data-testid="mailbox-signin-error-${problem.code}">${ctx.t(GRANT_ERRORS[problem.code] ?? 'form.error.generic')}</p>`
    : html``;
  const body = html`<div class="page-head"><h1>${title}</h1><p class="lead mono">${email}</p></div>
<section class="panel" data-testid="mailbox-signin-dialog">
  <p>${ctx.t('msignin.dialog.means', { email })}</p>
  <ul>
    <li>${ctx.t('msignin.dialog.cleanup')}</li>
    <li>${ctx.t('msignin.dialog.noforgot')}</li>
    <li>${ctx.t('msignin.dialog.roles')}</li>
  </ul>
  <form method="post" action="/admin/admins/mailbox-signin" class="form" data-testid="mailbox-signin-form">
    ${csrfField(ctx.csrfToken())}
    <input type="hidden" name="email" value="${email}">
    ${error}
    <fieldset>
      <legend>${ctx.t('msignin.mode')}</legend>
      <label class="check" for="msignin-new"><input type="radio" id="msignin-new" name="mode" value="new" ${mode === 'new' ? 'checked' : ''} data-testid="mailbox-signin-mode-new"><span>${ctx.t('msignin.mode.new')}</span></label>
      ${passwordFields(ctx.t, problem?.password ?? null, { required: false, idPrefix: 'msignin-' })}
      <label class="check" for="msignin-keep"><input type="radio" id="msignin-keep" name="mode" value="keep" ${mode === 'keep' ? 'checked' : ''} data-testid="mailbox-signin-mode-keep"><span>${ctx.t('msignin.mode.keep')}</span></label>
    </fieldset>
    <div class="actions"><button class="button" type="submit" data-testid="mailbox-signin-submit">${ctx.t('msignin.submit')}</button><a href="/admin/admins" data-testid="mailbox-signin-cancel">${ctx.t('msignin.cancel')}</a></div>
  </form>
</section>`;
  sendPage(ctx, problem?.status ?? 200, title, body);
}

/** Releasing exists only while ADMIN_MAILBOX_SIGNIN is on; taking back also while it is off. */
function requireSwitch(ctx: Ctx): void {
  if (!ctx.deps.config.adminMailboxSignin) throw new HttpError(404, 'error.404.generic');
}

async function grantGet(ctx: Ctx): Promise<void> {
  requireSwitch(ctx);
  const email = normalize(ctx.query('email'));
  if (!hasRole(flowDeps(ctx), email)) throw new HttpError(404, 'error.404.generic');
  grantDialog(ctx, email, null);
}

async function grantPost(ctx: Ctx): Promise<void> {
  requireSwitch(ctx);
  const email = normalize(ctx.field('email'));
  const mode = ctx.field('mode');
  try {
    await grantMailboxSignin(flowDeps(ctx), adminWho(ctx), email, mode, ctx.field('password'), ctx.field('password2'));
    setFlash(ctx, { tone: 'ok', key: 'flash.msignin_granted', vars: { email }, testid: 'flash-mailbox-signin-granted' });
    ctx.res.redirect(303, '/admin/admins');
  } catch (err) {
    if (err instanceof FlowError) {
      const password = err.field === 'password' && PASSWORD_REASONS.has(err.code) ? (err.code as PasswordError) : null;
      return grantDialog(ctx, email, { status: err.status, code: err.code, password, mode });
    }
    if (err instanceof WorkerCallError) {
      if (err.code === 'FORBIDDEN_SCOPE') throw new HttpError(403, 'error.403.text');
      return grantDialog(ctx, email, { status: workerErrorStatus(err.code), code: `worker-${err.code}`, password: null, mode });
    }
    throw err;
  }
}

const grantRemove = adminPost('remove', async (ctx) => {
  const email = await revokeMailboxSignin(flowDeps(ctx), adminWho(ctx), ctx.field('email'));
  return { key: 'flash.msignin_revoked', vars: { email }, testid: 'flash-mailbox-signin-revoked' };
});

/* ------------------------------------------------------------------ admins */

async function adminsPage(ctx: Ctx, status = 200, error: FormError | null = null, values: Record<string, string> = {}): Promise<void> {
  const who = adminWho(ctx);
  const title = ctx.t('admins.title');
  let view: AdminsView;
  try {
    view = await adminsView(flowDeps(ctx), who);
  } catch (err) {
    if (!(err instanceof WorkerCallError) || err.code === 'FORBIDDEN_SCOPE') throw err;
    sendPage(ctx, workerErrorStatus(err.code), title, html`<div class="page-head"><h1>${title}</h1></div><div class="banner banner-warn" role="alert" data-testid="worker-error-${err.code}"><p>${ctx.t(workerErrorKey(err.code))}</p></div>`);
    return;
  }
  const csrf = ctx.csrfToken();
  const added = (at: string, by: string) => ctx.t('admins.added', { when: formatDateTime(ctx.lang, at, ctx.deps.config.timeZone), by });
  const removeForm = (action: string, testid: string, fields: Record<string, string>) =>
    html`<form method="post" action="${action}" class="inline-form" data-testid="${testid}">${csrfField(csrf)}${Object.entries(fields).map(
      ([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`,
    )}<button class="link-button small" type="submit" data-testid="${testid}-submit">${ctx.t('admins.remove')}</button></form>`;
  const inviteBox = (id: string, testid: string) =>
    html`<label class="check" for="${id}"><input type="checkbox" id="${id}" name="invite" value="on" ${values.invite === 'on' ? 'checked' : ''} data-testid="${testid}"><span>${ctx.t('admins.invite')}</span></label>`;

  const server = html`<section class="panel" data-testid="server-admins">
  <h2>${ctx.t('admins.server.title')}</h2>
  <p class="hint">${ctx.t('admins.server.hint')}</p>
  ${errorHtml(ctx, error, 'remove')}
  <ul class="rows">${view.server.map(
    (s) => html`<li class="row" data-testid="server-admin-row-${s.email}"><div class="row-main"><div class="row-title mono">${s.email}</div><div class="row-meta">${added(s.addedAt, s.addedBy)}</div></div>${
      view.server.length > 1 ? html`<div class="row-actions">${removeForm('/admin/admins/server/remove', `server-admin-remove-${s.email}`, { email: s.email })}</div>` : ''
    }</li>`,
  )}</ul>
  <form method="post" action="/admin/admins/server" class="form" data-testid="server-admin-add-form">
    <h3>${ctx.t('admins.server.add')}</h3>
    ${csrfField(csrf)}
    ${errorHtml(ctx, error, 'server')}
    <div class="field">
      <label for="server-email">${ctx.t('admins.email')}</label>
      <input type="email" id="server-email" name="email" required maxlength="254" autocomplete="off" autocapitalize="none" spellcheck="false" inputmode="email" value="${error?.form === 'server' ? (values.email ?? '') : ''}" data-testid="server-admin-email">
    </div>
    ${inviteBox('server-invite', 'server-admin-invite')}
    <div class="actions"><button class="button" type="submit" data-testid="server-admin-add-submit">${ctx.t('admins.server.add.submit')}</button></div>
  </form>
</section>`;

  const domains = html`<section class="panel" data-testid="domain-admins">
  <h2>${ctx.t('admins.domain.title')}</h2>
  ${
    view.byDomain.length
      ? view.byDomain.map(
          (g) => html`<h3 class="mono" data-testid="domain-admin-group-${g.domain}">${g.domain}</h3>
  <ul class="rows">${g.admins.map(
    (x) => html`<li class="row" data-testid="domain-admin-row-${g.domain}-${x.email}"><div class="row-main"><div class="row-title mono">${x.email}</div><div class="row-meta">${added(x.addedAt, x.addedBy)}</div></div><div class="row-actions">${removeForm(
      '/admin/admins/domain/remove',
      `domain-admin-remove-${g.domain}-${x.email}`,
      { email: x.email, domain: g.domain },
    )}</div></li>`,
  )}</ul>`,
        )
      : html`<p class="muted" data-testid="domain-admins-empty">${ctx.t('admins.domain.none')}</p>`
  }
  <form method="post" action="/admin/admins/domain" class="form" data-testid="domain-admin-add-form">
    <h3>${ctx.t('admins.domain.add')}</h3>
    ${csrfField(csrf)}
    ${errorHtml(ctx, error, 'domain')}
    <div class="field">
      <label for="domain-email">${ctx.t('admins.email')}</label>
      <input type="email" id="domain-email" name="email" required maxlength="254" autocomplete="off" autocapitalize="none" spellcheck="false" inputmode="email" value="${error?.form === 'domain' ? (values.email ?? '') : ''}" data-testid="domain-admin-email">
    </div>
    <div class="field">
      <label for="domain-domain">${ctx.t('admins.domain.field')}</label>
      <select id="domain-domain" name="domain" required data-testid="domain-admin-domain">${view.domains.map(
        (d) => html`<option value="${d}" ${values.domain === d ? 'selected' : ''}>${d}</option>`,
      )}</select>
    </div>
    ${inviteBox('domain-invite', 'domain-admin-invite')}
    <div class="actions"><button class="button" type="submit" data-testid="domain-admin-add-submit">${ctx.t('admins.domain.add.submit')}</button></div>
  </form>
</section>`;

  const body = html`<div class="page-head"><h1>${title}</h1><p class="lead">${ctx.t('admins.lead')}</p></div>
${flashHtml(ctx, takeFlash(ctx))}
${ctx.deps.config.adminSignin !== 'off' ? html`<p class="hint" data-testid="admins-mfa">${ctx.t('admins.mfa')}</p>` : ''}
${server}
${domains}
${view.releases ? releaseSection(ctx, view.releases, csrf) : ''}`;
  sendPage(ctx, status, title, body);
}

async function adminsGet(ctx: Ctx): Promise<void> {
  await adminsPage(ctx);
}

function adminPost(form: FormError['form'], run: (ctx: Ctx) => Promise<{ key: string; vars: Record<string, string>; testid: string }>): RouteSpec['handler'] {
  return async (ctx) => {
    try {
      const done = await run(ctx);
      setFlash(ctx, { tone: 'ok', key: done.key, vars: done.vars, testid: done.testid });
      ctx.res.redirect(303, '/admin/admins');
    } catch (err) {
      const f = failure(err, form);
      await adminsPage(ctx, f.status, f.error, { email: ctx.field('email'), domain: ctx.field('domain'), invite: ctx.field('invite') });
    }
  };
}

/** The flash after a role change; since 0.3.0 it also says when a release went with it. */
const addedKey = (r: { invited: boolean; releaseRemoved: boolean }) =>
  `flash.admin_added${r.invited ? '_invited' : ''}${r.releaseRemoved ? '_release_removed' : ''}`;
const removedKey = (r: { releaseRemoved: boolean }) => (r.releaseRemoved ? 'flash.admin_removed_release_removed' : 'flash.admin_removed');

const serverAdd = adminPost('server', async (ctx) => {
  const r = await addServerAdminFlow(flowDeps(ctx), adminWho(ctx), ctx.field('email'), ctx.field('invite') === 'on');
  return { key: addedKey(r), vars: { email: r.email, role: ctx.t('role.server_admin') }, testid: 'flash-admin-added' };
});

const serverRemove = adminPost('remove', async (ctx) => {
  const email = normalize(ctx.field('email'));
  const r = await removeServerAdminFlow(flowDeps(ctx), adminWho(ctx), email);
  return { key: removedKey(r), vars: { email, role: ctx.t('role.server_admin') }, testid: 'flash-admin-removed' };
});

const domainAdd = adminPost('domain', async (ctx) => {
  const r = await addDomainAdminFlow(flowDeps(ctx), adminWho(ctx), ctx.field('email'), ctx.field('domain'), ctx.field('invite') === 'on');
  return { key: addedKey(r), vars: { email: r.email, role: `${ctx.t('role.domain_admin')} ${r.domain}` }, testid: 'flash-admin-added' };
});

const domainRemove = adminPost('remove', async (ctx) => {
  const email = normalize(ctx.field('email'));
  const domain = normalize(ctx.field('domain'));
  const r = await removeDomainAdminFlow(flowDeps(ctx), adminWho(ctx), email, domain);
  return { key: removedKey(r), vars: { email, role: `${ctx.t('role.domain_admin')} ${domain}` }, testid: 'flash-admin-removed' };
});

/* ------------------------------------------------------------------ audit */

const AUDIT_PAGE_SIZE = 50;
const ACTOR = /^[a-z0-9._%+@-]{1,254}$/;
/** An action code: lower-case words with digits (`fail2ban.unban`), joined by dots. */
const ACTION = /^[a-z][a-z0-9_]{0,31}(\.[a-z0-9_]{1,32}){0,3}$/;
/** Roles with a name; `none` (and an empty role) shows nothing: there was no role to name. */
const ROLES = new Set(['server_admin', 'domain_admin', 'mailbox', 'anonymous', 'system']);
const OUTCOMES = new Set(['ok', 'refused', 'failed', 'error', 'not_sent', 'unknown']);
const OUTCOME_TONE: Record<string, string> = { ok: 'green', refused: 'yellow', failed: 'red', error: 'red', not_sent: 'muted', unknown: 'yellow' };

type AuditKey = 'from' | 'to' | 'actor' | 'domain' | 'action';
const AUDIT_KEYS: AuditKey[] = ['from', 'to', 'actor', 'domain', 'action'];

function parseAuditQuery(ctx: Ctx): { values: Partial<Record<AuditKey, string>>; filter: AuditFilter; errors: AuditKey[]; page: number } {
  const values: Partial<Record<AuditKey, string>> = {};
  const errors: AuditKey[] = [];
  const filter: AuditFilter = {};
  for (const key of AUDIT_KEYS) {
    const v = normalize(ctx.query(key));
    if (v === '') continue;
    values[key] = v;
    const ok =
      key === 'from' || key === 'to' ? isCalendarDay(v) : key === 'actor' ? ACTOR.test(v) : key === 'domain' ? isValidDomain(v) : ACTION.test(v);
    if (!ok) {
      errors.push(key);
      continue;
    }
    if (key === 'from') filter.from = startOfDayInZone(v, ctx.deps.config.timeZone).toISOString();
    else if (key === 'to') filter.to = nextDayStart(v, ctx.deps.config.timeZone);
    else filter[key] = v;
  }
  const p = ctx.query('page');
  const page = /^\d{1,6}$/.test(p) && Number(p) >= 1 ? Number(p) : 1;
  return { values, filter, errors, page };
}

/** The start of the day after `day`, in `timeZone`: "to" includes the whole day. */
function nextDayStart(day: string, timeZone: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return startOfDayInZone(d.toISOString().slice(0, 10), timeZone).toISOString();
}

function auditQueryString(values: Partial<Record<AuditKey, string>>, page: number): string {
  const p = new URLSearchParams();
  for (const k of AUDIT_KEYS) if (values[k]) p.set(k, values[k]!);
  if (page > 1) p.set('page', String(page));
  const s = p.toString();
  return s ? `?${s}` : '';
}

/**
 * One entry: the action by name (its code in the title and in the raw data), the outcome,
 * who, when, the target, and the detail as labelled parts, or as recorded when it cannot
 * be read. No nested list items: tests and tools find a row by its own `li`.
 */
function auditRow(ctx: Ctx, r: AuditRow): SafeHtml {
  const name = auditActionName(ctx.lang, r.action);
  const action =
    name === null
      ? html`<span class="mono" data-testid="audit-action-${r.id}">${r.action}</span>`
      : html`<span title="${r.action}" data-testid="audit-action-${r.id}">${name}</span>`;
  const role = r.role === '' || r.role === 'none' ? '' : html`<span data-testid="audit-role-${r.id}">${ROLES.has(r.role) ? ctx.t(`audit.role.${r.role}`) : r.role}</span>`;
  const parts = describeAudit(ctx.lang, r, ctx.deps.config);
  const detail =
    parts === null
      ? html`<div class="row-meta"><span class="mono muted" data-testid="audit-detail-raw-${r.id}">${r.detail}</span></div>`
      : parts.length
        ? html`<dl class="audit-detail" data-testid="audit-detail-${r.id}">${parts.map(
            (p) => html`<div><dt>${p.label}</dt><dd class="${p.mono ? 'mono' : ''}">${p.value}</dd></div>`,
          )}</dl>`
        : '';
  return html`<li class="row" data-testid="audit-row-${r.id}">
  <div class="row-main">
    <div class="row-title">${action} <span class="badge badge-${OUTCOME_TONE[r.outcome] ?? 'muted'}" data-testid="audit-outcome-${r.outcome}">${
      OUTCOMES.has(r.outcome) ? ctx.t(`audit.outcome.${r.outcome}`) : r.outcome
    }</span></div>
    <div class="row-meta"><span>${formatDateTime(ctx.lang, r.ts, ctx.deps.config.timeZone)}</span><span class="mono">${r.actor || '–'}</span>${role}<span class="mono">${r.ip}</span></div>
    <div class="row-meta"><span>${ctx.t('audit.target')}</span><span class="mono">${r.target || '–'}</span></div>
    ${detail}
    <details class="audit-raw" data-testid="audit-raw-${r.id}"><summary>${ctx.t('audit.raw')}</summary><p class="mono muted"><span>${r.action}</span> <span>${r.outcome}</span>${r.detail ? html` <span>${r.detail}</span>` : ''}</p></details>
  </div>
</li>`;
}

async function auditGet(ctx: Ctx): Promise<void> {
  const title = ctx.t('audit.title');
  const { values, filter, errors, page } = parseAuditQuery(ctx);
  // the codes stay the values; people choose by name, sorted by name
  const actions = auditActions(ctx.deps.db)
    .map((code) => ({ code, label: auditActionName(ctx.lang, code) ?? code }))
    .sort((a, b) => a.label.localeCompare(b.label, ctx.lang));
  const input = (key: AuditKey, type: string) => html`<div class="field">
  <label for="a-${key}">${ctx.t(`audit.filter.${key}`)}</label>
  <input type="${type}" id="a-${key}" name="${key}" value="${values[key] ?? ''}" maxlength="254" autocomplete="off" autocapitalize="none" spellcheck="false" aria-invalid="${errors.includes(key) ? 'true' : 'false'}" data-testid="audit-filter-${key}">
  ${errors.includes(key) ? html`<p class="field-error" data-testid="filter-error-${key}">${ctx.t(`audit.filter.error.${key}`)}</p>` : ''}
</div>`;
  const form = html`<form method="get" action="/admin/audit" class="filters" data-testid="audit-filter-form">
  ${input('from', 'date')}
  ${input('to', 'date')}
  ${input('actor', 'text')}
  ${input('domain', 'text')}
  <div class="field">
    <label for="a-action">${ctx.t('audit.filter.action')}</label>
    <select id="a-action" name="action" data-testid="audit-filter-action">
      <option value="">${ctx.t('audit.filter.action.all')}</option>
      ${actions.map((a) => html`<option value="${a.code}" ${values.action === a.code ? 'selected' : ''}>${a.label}</option>`)}
    </select>
    ${errors.includes('action') ? html`<p class="field-error" data-testid="filter-error-action">${ctx.t('audit.filter.error.action')}</p>` : ''}
  </div>
  <div class="actions"><button class="button secondary" type="submit" data-testid="audit-filter-submit">${ctx.t('f2b.filter.submit')}</button>${
    Object.keys(values).length ? html`<a href="/admin/audit" data-testid="audit-filter-clear">${ctx.t('f2b.filter.clear')}</a>` : ''
  }</div>
</form>`;
  const head = html`<div class="page-head"><h1>${title}</h1><p class="lead">${ctx.t('audit.lead', { days: ctx.deps.config.auditRetentionDays })}</p></div>`;
  if (errors.length) {
    sendPage(ctx, 400, title, html`${head}${form}`);
    return;
  }
  const { total, rows } = listAudit(ctx.deps.db, filter, page, AUDIT_PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(total / AUDIT_PAGE_SIZE));
  const pager =
    pages > 1
      ? html`<nav class="pager" aria-label="${ctx.t('f2b.pages')}" data-testid="pager">${[...new Set([1, page - 1, page, page + 1, pages])]
          .filter((n) => n >= 1 && n <= pages)
          .sort((a, b) => a - b)
          .map((n) =>
            n === page
              ? html`<span class="current" aria-current="page" data-testid="pager-current">${n}</span>`
              : html`<a href="/admin/audit${auditQueryString(values, n) || '?page=1'}" data-testid="pager-page-${n}">${n}</a>`,
          )}<span class="current">${ctx.t('f2b.pageof', { page, pages })}</span></nav>`
      : '';
  const list = rows.length
    ? html`<ul class="rows" data-testid="audit-list">${rows.map(
        (r) => auditRow(ctx, r),
      )}</ul>`
    : html`<p class="muted" data-testid="audit-empty">${ctx.t('audit.empty')}</p>`;
  sendPage(ctx, 200, title, html`${head}${form}<p class="muted" data-testid="audit-total">${ctx.t('audit.total', { n: formatNumber(ctx.lang, total) })}</p>${list}${pager}`);
}

export const adminAdminsRoutes: RouteSpec[] = [
  { method: 'GET', path: '/admin/admins', role: 'server_admin', handler: adminsGet },
  { method: 'POST', path: '/admin/admins/server', role: 'server_admin', handler: serverAdd },
  { method: 'POST', path: '/admin/admins/server/remove', role: 'server_admin', handler: serverRemove },
  { method: 'POST', path: '/admin/admins/domain', role: 'server_admin', handler: domainAdd },
  { method: 'POST', path: '/admin/admins/domain/remove', role: 'server_admin', handler: domainRemove },
  { method: 'GET', path: '/admin/admins/mailbox-signin', role: 'server_admin', handler: grantGet },
  { method: 'POST', path: '/admin/admins/mailbox-signin', role: 'server_admin', handler: grantPost },
  { method: 'POST', path: '/admin/admins/mailbox-signin/remove', role: 'server_admin', handler: grantRemove },
  { method: 'GET', path: '/admin/audit', role: 'server_admin', handler: auditGet },
];
