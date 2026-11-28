/**
 * Fail2ban, server admins only. Stacked rows, no wide table: usable on a
 * phone at 360 px.
 */
import type { BanFilter, BanInfo, BanPage, Fail2banSettings, Fail2banThresholds, JailThresholds, ThresholdKey, UnbanMode } from '@mailadmin/contract';
import type { Ctx, RouteSpec } from '../http/routes.js';
import { html, type SafeHtml } from '../views/html.js';
import { csrfField } from '../views/common.js';
import { sendPage } from './render.js';
import { flashHtml, setFlash, takeFlash } from '../http/flash.js';
import { HttpError, workerErrorKey, workerErrorStatus } from '../http/errors.js';
import { WorkerCallError, type WorkerErrorCode } from '../worker/client.js';
import { formatDateTime, formatDuration, formatList, formatNumber, formatThresholds } from '../i18n/format.js';
import { FlowError } from '../flows/common.js';
import {
  addPermanentIgnore,
  banQueryString,
  DURATION_UNITS,
  durationParts,
  getThresholds,
  ignoresView,
  listBans,
  parseBanQuery,
  removeIgnore,
  resetThresholds,
  saveThresholds,
  unban,
  type BanQuery,
  type IgnoresView,
  type ThresholdField,
  type ThresholdForm,
} from '../flows/fail2ban.js';
import { adminWho, flowDeps, stateBanner, workerState, type WorkerState } from './admin-common.js';

interface FormError {
  form: string;
  code: string;
  ip?: string;
}

const ERROR_KEYS: Record<string, string> = {
  ip: 'f2b.error.ip',
  too_wide: 'f2b.error.too_wide',
  note: 'f2b.error.note',
  note_long: 'f2b.error.note_long',
  mode: 'form.error.generic',
  scope: 'form.error.generic',
};

function failure(err: unknown, form: string, ip?: string): { status: number; error: FormError } {
  if (err instanceof FlowError) return { status: err.status, error: { form, code: err.code, ip } };
  if (err instanceof WorkerCallError) {
    if (err.code === 'FORBIDDEN_SCOPE') throw new HttpError(403, 'error.403.text');
    return { status: workerErrorStatus(err.code), error: { form, code: `worker-${err.code}`, ip } };
  }
  throw err;
}

function errorHtml(ctx: Ctx, e: FormError | null, form: string, ip?: string): SafeHtml {
  if (!e || e.form !== form || (ip !== undefined && e.ip !== ip)) return html``;
  if (e.code.startsWith('worker-')) {
    const code = e.code.slice('worker-'.length);
    return html`<p class="field-error" role="alert" data-testid="worker-error-${code}">${ctx.t(workerErrorKey(code as WorkerErrorCode))}</p>`;
  }
  return html`<p class="field-error" role="alert" data-testid="${form}-error-${e.code}">${ctx.t(ERROR_KEYS[e.code] ?? 'form.error.generic')}</p>`;
}

function rawQuery(ctx: Ctx): Record<string, string> {
  return { ip: ctx.query('ip'), login: ctx.query('login'), domain: ctx.query('domain'), jail: ctx.query('jail'), page: ctx.query('page') };
}

/* ------------------------------------------------------------------ the list */

function filterForm(ctx: Ctx, q: BanFilter, raw: Record<string, string>, errors: Array<keyof BanFilter>): SafeHtml {
  const field = (key: keyof BanFilter, type: string, extra: string) => {
    const bad = errors.includes(key);
    return html`<div class="field">
    <label for="f-${key}">${ctx.t(`f2b.filter.${key}`)}</label>
    <input type="${type}" id="f-${key}" name="${key}" value="${bad ? (raw[key] ?? '') : (q[key] ?? '')}" maxlength="254" autocapitalize="none" autocomplete="off" spellcheck="false" ${extra} aria-invalid="${bad ? 'true' : 'false'}" data-testid="filter-${key}">
    ${bad ? html`<p class="field-error" data-testid="filter-error-${key}">${ctx.t(`f2b.filter.error.${key}`)}</p>` : ''}
  </div>`;
  };
  return html`<form method="get" action="/admin/fail2ban" class="filters" data-testid="ban-filter-form">
  ${field('login', 'text', 'inputmode="email"')}
  ${field('ip', 'text', 'inputmode="decimal"')}
  ${field('domain', 'text', '')}
  ${field('jail', 'text', '')}
  <div class="actions"><button class="button secondary" type="submit" data-testid="filter-submit">${ctx.t('f2b.filter.submit')}</button>${
    Object.keys(q).length ? html`<a href="/admin/fail2ban" data-testid="filter-clear">${ctx.t('f2b.filter.clear')}</a>` : ''
  }</div>
</form>`;
}

function banRow(ctx: Ctx, b: BanInfo, csrf: string | null, back: string, error: FormError | null): SafeHtml {
  const mode = error?.form === 'unban' && error.ip === b.ip ? 'permanent' : 'once';
  return html`<li class="row" data-testid="ban-${b.ip}">
  <div class="row-main">
    <div class="row-title mono">${b.ip}</div>
    <ul class="targets">${b.jails.map(
      (j) => html`<li data-testid="ban-jail-${b.ip}-${j.jail}"><span class="badge badge-red">${j.jail}</span><span class="small">${ctx.t('f2b.since', { when: formatDateTime(ctx.lang, j.bannedAt, ctx.deps.config.timeZone) })}</span><span class="small muted">${
        j.expiresAt ? ctx.t('f2b.until', { when: formatDateTime(ctx.lang, j.expiresAt, ctx.deps.config.timeZone) }) : ctx.t('f2b.forever')
      }</span></li>`,
    )}</ul>
    <div class="row-meta"><span>${ctx.t('f2b.failures', { n: formatNumber(ctx.lang, b.failures) })}</span></div>
    ${b.logins.length ? html`<div class="ban-logins small" data-testid="ban-logins-${b.ip}"><span class="muted">${ctx.t('f2b.logins')}</span> ${b.logins.map((l) => html`<span class="mono">${l}</span>`)}</div>` : ''}
    ${
      b.matches.length
        ? html`<details><summary data-testid="ban-lines-open-${b.ip}">${ctx.t('f2b.lines', { n: b.matches.length })}</summary><ul class="loglines">${b.matches.map((m) => html`<li>${m}</li>`)}</ul></details>`
        : ''
    }
    ${
      csrf
        ? html`<details class="row-detail" ${error?.form === 'unban' && error.ip === b.ip ? 'open' : ''}>
      <summary data-testid="unban-open-${b.ip}">${ctx.t('f2b.unban')}</summary>
      <form method="post" action="/admin/fail2ban/unban" class="form" data-testid="unban-form-${b.ip}">
        ${csrfField(csrf)}
        <input type="hidden" name="ip" value="${b.ip}">
        <input type="hidden" name="q" value="${back}">
        ${errorHtml(ctx, error, 'unban', b.ip)}
        <fieldset>
          <legend>${ctx.t('f2b.mode')}</legend>
          ${(['once', 'until_restart', 'permanent'] as UnbanMode[]).map(
            (m) => html`<label class="check" for="m-${b.ip}-${m}"><input type="radio" id="m-${b.ip}-${m}" name="mode" value="${m}" ${m === mode ? 'checked' : ''} data-testid="unban-mode-${m}"><span>${ctx.t(`f2b.mode.${m}`)}</span></label>`,
          )}
        </fieldset>
        <div class="field">
          <label for="note-${b.ip}">${ctx.t('f2b.note')}</label>
          <input type="text" id="note-${b.ip}" name="note" maxlength="500" data-testid="unban-note">
          <p class="hint">${ctx.t('f2b.note.hint')}</p>
        </div>
        <div class="actions"><button class="button" type="submit" data-testid="unban-submit-${b.ip}">${ctx.t('f2b.unban.submit')}</button></div>
      </form>
    </details>`
        : ''
    }
  </div>
</li>`;
}

function pager(ctx: Ctx, q: BanQuery, page: BanPage): SafeHtml {
  const pages = Math.max(1, Math.ceil(page.total / page.pageSize));
  if (pages <= 1) return html``;
  const link = (n: number) =>
    n === page.page
      ? html`<span class="current" aria-current="page" data-testid="pager-current">${n}</span>`
      : html`<a href="/admin/fail2ban${banQueryString(q, n) || '?page=1'}" data-testid="pager-page-${n}">${n}</a>`;
  const shown = [...new Set([1, page.page - 1, page.page, page.page + 1, pages, Math.min(pages, 3)])].filter((n) => n >= 1 && n <= pages).sort((a, b) => a - b);
  return html`<nav class="pager" aria-label="${ctx.t('f2b.pages')}" data-testid="pager">${shown.map((n) => link(n))}<span class="current">${ctx.t('f2b.pageof', { page: page.page, pages })}</span></nav>`;
}

async function listPage(ctx: Ctx, status = 200, error: FormError | null = null, given?: Record<string, string>): Promise<void> {
  const who = adminWho(ctx);
  const raw = given ?? rawQuery(ctx);
  const { query, errors } = parseBanQuery(raw);
  const title = ctx.t('f2b.title');
  const head = html`<div class="page-head"><h1>${title}</h1><p class="lead">${ctx.t('f2b.lead')}</p></div>
<p class="links"><a href="/admin/fail2ban/ignores" data-testid="ignores-link">${ctx.t('f2b.ignores.link')}</a> <a href="/admin/fail2ban/settings" data-testid="f2b-settings-link">${ctx.t('f2b.settings.link')}</a></p>`;
  if (errors.length) {
    sendPage(ctx, 400, title, html`${head}${filterForm(ctx, query, raw, errors)}`);
    return;
  }
  let page: BanPage;
  let state: WorkerState;
  try {
    [page, state] = await Promise.all([listBans(flowDeps(ctx), who, query), workerState(ctx)]);
  } catch (err) {
    if (!(err instanceof WorkerCallError) || err.code === 'FORBIDDEN_SCOPE') throw err;
    sendPage(
      ctx,
      workerErrorStatus(err.code),
      title,
      html`${head}${filterForm(ctx, query, raw, [])}<div class="banner banner-warn" role="alert" data-testid="worker-error-${err.code}"><p>${ctx.t(workerErrorKey(err.code))}</p></div>`,
    );
    return;
  }
  const csrf = state.readOnly ? null : ctx.csrfToken();
  const back = banQueryString(query, query.page);
  const body = html`${head}
${stateBanner(ctx, state)}
${flashHtml(ctx, takeFlash(ctx))}
${filterForm(ctx, query, raw, [])}
<p class="muted" data-testid="ban-total">${ctx.t('f2b.total', { n: formatNumber(ctx.lang, page.total) })}</p>
${
  page.items.length
    ? html`<ul class="rows" data-testid="ban-list">${page.items.map((b) => banRow(ctx, b, csrf, back, error))}</ul>`
    : html`<p class="muted" data-testid="bans-empty">${ctx.t('f2b.empty')}</p>`
}
${pager(ctx, query, page)}`;
  sendPage(ctx, status, title, body);
}

async function listGet(ctx: Ctx): Promise<void> {
  await listPage(ctx);
}

const BACK = /^\?[A-Za-z0-9=&%._:-]{0,600}$/;

async function unbanPost(ctx: Ctx): Promise<void> {
  const ip = ctx.field('ip');
  const mode = ctx.field('mode') as UnbanMode;
  const q = ctx.field('q');
  const back = BACK.test(q) ? q : '';
  try {
    const r = await unban(flowDeps(ctx), adminWho(ctx), ip, mode, ctx.field('note'));
    setFlash(ctx, {
      tone: 'ok',
      key: r.unbannedFrom.length ? `flash.unbanned.${mode}` : `flash.unbanned.none.${mode}`,
      vars: { ip: ip.trim().toLowerCase(), jails: r.unbannedFrom.join(', ') },
      testid: 'flash-unbanned',
    });
    ctx.res.redirect(303, `/admin/fail2ban${back}`);
  } catch (err) {
    const f = failure(err, 'unban', ip.trim().toLowerCase());
    // show the list the form came from
    await listPage(ctx, f.status, f.error, Object.fromEntries(new URLSearchParams(back.slice(1))));
  }
}

/* ------------------------------------------------------------------ exceptions */

async function ignoresPage(ctx: Ctx, status = 200, error: FormError | null = null, values: Record<string, string> = {}): Promise<void> {
  const who = adminWho(ctx);
  const title = ctx.t('f2b.ignores.title');
  let view: IgnoresView;
  let state: WorkerState;
  try {
    [view, state] = await Promise.all([ignoresView(flowDeps(ctx), who), workerState(ctx)]);
  } catch (err) {
    if (!(err instanceof WorkerCallError) || err.code === 'FORBIDDEN_SCOPE') throw err;
    sendPage(ctx, workerErrorStatus(err.code), title, html`<div class="page-head"><h1>${title}</h1></div><div class="banner banner-warn" role="alert" data-testid="worker-error-${err.code}"><p>${ctx.t(workerErrorKey(err.code))}</p></div>`);
    return;
  }
  const csrf = state.readOnly ? null : ctx.csrfToken();
  const remove = (ip: string, scope: 'runtime' | 'permanent') =>
    csrf
      ? html`<form method="post" action="/admin/fail2ban/ignores/remove" class="inline-form" data-testid="ignore-remove-${scope}-${ip}">${csrfField(csrf)}<input type="hidden" name="ip" value="${ip}"><input type="hidden" name="scope" value="${scope}"><button class="link-button small" type="submit" data-testid="ignore-remove-submit-${scope}-${ip}">${ctx.t('f2b.ignores.remove')}</button></form>`
      : '';
  const body = html`<div class="page-head"><p class="crumbs"><a href="/admin/fail2ban" data-testid="crumb-fail2ban">${ctx.t('f2b.title')}</a></p><h1>${title}</h1><p class="lead">${ctx.t('f2b.ignores.lead')}</p></div>
${stateBanner(ctx, state)}
${flashHtml(ctx, takeFlash(ctx))}
${errorHtml(ctx, error, 'remove')}
<section class="panel" data-testid="ignores-runtime">
  <h2>${ctx.t('f2b.ignores.runtime')}</h2>
  <p class="hint">${ctx.t('f2b.ignores.runtime.hint')}</p>
  ${
    view.runtime.length
      ? html`<ul class="rows">${view.runtime.map(
          (r) => html`<li class="row" data-testid="ignore-runtime-${r.ip}"><div class="row-main"><div class="row-title mono">${r.ip}</div><div class="row-meta">${r.jails.join(', ')}</div></div><div class="row-actions">${remove(r.ip, 'runtime')}</div></li>`,
        )}</ul>`
      : html`<p class="muted">${ctx.t('f2b.ignores.none')}</p>`
  }
</section>
<section class="panel" data-testid="ignores-permanent">
  <h2>${ctx.t('f2b.ignores.permanent')}</h2>
  ${
    view.permanent.length
      ? html`<ul class="rows">${view.permanent.map(
          (p) => html`<li class="row" data-testid="ignore-permanent-${p.ip}"><div class="row-main"><div class="row-title mono">${p.ip}</div>${
            p.note
              ? html`<div class="row-meta"><span data-testid="ignore-note-${p.ip}">${p.note.note}</span><span>${ctx.t('f2b.ignores.by', { by: p.note.by, when: formatDateTime(ctx.lang, p.note.at, ctx.deps.config.timeZone) })}</span></div>`
              : html`<div class="row-meta">${ctx.t('f2b.ignores.nonote')}</div>`
          }</div><div class="row-actions">${remove(p.ip, 'permanent')}</div></li>`,
        )}</ul>`
      : html`<p class="muted">${ctx.t('f2b.ignores.none')}</p>`
  }
  ${
    csrf
      ? html`<form method="post" action="/admin/fail2ban/ignores" class="form" data-testid="ignore-add-form">
    <h3>${ctx.t('f2b.ignores.add')}</h3>
    ${csrfField(csrf)}
    ${errorHtml(ctx, error, 'ignore')}
    <div class="field">
      <label for="ignore-ip">${ctx.t('f2b.ignores.ip')}</label>
      <input type="text" id="ignore-ip" name="ip" required maxlength="49" autocapitalize="none" autocomplete="off" spellcheck="false" value="${values.ip ?? ''}" data-testid="ignore-ip">
      <p class="hint">${ctx.t('f2b.ignores.ip.hint')}</p>
    </div>
    <div class="field">
      <label for="ignore-note">${ctx.t('f2b.note')}</label>
      <input type="text" id="ignore-note" name="note" required maxlength="500" value="${values.note ?? ''}" data-testid="ignore-note">
    </div>
    <div class="actions"><button class="button" type="submit" data-testid="ignore-add-submit">${ctx.t('f2b.ignores.add.submit')}</button></div>
  </form>`
      : ''
  }
</section>`;
  sendPage(ctx, status, title, body);
}

async function ignoresGet(ctx: Ctx): Promise<void> {
  await ignoresPage(ctx);
}

async function ignoreAddPost(ctx: Ctx): Promise<void> {
  const ip = ctx.field('ip');
  const note = ctx.field('note');
  try {
    await addPermanentIgnore(flowDeps(ctx), adminWho(ctx), ip, note);
    setFlash(ctx, { tone: 'ok', key: 'flash.ignore_added', vars: { ip: ip.trim().toLowerCase() }, testid: 'flash-ignore-added' });
    ctx.res.redirect(303, '/admin/fail2ban/ignores');
  } catch (err) {
    const f = failure(err, 'ignore');
    await ignoresPage(ctx, f.status, f.error, { ip, note });
  }
}

async function ignoreRemovePost(ctx: Ctx): Promise<void> {
  const ip = ctx.field('ip');
  const scope = ctx.field('scope') === 'permanent' ? 'permanent' : 'runtime';
  try {
    await removeIgnore(flowDeps(ctx), adminWho(ctx), ip, scope);
    setFlash(ctx, { tone: 'ok', key: `flash.ignore_removed.${scope}`, vars: { ip: ip.trim().toLowerCase() }, testid: 'flash-ignore-removed' });
    ctx.res.redirect(303, '/admin/fail2ban/ignores');
  } catch (err) {
    const f = failure(err, 'remove');
    await ignoresPage(ctx, f.status, f.error);
  }
}

/* ------------------------------------------------------------------ thresholds */

const SETTINGS = '/admin/fail2ban/settings';
const FIELD_KEYS: Record<ThresholdField, string> = { maxRetry: 'maxretry', findTime: 'findtime', banTime: 'bantime' };
const OWN_KEY: Record<ThresholdKey, ThresholdField> = { maxRetry: 'maxRetry', findTime: 'findTime', banTime: 'banTime' };

interface SettingsView {
  status?: number;
  /** What the person typed, when the form comes back. */
  form?: ThresholdForm;
  fields?: ThresholdField[];
  workerError?: WorkerErrorCode;
}

/** The form's starting values: the common values in force, each in its largest even unit. */
function formOf(v: Fail2banThresholds): ThresholdForm {
  const find = durationParts(v.findTimeSeconds);
  const ban = durationParts(v.banTimeSeconds);
  return { maxRetry: String(v.maxRetry), findTime: String(find.amount), findUnit: find.unit, banTime: String(ban.amount), banUnit: ban.unit };
}

/** One failed IMAP, POP3 or webmail sign-in makes two matches (docs/dms-notes.md F8). */
const signinsOf = (maxRetry: number) => Math.ceil(maxRetry / 2);

function jailRow(ctx: Ctx, j: JailThresholds): SafeHtml {
  const owns = (field: ThresholdField) => j.own.some((k) => OWN_KEY[k] === field);
  const value = (field: ThresholdField, text: string) => html`<span class="${owns(field) ? 'own' : ''}" data-testid="f2b-jail-${j.jail}-${FIELD_KEYS[field]}">${text}</span>`;
  const own = j.own.map((k) => ctx.t(`f2b.settings.ownkey.${FIELD_KEYS[OWN_KEY[k]]}`));
  return html`<li class="row" data-testid="f2b-jail-${j.jail}">
  <div class="row-main">
    <div class="row-title mono">${j.jail}</div>
    <div class="row-meta">${value('maxRetry', ctx.t('f2b.hits', { n: formatNumber(ctx.lang, j.maxRetry) }))}${value('findTime', formatDuration(ctx.lang, j.findTimeSeconds))}${value('banTime', formatDuration(ctx.lang, j.banTimeSeconds))}</div>
    ${own.length ? html`<p class="small" data-testid="f2b-jail-own-${j.jail}">${ctx.t('f2b.settings.own', { keys: formatList(ctx.lang, own), n: own.length })}</p>` : ''}
    ${j.inSync ? '' : html`<p class="field-error" role="status" data-testid="f2b-jail-unsync-${j.jail}">${ctx.t('f2b.settings.unsync', { jail: j.jail })}</p>`}
  </div>
</li>`;
}

function durationField(ctx: Ctx, field: 'findTime' | 'banTime', amount: string, unit: string, bad: boolean): SafeHtml {
  const id = FIELD_KEYS[field];
  const unitName = field === 'findTime' ? 'findUnit' : 'banUnit';
  // A changed ban time moves the end of the bans made since fail2ban last started (decision on request 4).
  const current = field === 'banTime' ? html`<p class="hint" id="f2b-${id}-current" data-testid="f2b-bantime-current">${ctx.t('f2b.settings.bantime_current')}</p>` : '';
  const describedBy = field === 'banTime' ? `f2b-${id}-hint f2b-${id}-current` : `f2b-${id}-hint`;
  return html`<div class="field">
    <label for="f2b-${id}">${ctx.t(`f2b.settings.field.${id}`)}</label>
    <div class="duration">
      <input type="number" id="f2b-${id}" name="${field}" value="${amount}" min="1" max="999999" step="1" inputmode="numeric" required aria-invalid="${bad ? 'true' : 'false'}" aria-describedby="${describedBy}" data-testid="f2b-${id}">
      <select name="${unitName}" aria-label="${ctx.t('f2b.settings.unit')}" data-testid="f2b-${id}-unit">${DURATION_UNITS.map(
        (u) => html`<option value="${u}" ${u === unit ? 'selected' : ''}>${ctx.t(`f2b.settings.unit.${u}`)}</option>`,
      )}</select>
    </div>
    <p class="hint" id="f2b-${id}-hint">${ctx.t(`f2b.settings.limits.${id}`)}</p>
    ${current}
    ${bad ? html`<p class="field-error" role="alert" data-testid="f2b-error-${field}">${ctx.t(`f2b.settings.error.${id}`)}</p>` : ''}
  </div>`;
}

async function settingsPage(ctx: Ctx, view: SettingsView = {}): Promise<void> {
  const who = adminWho(ctx);
  const title = ctx.t('f2b.settings.title');
  const head = html`<div class="page-head"><p class="crumbs"><a href="/admin/fail2ban" data-testid="crumb-fail2ban">${ctx.t('f2b.title')}</a></p><h1>${title}</h1><p class="lead">${ctx.t('f2b.settings.lead')}</p></div>`;
  let s: Fail2banSettings;
  let state: WorkerState;
  try {
    [s, state] = await Promise.all([getThresholds(flowDeps(ctx), who), workerState(ctx)]);
  } catch (err) {
    if (!(err instanceof WorkerCallError) || err.code === 'FORBIDDEN_SCOPE') throw err;
    sendPage(ctx, workerErrorStatus(err.code), title, html`${head}<div class="banner banner-warn" role="alert" data-testid="worker-error-${err.code}"><p>${ctx.t(workerErrorKey(err.code))}</p></div>`);
    return;
  }
  const c = s.common;
  const form = view.form ?? formOf(c);
  const bad = (f: ThresholdField) => view.fields?.includes(f) ?? false;
  const csrf = state.readOnly ? null : ctx.csrfToken();
  const unsynced = s.jails.filter((j) => !j.inSync);
  const typed = form.maxRetry.trim();
  const typedRetry = /^\d{1,3}$/.test(typed) ? Number(typed) : c.maxRetry;
  const workerBanner = view.workerError
    ? html`<div class="banner banner-warn" role="alert" data-testid="worker-error-${view.workerError}"><p>${ctx.t(workerErrorKey(view.workerError))}</p></div>`
    : '';
  const unsyncBanner = unsynced.length
    ? html`<div class="banner banner-warn" role="status" data-testid="f2b-unsync-banner"><p>${ctx.t('f2b.settings.unsync.banner', { jails: formatList(ctx.lang, unsynced.map((j) => j.jail)), n: unsynced.length })}</p></div>`
    : '';
  const resetForm =
    csrf && s.customized
      ? html`<form method="post" action="${SETTINGS}/reset" class="form" data-testid="f2b-reset-form">
    ${csrfField(csrf)}
    <p class="hint">${ctx.t('f2b.settings.reset.hint', { values: formatThresholds(ctx.lang, s.image) })}</p>
    <p class="hint" data-testid="f2b-reset-current">${ctx.t('f2b.settings.reset.bantime')}</p>
    <div class="actions"><button class="button secondary" type="submit" data-testid="f2b-reset-submit">${ctx.t('f2b.settings.reset')}</button></div>
  </form>`
      : '';
  const changeForm = csrf
    ? html`<section class="panel">
  <h2>${ctx.t('f2b.settings.change')}</h2>
  <form method="post" action="${SETTINGS}" class="form" data-testid="f2b-settings-form">
    ${csrfField(csrf)}
    <div class="field">
      <label for="f2b-maxretry">${ctx.t('f2b.settings.field.maxretry')}</label>
      <input type="number" id="f2b-maxretry" name="maxRetry" value="${typed}" min="2" max="100" step="1" inputmode="numeric" required aria-invalid="${bad('maxRetry') ? 'true' : 'false'}" aria-describedby="f2b-maxretry-hint" data-testid="f2b-maxretry">
      <p class="hint" id="f2b-maxretry-hint" data-testid="f2b-signins-hint">${ctx.t('f2b.settings.limits.maxretry')} ${ctx.t('f2b.settings.signins', { n: signinsOf(typedRetry) })}</p>
      ${bad('maxRetry') ? html`<p class="field-error" role="alert" data-testid="f2b-error-maxRetry">${ctx.t('f2b.settings.error.maxretry')}</p>` : ''}
    </div>
    ${durationField(ctx, 'findTime', form.findTime.trim(), form.findUnit, bad('findTime'))}
    ${durationField(ctx, 'banTime', form.banTime.trim(), form.banUnit, bad('banTime'))}
    <div class="actions"><button class="button" type="submit" data-testid="f2b-settings-submit">${ctx.t('f2b.settings.submit')}</button></div>
  </form>
  ${resetForm}
</section>`
    : '';
  const body = html`${head}
${stateBanner(ctx, state)}
${flashHtml(ctx, takeFlash(ctx))}
${workerBanner}
${unsyncBanner}
<section class="panel" data-testid="f2b-settings-current">
  <h2>${ctx.t('f2b.settings.current')}</h2>
  <dl class="kv">
    <dt>${ctx.t('f2b.settings.field.maxretry')}</dt><dd data-testid="f2b-common-maxretry">${ctx.t('f2b.hits', { n: formatNumber(ctx.lang, c.maxRetry) })}</dd>
    <dt>${ctx.t('f2b.settings.field.findtime')}</dt><dd data-testid="f2b-common-findtime">${formatDuration(ctx.lang, c.findTimeSeconds)}</dd>
    <dt>${ctx.t('f2b.settings.field.bantime')}</dt><dd data-testid="f2b-common-bantime">${formatDuration(ctx.lang, c.banTimeSeconds)}</dd>
  </dl>
  <p class="small" data-testid="f2b-common-signins">${ctx.t('f2b.settings.signins', { n: signinsOf(c.maxRetry) })}</p>
  <p class="small muted" data-testid="f2b-image">${ctx.t('f2b.settings.image', { values: formatThresholds(ctx.lang, s.image) })}</p>
  ${
    s.customized
      ? html`<p class="small muted" data-testid="f2b-customized">${ctx.t('f2b.settings.customized')}</p>`
      : html`<p class="small muted" data-testid="f2b-not-customized">${ctx.t('f2b.settings.not_customized')}</p>`
  }
</section>
<section class="panel" data-testid="f2b-jails">
  <h2>${ctx.t('f2b.settings.jails')}</h2>
  <p class="hint">${ctx.t('f2b.settings.jails.hint')}</p>
  <ul class="rows">${s.jails.map((j) => jailRow(ctx, j))}</ul>
</section>
${changeForm}`;
  sendPage(ctx, view.status ?? 200, title, body);
}

async function settingsGet(ctx: Ctx): Promise<void> {
  await settingsPage(ctx);
}

function thresholdForm(ctx: Ctx): ThresholdForm {
  return { maxRetry: ctx.field('maxRetry'), findTime: ctx.field('findTime'), findUnit: ctx.field('findUnit'), banTime: ctx.field('banTime'), banUnit: ctx.field('banUnit') };
}

/** A failed save or reset: the page again, with the field messages or the worker's message. */
async function settingsFailed(ctx: Ctx, err: unknown, form?: ThresholdForm): Promise<void> {
  if (err instanceof FlowError && err.code === 'thresholds') {
    await settingsPage(ctx, { status: 400, form, fields: (err.field ?? '').split(',') as ThresholdField[] });
    return;
  }
  if (err instanceof WorkerCallError && err.code !== 'FORBIDDEN_SCOPE') {
    await settingsPage(ctx, { status: workerErrorStatus(err.code), form, workerError: err.code });
    return;
  }
  throw err;
}

async function settingsPost(ctx: Ctx): Promise<void> {
  const form = thresholdForm(ctx);
  try {
    await saveThresholds(flowDeps(ctx), adminWho(ctx), form);
    setFlash(ctx, { tone: 'ok', key: 'flash.f2b_saved', testid: 'flash-f2b-saved' });
    ctx.res.redirect(303, SETTINGS);
  } catch (err) {
    await settingsFailed(ctx, err, form);
  }
}

async function settingsResetPost(ctx: Ctx): Promise<void> {
  try {
    await resetThresholds(flowDeps(ctx), adminWho(ctx));
    setFlash(ctx, { tone: 'ok', key: 'flash.f2b_reset', testid: 'flash-f2b-reset' });
    ctx.res.redirect(303, SETTINGS);
  } catch (err) {
    await settingsFailed(ctx, err);
  }
}

export const adminFail2banRoutes: RouteSpec[] = [
  { method: 'GET', path: '/admin/fail2ban', role: 'server_admin', handler: listGet },
  { method: 'POST', path: '/admin/fail2ban/unban', role: 'server_admin', handler: unbanPost },
  { method: 'GET', path: '/admin/fail2ban/ignores', role: 'server_admin', handler: ignoresGet },
  { method: 'POST', path: '/admin/fail2ban/ignores', role: 'server_admin', handler: ignoreAddPost },
  { method: 'POST', path: '/admin/fail2ban/ignores/remove', role: 'server_admin', handler: ignoreRemovePost },
  { method: 'GET', path: '/admin/fail2ban/settings', role: 'server_admin', handler: settingsGet },
  { method: 'POST', path: '/admin/fail2ban/settings', role: 'server_admin', handler: settingsPost },
  { method: 'POST', path: '/admin/fail2ban/settings/reset', role: 'server_admin', handler: settingsResetPost },
];

