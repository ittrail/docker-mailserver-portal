import type { Ctx, RouteSpec } from '../http/routes.js';
import { html, type SafeHtml } from '../views/html.js';
import { csrfField } from '../views/common.js';
import { passwordFields as sharedPasswordFields } from '../views/forms.js';
import { sendMessage, sendPage } from './render.js';
import { flashHtml, setFlash, takeFlash, type Flash } from '../http/flash.js';
import { workerErrorKey, workerErrorStatus } from '../http/errors.js';
import { WorkerCallError } from '../worker/client.js';
import { SYSTEM_ACTOR } from '../auth/actor.js';
import { peekLink } from '../policy/links.js';
import { formatBytes, formatDateTime } from '../i18n/format.js';
import { usageBadge, usageLevel, usageMeter, usageText } from '../views/size.js';
import type { MailboxInfo } from '@mailadmin/contract';
import { recoveryBlocked } from '../auth/mailbox-signin.js';
import {
  changeOwnPassword,
  confirmRecovery,
  mailboxLogin,
  maskAddress,
  type LoginOutcome,
  type PasswordPurpose,
  proposeRecovery,
  recoveryView,
  requestReset,
  resetWithLink,
  type PolicyReason,
  type SelfDeps,
} from '../flows/selfservice.js';

export function selfDeps(ctx: Ctx): SelfDeps {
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
  };
}

/** Wait until `ms` have passed since `startedMs` (uniform response times). */
async function atLeast(startedMs: number, ms: number): Promise<void> {
  const rest = startedMs + ms - Date.now();
  if (rest > 0) await new Promise((r) => setTimeout(r, rest));
}

/**
 * The password check of both sign-in forms, `/mailbox/login` and `/admin/login`:
 * the same limits, the same minimum response time, the same audit of failures.
 */
export async function checkMailboxPassword(ctx: Ctx, purpose: PasswordPurpose): Promise<LoginOutcome> {
  const started = Date.now();
  const r = await mailboxLogin(selfDeps(ctx), ctx.field('address'), ctx.field('password'), ctx.ip, ctx.now, ctx.reqId, purpose);
  await atLeast(started, ctx.deps.config.loginMinResponseMs);
  return r;
}

function way(href: string, testid: string, title: string, text: string): SafeHtml {
  return html`<li><a href="${href}" data-testid="${testid}"><span class="way-title">${title}</span><span class="way-text">${text}</span></a></li>`;
}

/* ------------------------------------------------------------------ start */

/** The admin way of the start page, worded by the ways that are on; none when both are off. */
function adminWay(ctx: Ctx): SafeHtml {
  const { adminSignin, adminMailboxSignin } = ctx.deps.config;
  if (adminSignin === 'off' && !adminMailboxSignin) return html``;
  const text = adminSignin === 'off' ? 'start.admin.text.mailbox' : adminMailboxSignin ? 'start.admin.text.both' : 'start.admin.text';
  return way('/admin/login', 'start-admin-login', ctx.t('start.admin.title'), ctx.t(text));
}

/** The start page: four ways in. It holds no form, so it opens no session. */
function start(ctx: Ctx): void {
  const webmail = ctx.deps.config.webmailUrl;
  const body = html`<div class="page-head">
  <h1>${ctx.t('start.title')}</h1>
  <p class="lead">${ctx.t('start.lead', { label: ctx.deps.config.serverLabel })}</p>
</div>
<ul class="ways" data-testid="start-ways">
  ${way('/forgot', 'start-forgot', ctx.t('start.forgot.title'), ctx.t('start.forgot.text'))}
  ${way('/mailbox/login', 'start-mailbox-login', ctx.t('start.mailbox.title'), ctx.t('start.mailbox.text'))}
  ${adminWay(ctx)}
  <li class="way-split"><a href="/setup" data-testid="start-setup"><span class="way-title">${ctx.t('start.setup.title')}</span><span class="way-text">${ctx.t('start.setup.text')}</span></a><a class="way-extra" href="/setup#apple" data-testid="start-setup-apple">${ctx.t('start.setup.apple')}</a></li>
</ul>
${webmail ? html`<p class="links start-links"><a href="${webmail}" data-testid="start-webmail">${ctx.t('setup.webmail')}</a></p>` : ''}`;
  sendPage(ctx, 200, ctx.t('start.title'), body);
}

/* ------------------------------------------------------------------ forgot */

function forgotPage(ctx: Ctx): void {
  const minutes = Math.round(ctx.deps.config.resetLinkTtlSeconds / 60);
  const body = html`<div class="page-head">
  <h1>${ctx.t('forgot.title')}</h1>
  <p class="lead">${ctx.t('forgot.lead', { minutes })}</p>
</div>
<form method="post" action="/forgot" class="form" data-testid="forgot-form">
  ${csrfField(ctx.csrfToken())}
  <div class="field">
    <label for="address">${ctx.t('field.mailbox')}</label>
    <input type="email" id="address" name="address" required maxlength="254" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" data-testid="forgot-address">
  </div>
  <div class="actions"><button class="button" type="submit" data-testid="forgot-submit">${ctx.t('forgot.submit')}</button></div>
</form>
<p class="hint">${ctx.t('forgot.hint')}</p>`;
  sendPage(ctx, 200, ctx.t('forgot.title'), body);
}

/** One answer for every address, sent before any lookup; the work follows in the background. */
async function forgotSubmit(ctx: Ctx): Promise<void> {
  const started = Date.now();
  const raw = ctx.field('address');
  await atLeast(started, ctx.deps.config.loginMinResponseMs);
  sendMessage(ctx, 200, { titleKey: 'forgot.sent.title', textKey: 'forgot.sent.text', testid: 'forgot-sent', tone: 'ok' });
  const d = selfDeps(ctx);
  const { ip, now, reqId } = ctx;
  ctx.deps.background.run('forgot', () => requestReset(d, raw, ip, now, reqId));
}

function passwordFields(ctx: Ctx, error: PolicyReason | null): SafeHtml {
  return sharedPasswordFields(ctx.t, error);
}

/* ------------------------------------------------------------------ reset */

function linkInvalid(ctx: Ctx): void {
  sendMessage(ctx, 410, {
    titleKey: 'link.invalid.title',
    textKey: 'link.invalid.text',
    testid: 'link-invalid',
    tone: 'error',
    actions: html`<p class="actions"><a class="button" href="/forgot" data-testid="link-invalid-forgot">${ctx.t('link.invalid.new')}</a>
  <a class="button secondary" href="/" data-testid="back-home">${ctx.t('error.back')}</a></p>`,
  });
}

function readOnlyNotice(ctx: Ctx): SafeHtml {
  return html`<div class="banner banner-warn" role="status" data-testid="readonly-notice"><p>${ctx.t('worker.error.READ_ONLY')} ${ctx.t('reset.readonly.keep')}</p></div>`;
}

function resetForm(ctx: Ctx, token: string, mailbox: string, error: PolicyReason | null, status: number): void {
  const body = html`<div class="page-head">
  <h1>${ctx.t('reset.title')}</h1>
  <p class="lead">${ctx.t('reset.lead')} <strong data-testid="reset-mailbox">${mailbox}</strong></p>
</div>
<form method="post" action="/reset/${token}" class="form" data-testid="reset-form" novalidate>
  ${csrfField(ctx.csrfToken())}
  ${passwordFields(ctx, error)}
  <div class="actions"><button class="button" type="submit" data-testid="reset-submit">${ctx.t('reset.submit')}</button></div>
</form>`;
  sendPage(ctx, status, ctx.t('reset.title'), body);
}

async function resetPage(ctx: Ctx): Promise<void> {
  const token = ctx.param('token');
  const link = peekLink(ctx.deps.db, ['reset', 'admin_set'], token, ctx.now);
  // a released mailbox takes no link; the GET changes nothing, the POST uses it up
  if (!link || recoveryBlocked(ctx.deps.db, ctx.deps.config, link.mailbox)) return linkInvalid(ctx);
  try {
    const info = await ctx.deps.worker.call('mailbox.get', SYSTEM_ACTOR, { address: link.mailbox }, ctx.reqId);
    if (info.status !== 'active') return linkInvalid(ctx);
  } catch (err) {
    if (err instanceof WorkerCallError && err.code === 'NOT_FOUND') return linkInvalid(ctx);
    ctx.log.warn('reset page: mailbox lookup failed', { errorCode: err instanceof WorkerCallError ? err.code : 'unknown' });
  }
  let readOnly = false;
  try {
    readOnly = (await ctx.deps.worker.call('status.get', SYSTEM_ACTOR, {}, ctx.reqId)).worker.readOnly;
  } catch {
    readOnly = false;
  }
  if (readOnly) {
    const body = html`<div class="page-head">
  <h1>${ctx.t('reset.title')}</h1>
  <p class="lead">${ctx.t('reset.lead')} <strong data-testid="reset-mailbox">${link.mailbox}</strong></p>
</div>
${readOnlyNotice(ctx)}`;
    return sendPage(ctx, 200, ctx.t('reset.title'), body);
  }
  resetForm(ctx, token, link.mailbox, null, 200);
}

async function resetSubmit(ctx: Ctx): Promise<void> {
  const token = ctx.param('token');
  const r = await resetWithLink(selfDeps(ctx), token, ctx.field('password'), ctx.field('password2'), ctx.ip, ctx.now, ctx.reqId);
  switch (r.kind) {
    case 'invalid':
      return linkInvalid(ctx);
    case 'policy':
      return resetForm(ctx, token, r.mailbox, r.reason, 400);
    case 'done':
      return sendMessage(ctx, 200, {
        titleKey: 'reset.done.title',
        textKey: 'reset.done.text',
        vars: { mailbox: r.mailbox },
        testid: 'reset-done',
        tone: 'ok',
        actions: html`<p class="actions"><a class="button secondary" href="/" data-testid="back-home">${ctx.t('error.back')}</a></p>`,
      });
    case 'failed': {
      if (r.code === 'READ_ONLY') {
        const body = html`<div class="page-head"><h1>${ctx.t('reset.title')}</h1></div>${readOnlyNotice(ctx)}`;
        return sendPage(ctx, 423, ctx.t('reset.title'), body);
      }
      return sendPage(
        ctx,
        workerErrorStatus(r.code),
        ctx.t('reset.failed.title'),
        html`<section class="message message-error" data-testid="reset-failed">
  <h1>${ctx.t('reset.failed.title')}</h1>
  <p>${ctx.t(workerErrorKey(r.code))}</p>
  <p>${ctx.t('reset.failed.keep')}</p>
  <p class="actions"><a class="button" href="/reset/${token}" data-testid="reset-again">${ctx.t('reset.again')}</a></p>
</section>`,
      );
    }
    case 'unknown':
      return sendMessage(ctx, 502, {
        titleKey: 'reset.unknown.title',
        textKey: 'reset.unknown.text',
        testid: 'reset-unknown',
        tone: 'error',
        actions: html`<p class="actions"><a class="button" href="/mailbox/login" data-testid="reset-unknown-login">${ctx.t('start.mailbox.title')}</a>
  <a class="button secondary" href="/forgot" data-testid="reset-unknown-forgot">${ctx.t('link.invalid.new')}</a></p>`,
      });
  }
}

/* ------------------------------------------------------------------ mailbox sign-in */

function loginPage(ctx: Ctx, status: number, flash: Flash | null): void {
  const body = html`<div class="page-head">
  <h1>${ctx.t('mlogin.title')}</h1>
  <p class="lead">${ctx.t('mlogin.lead')}</p>
</div>
${flashHtml(ctx, flash)}
<form method="post" action="/mailbox/login" class="form" data-testid="mailbox-login-form">
  ${csrfField(ctx.csrfToken())}
  <div class="field">
    <label for="address">${ctx.t('field.mailbox')}</label>
    <input type="email" id="address" name="address" required maxlength="254" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" data-testid="mailbox-login-address">
  </div>
  <div class="field">
    <label for="password">${ctx.t('field.password')}</label>
    <input type="password" id="password" name="password" required maxlength="128" autocomplete="current-password" data-testid="mailbox-login-password">
  </div>
  <div class="actions">
    <button class="button" type="submit" data-testid="mailbox-login-submit">${ctx.t('mlogin.submit')}</button>
    <a href="/forgot" data-testid="mailbox-login-forgot">${ctx.t('start.forgot.title')}</a>
  </div>
</form>`;
  sendPage(ctx, status, ctx.t('mlogin.title'), body);
}

function loginGet(ctx: Ctx): void {
  if (ctx.principal?.kind === 'mailbox') {
    ctx.res.redirect(303, '/mailbox');
    return;
  }
  loginPage(ctx, 200, null);
}

async function loginSubmit(ctx: Ctx): Promise<void> {
  const r = await checkMailboxPassword(ctx, 'mailbox');
  if (r.ok) {
    ctx.beginSession('mailbox', { mailbox: r.address });
    ctx.res.redirect(303, '/mailbox');
    return;
  }
  if (r.reason === 'unavailable') {
    return loginPage(ctx, workerErrorStatus(r.code), { tone: 'error', key: workerErrorKey(r.code), testid: 'login-unavailable' });
  }
  loginPage(ctx, 401, { tone: 'error', key: 'mlogin.failed', testid: 'login-failed' });
}

/* ------------------------------------------------------------------ mailbox session */

interface MailboxErrors {
  password?: PolicyReason;
  recovery?: 'invalid' | 'self' | 'limited' | 'blocked';
}

/** The mailbox as the owner may read it (mailbox.get as the mailbox itself); null when the worker did not answer. */
async function ownMailbox(ctx: Ctx): Promise<MailboxInfo | null> {
  try {
    return await ctx.deps.worker.call('mailbox.get', ctx.actor(), { address: ctx.session!.mailbox! }, ctx.reqId);
  } catch (err) {
    if (!(err instanceof WorkerCallError)) throw err;
    ctx.log.warn('mailbox page: usage not read', { errorCode: err.code });
    return null;
  }
}

/** Usage and limit for the owner, with a bar; nothing to change here. */
function usagePanel(ctx: Ctx, info: MailboxInfo | null): SafeHtml {
  if (!info) return html``;
  const limit = info.quotaSource === 'off' ? null : info.quotaBytes;
  const body =
    limit !== null
      ? html`<p><span data-testid="mailbox-usage-text">${usageText(ctx.lang, info.usedBytes, limit)}</span> ${usageBadge(ctx.lang, usageLevel(info.usedBytes, limit), '')}</p>
  ${info.usedBytes !== null ? usageMeter(info.usedBytes, limit, 'mailbox-usage-meter', ctx.t('mbox.usage.label')) : ''}
  <p class="hint">${ctx.t('mbox.usage.hint')}</p>`
      : html`<p data-testid="mailbox-usage-nolimit">${ctx.t('mailbox.used', { size: formatBytes(ctx.lang, info.usedBytes) })}. ${ctx.t('mbox.usage.nolimit')}</p>`;
  return html`<section class="panel" aria-labelledby="us-h" data-testid="mailbox-usage">
  <h2 id="us-h">${ctx.t('mbox.usage.title')}</h2>
  ${body}
</section>`;
}

async function mailboxPage(ctx: Ctx, status: number, errors: MailboxErrors = {}, flash: Flash | null = takeFlash(ctx)): Promise<void> {
  const mailbox = ctx.session!.mailbox!;
  const view = recoveryView(ctx.deps.db, mailbox, ctx.now);
  const blocked = recoveryBlocked(ctx.deps.db, ctx.deps.config, mailbox);
  const info = await ownMailbox(ctx);
  const body = html`<div class="page-head">
  <h1>${ctx.t('mbox.title')}</h1>
  <p class="lead" data-testid="mailbox-signed-in">${ctx.t('mbox.lead', { mailbox, until: formatDateTime(ctx.lang, ctx.session!.expiresAt, ctx.deps.config.timeZone) })}</p>
</div>
${flashHtml(ctx, flash)}
${usagePanel(ctx, info)}
<section class="panel" aria-labelledby="pw-h">
  <h2 id="pw-h">${ctx.t('mbox.password.title')}</h2>
  <form method="post" action="/mailbox/password" class="form" data-testid="password-form" novalidate>
    ${csrfField(ctx.csrfToken())}
    ${passwordFields(ctx, errors.password ?? null)}
    <div class="actions"><button class="button" type="submit" data-testid="password-submit">${ctx.t('mbox.password.submit')}</button></div>
  </form>
</section>
<section class="panel" aria-labelledby="rc-h">
  <h2 id="rc-h">${ctx.t('mbox.recovery.title')}</h2>
  <p>${ctx.t('mbox.recovery.why')}</p>
  <dl class="kv">
    <dt>${ctx.t('mbox.recovery.current')}</dt>
    <dd data-testid="recovery-current">${view.current ? maskAddress(view.current) : html`<span class="muted">${ctx.t('mbox.recovery.none')}</span>`}</dd>
    ${view.pending
      ? html`<dt>${ctx.t('mbox.recovery.pending')}</dt>
    <dd data-testid="recovery-pending">${maskAddress(view.pending.address)} <span class="badge badge-yellow" data-testid="badge-recovery-pending">${ctx.t('mbox.recovery.pending.badge', { until: formatDateTime(ctx.lang, view.pending.expiresAt, ctx.deps.config.timeZone) })}</span></dd>`
      : ''}
  </dl>
  ${
    blocked
      ? html`<p class="hint" data-testid="recovery-blocked">${ctx.t('mbox.recovery.blocked')}</p>
  ${errors.recovery ? html`<p class="field-error" data-testid="recovery-error-${errors.recovery}">${ctx.t(`mbox.recovery.error.${errors.recovery}`)}</p>` : ''}`
      : html`<form method="post" action="/mailbox/recovery" class="form" data-testid="recovery-form" novalidate>
    ${csrfField(ctx.csrfToken())}
    <div class="field">
      <label for="recovery">${ctx.t('mbox.recovery.new')}</label>
      <input type="email" id="recovery" name="address" required maxlength="254" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" aria-invalid="${errors.recovery ? 'true' : 'false'}" data-testid="recovery-address">
      <p class="hint">${ctx.t('mbox.recovery.hint')}</p>
      ${errors.recovery ? html`<p class="field-error" data-testid="recovery-error-${errors.recovery}">${ctx.t(`mbox.recovery.error.${errors.recovery}`)}</p>` : ''}
    </div>
    <div class="actions"><button class="button" type="submit" data-testid="recovery-submit">${ctx.t('mbox.recovery.submit')}</button></div>
  </form>`
  }
</section>`;
  sendPage(ctx, status, ctx.t('mbox.title'), body);
}

async function mailboxHome(ctx: Ctx): Promise<void> {
  await mailboxPage(ctx, 200);
}

async function passwordSubmit(ctx: Ctx): Promise<void> {
  const session = ctx.session!;
  const r = await changeOwnPassword(selfDeps(ctx), session.mailbox!, session.idHash, ctx.field('password'), ctx.field('password2'), ctx.ip, ctx.now, ctx.reqId);
  switch (r.kind) {
    case 'policy':
      return await mailboxPage(ctx, 400, { password: r.reason }, null);
    case 'failed':
      return await mailboxPage(ctx, workerErrorStatus(r.code), {}, { tone: 'error', key: workerErrorKey(r.code), testid: 'flash-password-failed' });
    case 'unknown':
      return await mailboxPage(ctx, 502, {}, { tone: 'warn', key: 'mbox.password.unknown', testid: 'flash-password-unknown' });
    case 'invalid':
      return await mailboxPage(ctx, 409, {}, { tone: 'error', key: 'worker.error.CONFLICT', testid: 'flash-password-failed' });
    case 'done':
      setFlash(ctx, { tone: 'ok', key: 'mbox.password.done', testid: 'flash-password-changed' });
      ctx.res.redirect(303, '/mailbox');
  }
}

async function recoverySubmit(ctx: Ctx): Promise<void> {
  const r = proposeRecovery(selfDeps(ctx), ctx.session!.mailbox!, ctx.field('address'), ctx.ip, ctx.now);
  if (!r.ok) return await mailboxPage(ctx, r.reason === 'limited' ? 429 : r.reason === 'blocked' ? 409 : 400, { recovery: r.reason }, null);
  setFlash(ctx, { tone: 'ok', key: 'mbox.recovery.sent', vars: { masked: maskAddress(r.address) }, testid: 'flash-recovery-pending' });
  ctx.res.redirect(303, '/mailbox');
}

function mailboxLogout(ctx: Ctx): void {
  ctx.endSession();
  ctx.res.redirect(303, '/');
}

/* ------------------------------------------------------------------ confirm recovery */

function confirmPage(ctx: Ctx): void {
  const token = ctx.param('token');
  const link = peekLink(ctx.deps.db, 'recovery_confirm', token, ctx.now);
  if (!link || !link.data.address) return linkInvalid(ctx);
  const body = html`<div class="page-head">
  <h1>${ctx.t('confirm.title')}</h1>
  <p class="lead">${ctx.t('confirm.lead', { address: link.data.address, mailbox: link.mailbox })}</p>
</div>
<form method="post" action="/recovery/confirm/${token}" class="form" data-testid="recovery-confirm-form">
  ${csrfField(ctx.csrfToken())}
  <div class="actions"><button class="button" type="submit" data-testid="recovery-confirm-submit">${ctx.t('confirm.submit')}</button></div>
</form>
<p class="hint">${ctx.t('confirm.hint')}</p>`;
  sendPage(ctx, 200, ctx.t('confirm.title'), body);
}

function confirmSubmit(ctx: Ctx): void {
  const r = confirmRecovery(selfDeps(ctx), ctx.param('token'), ctx.ip, ctx.now);
  if (!r) return linkInvalid(ctx);
  sendMessage(ctx, 200, {
    titleKey: 'confirm.done.title',
    textKey: 'confirm.done.text',
    vars: { mailbox: r.mailbox },
    testid: 'recovery-confirmed',
    tone: 'ok',
  });
}

export function selfserviceRoutes(): RouteSpec[] {
  return [
    { method: 'GET', path: '/', role: 'public', handler: start },
    { method: 'GET', path: '/forgot', role: 'public', handler: forgotPage },
    { method: 'POST', path: '/forgot', role: 'public', handler: forgotSubmit },
    { method: 'GET', path: '/reset/:token', role: 'public', handler: resetPage },
    { method: 'POST', path: '/reset/:token', role: 'public', handler: resetSubmit },
    { method: 'GET', path: '/mailbox/login', role: 'public', handler: loginGet },
    { method: 'POST', path: '/mailbox/login', role: 'public', handler: loginSubmit },
    { method: 'GET', path: '/mailbox', role: 'mailbox', handler: mailboxHome },
    { method: 'POST', path: '/mailbox/password', role: 'mailbox', handler: passwordSubmit },
    { method: 'POST', path: '/mailbox/recovery', role: 'mailbox', handler: recoverySubmit },
    { method: 'POST', path: '/mailbox/logout', role: 'public', handler: mailboxLogout },
    { method: 'GET', path: '/recovery/confirm/:token', role: 'public', handler: confirmPage },
    { method: 'POST', path: '/recovery/confirm/:token', role: 'public', handler: confirmSubmit },
  ];
}
