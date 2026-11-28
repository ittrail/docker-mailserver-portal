import { objectStore, isOidcError } from '@saas-stack/oidc';
import { normalize } from '@mailadmin/contract';
import type { Config } from '../config.js';
import type { Ctx, RouteSpec } from '../http/routes.js';
import { html } from '../views/html.js';
import { csrfField } from '../views/common.js';
import { sendMessage, sendPage } from './render.js';
import { flashHtml, type Flash } from '../http/flash.js';
import { HttpError } from '../http/errors.js';
import { audit } from '../db/audit.js';
import { resolveAdmin } from '../auth/principal.js';
import { mailboxSigninAllowed } from '../auth/mailbox-signin.js';
import { sessionVia } from '../http/session.js';
import { workerErrorKey, workerErrorStatus } from '../http/errors.js';
import { checkMailboxPassword } from './selfservice.js';

/** Where the vendored client keeps pending sign-ins inside the session's data. */
const TX_KEY = 'oidcTx';

/** Only paths of this site under /admin are accepted as the place to go after sign-in. */
export function safeReturnTo(next: string): string {
  if (!/^\/admin(\/[A-Za-z0-9._~%@:+-]+)*\/?(\?[A-Za-z0-9._~%@:+=&-]*)?$/.test(next)) return '/admin';
  if (/^\/admin\/(login|callback|logout)\b/.test(next)) return '/admin';
  return next;
}

/** Whether any admin sign-in is switched on (both off leaves self-service and /setup). */
export function adminSigninOn(config: Pick<Config, 'adminSignin' | 'adminMailboxSignin'>): boolean {
  return config.adminSignin !== 'off' || config.adminMailboxSignin;
}

/** Both ways off: every admin route answers this 404. */
export function adminNotSetUp(ctx: Ctx): void {
  sendMessage(ctx, 404, {
    titleKey: 'admin.notsetup.title',
    textKey: 'admin.notsetup.text',
    testid: 'admin-not-set-up',
    tone: 'info',
    actions: html`<p class="actions"><a class="button secondary" href="/" data-testid="back-home">${ctx.t('error.back')}</a></p>`,
  });
}

function signinUnavailable(ctx: Ctx): void {
  sendMessage(ctx, 503, {
    titleKey: 'signin.unavailable.title',
    textKey: 'signin.unavailable.text',
    testid: 'signin-unavailable',
    tone: 'info',
  });
}

function signinFailed(ctx: Ctx): void {
  sendMessage(ctx, 400, {
    titleKey: 'signin.failed.title',
    textKey: 'signin.failed.text',
    testid: 'signin-failed',
    tone: 'error',
    actions: html`<p class="actions"><a class="button" href="/admin/login" data-testid="signin-again">${ctx.t('signin.again')}</a>
  <a class="button secondary" href="/" data-testid="back-home">${ctx.t('error.back')}</a></p>`,
  });
}

/**
 * Signed in, but this address has no role (or its address is not confirmed). Since 0.3.0
 * also after a right mailbox password without a session (`mailbox_no_role`,
 * `not_released`): `email` names the address then.
 */
export function noAccessPage(ctx: Ctx, reason: 'no_role' | 'unverified' | 'mailbox_no_role' | 'not_released' = 'no_role', address?: string): void {
  const email = address ?? ctx.session?.adminEmail ?? '';
  const signedIn = ctx.session?.kind === 'admin';
  const text =
    reason === 'unverified'
      ? html`<p>${ctx.t('noaccess.unverified')}</p>`
      : reason === 'mailbox_no_role'
        ? html`<p data-testid="no-access-no-role">${ctx.t('noaccess.mailbox.text', { email })}</p><p>${ctx.t('noaccess.hint')}</p>`
        : reason === 'not_released'
          ? html`<p data-testid="no-access-not-released">${ctx.t('noaccess.not_released', { email })}</p>`
          : html`<p>${ctx.t('noaccess.text', { email })}</p><p>${ctx.t('noaccess.hint')}</p>`;
  const body = html`<section class="message message-info" data-testid="no-access">
  <h1>${ctx.t('noaccess.title')}</h1>
  ${text}
  <div class="actions">
    ${signedIn
      ? html`<form method="post" action="/admin/logout" data-testid="no-access-logout-form">${csrfField(ctx.csrfToken())}<button class="button" type="submit" data-testid="no-access-logout">${ctx.t('nav.logout')}</button></form>`
      : html`<a class="button" href="/admin/login" data-testid="signin-again">${ctx.t('signin.again')}</a>`}
    <a class="button secondary" href="/" data-testid="back-home">${ctx.t('error.back')}</a>
  </div>
</section>`;
  sendPage(ctx, 403, ctx.t('noaccess.title'), body);
}

/**
 * The sign-in page while the mailbox switch is on: the service's button first (when a
 * service is switched on), then the mailbox-password form.
 */
export function loginPage(ctx: Ctx, status: number, returnTo: string, flash: Flash | null = null): void {
  const { config, signin } = ctx.deps;
  const service = config.adminSignin !== 'off';
  const serviceBlock = !service
    ? html`<p class="lead">${ctx.t('alogin.mailbox.lead')}</p>`
    : html`${
        signin.available()
          ? html`<p class="actions"><a class="button" href="/admin/login/service?next=${encodeURIComponent(returnTo)}" data-testid="admin-login-service">${ctx.t('alogin.service')}</a></p>`
          : html`<div class="banner banner-info" data-testid="admin-login-service-unavailable"><p>${ctx.t('alogin.service.unavailable')}</p></div>`
      }
<p class="muted" data-testid="admin-login-or">${ctx.t('alogin.or')}</p>`;
  const body = html`<div class="page-head">
  <h1>${ctx.t('alogin.title')}</h1>
  ${service ? html`<p class="lead">${ctx.t('alogin.lead')}</p>` : ''}
</div>
${flashHtml(ctx, flash)}
${serviceBlock}
<form method="post" action="/admin/login" class="form" data-testid="admin-login-form">
  ${csrfField(ctx.csrfToken())}
  <input type="hidden" name="next" value="${returnTo}">
  <div class="field">
    <label for="admin-address">${ctx.t('field.mailbox')}</label>
    <input type="email" id="admin-address" name="address" required maxlength="254" autocomplete="username" inputmode="email" autocapitalize="none" spellcheck="false" data-testid="admin-login-address">
  </div>
  <div class="field">
    <label for="admin-password">${ctx.t('field.password')}</label>
    <input type="password" id="admin-password" name="password" required maxlength="128" autocomplete="current-password" data-testid="admin-login-password">
  </div>
  <div class="actions"><button class="button" type="submit" data-testid="admin-login-submit">${ctx.t('alogin.submit')}</button></div>
</form>`;
  sendPage(ctx, status, ctx.t('alogin.title'), body);
}

/** GET /admin/login: the service's redirect as in 0.2.0, or with the mailbox switch on the page. */
async function login(ctx: Ctx): Promise<void> {
  const { config } = ctx.deps;
  if (!adminSigninOn(config)) return adminNotSetUp(ctx);
  const returnTo = safeReturnTo(ctx.query('next'));
  if (ctx.session?.kind === 'admin') {
    ctx.res.redirect(303, returnTo);
    return;
  }
  if (config.adminMailboxSignin) return loginPage(ctx, 200, returnTo);
  await startService(ctx, returnTo);
}

/**
 * POST /admin/login: the mailbox password, checked by the same function as
 * at /mailbox/login (limits, minimum time, audit of failures). A right password without a
 * role or release gets the no-access page and no session; with both, an admin session
 * begun by `mailbox`, the address also in the session's mailbox column so a password
 * change, a deactivation or a deletion of the mailbox ends it.
 */
async function loginSubmit(ctx: Ctx): Promise<void> {
  const { config, db } = ctx.deps;
  if (!adminSigninOn(config)) return adminNotSetUp(ctx);
  if (!config.adminMailboxSignin) throw new HttpError(404, 'error.404.generic');
  const returnTo = safeReturnTo(ctx.field('next'));
  const r = await checkMailboxPassword(ctx, 'admin');
  if (!r.ok) {
    if (r.reason === 'unavailable') {
      return loginPage(ctx, workerErrorStatus(r.code), returnTo, { tone: 'error', key: workerErrorKey(r.code), testid: 'admin-login-unavailable' });
    }
    return loginPage(ctx, 401, returnTo, { tone: 'error', key: 'mlogin.failed', testid: 'admin-login-failed' });
  }
  const email = r.address;
  const role = resolveAdmin(db, email).kind;
  const refuse = (detail: string) => audit(db, ctx.now, { actor: email, role, ip: ctx.ip, action: 'admin.signin', target: email, outcome: 'refused', detail });
  if (role === 'none') {
    refuse('mailbox:no_role');
    return noAccessPage(ctx, 'mailbox_no_role', email);
  }
  if (!mailboxSigninAllowed(db, config, email)) {
    refuse('mailbox:not_released');
    return noAccessPage(ctx, 'not_released', email);
  }
  ctx.beginSession('admin', { adminEmail: email, mailbox: email, data: { via: 'mailbox' } });
  audit(db, ctx.now, { actor: email, role, ip: ctx.ip, action: 'admin.signin', target: email, outcome: 'ok', detail: 'mailbox' });
  ctx.res.redirect(303, returnTo);
}

/** GET /admin/login/service: the service's button on the sign-in page leads here. */
async function loginService(ctx: Ctx): Promise<void> {
  const { config } = ctx.deps;
  if (!adminSigninOn(config)) return adminNotSetUp(ctx);
  if (config.adminSignin === 'off') throw new HttpError(404, 'error.404.generic');
  const returnTo = safeReturnTo(ctx.query('next'));
  if (ctx.session?.kind === 'admin') {
    ctx.res.redirect(303, returnTo);
    return;
  }
  await startService(ctx, returnTo);
}

/** Send the browser to the sign-in service (mode stack or oidc). */
async function startService(ctx: Ctx, returnTo: string): Promise<void> {
  const { signin } = ctx.deps;
  if (!signin.available()) return signinUnavailable(ctx);
  // The pending sign-in lives in an anonymous session; any other kind ends here.
  if (ctx.session?.kind !== 'anon') ctx.beginSession('anon');
  const session = ctx.session!;
  let url: string;
  try {
    url = await signin.start(objectStore(session.data, TX_KEY), returnTo);
  } catch (err) {
    ctx.log.warn('sign-in could not start', { errorCode: isOidcError(err) ? err.code : 'unknown' });
    return signinUnavailable(ctx);
  }
  ctx.sessions.saveData(session);
  ctx.res.redirect(303, url);
}

async function callback(ctx: Ctx): Promise<void> {
  const { signin, db, config } = ctx.deps;
  if (!adminSigninOn(config)) return adminNotSetUp(ctx);
  if (config.adminSignin === 'off') throw new HttpError(404, 'error.404.generic');
  const session = ctx.session;
  if (!session || session.kind !== 'anon') {
    ctx.log.warn('sign-in callback without a pending sign-in');
    return signinFailed(ctx);
  }
  let result;
  try {
    result = await signin.finish(objectStore(session.data, TX_KEY), ctx.req.query as Record<string, unknown>);
  } catch (err) {
    ctx.sessions.saveData(session);
    const code = isOidcError(err) ? err.code : 'unknown';
    ctx.log.warn('sign-in callback refused', { code, httpStatus: isOidcError(err) ? (err.status ?? null) : null });
    audit(db, ctx.now, { actor: '', role: 'none', ip: ctx.ip, action: 'admin.signin', target: '', outcome: 'failed', detail: code });
    if (code === 'discovery_failed') return signinUnavailable(ctx);
    return signinFailed(ctx);
  }
  ctx.sessions.saveData(session);
  const email = normalize(String(result.claims.email ?? ''));
  // OIDC_EMAIL_VERIFIED=ignore (mode oidc only) tolerates a missing claim, for providers that
  // never send it; a claim that is there and not true is refused in both settings
  const verified = result.claims.email_verified;
  const unverified = verified === undefined ? config.oidcEmailVerified === 'required' : verified !== true;
  if (unverified || email === '') {
    ctx.log.info('sign-in without a confirmed address');
    audit(db, ctx.now, { actor: email, role: 'none', ip: ctx.ip, action: 'admin.signin', target: email, outcome: 'refused', detail: 'email_not_verified' });
    return noAccessPage(ctx, 'unverified');
  }
  const returnTo = safeReturnTo(result.transaction.returnTo ?? '/admin');
  // the issuer is kept so a change of ADMIN_SIGNIN or OIDC_ISSUER ends the session
  ctx.beginSession('admin', { adminEmail: email, adminSub: String(result.claims.sub ?? ''), data: { via: 'service', issuer: config.oidcIssuer } });
  audit(db, ctx.now, { actor: email, role: resolveAdmin(db, email).kind, ip: ctx.ip, action: 'admin.signin', target: email, outcome: 'ok', detail: 'service' });
  ctx.res.redirect(303, returnTo);
}

async function logout(ctx: Ctx): Promise<void> {
  const wasAdmin = ctx.session?.kind === 'admin';
  const email = ctx.session?.adminEmail ?? '';
  // a session begun with the mailbox password ends in the portal only
  const viaService = ctx.session !== null && sessionVia(ctx.session) === 'service' && ctx.deps.config.adminSignin !== 'off';
  // the role the session had, read before ending it (ending it clears the principal)
  const role = ctx.principal?.kind ?? 'none';
  ctx.endSession();
  if (!wasAdmin) {
    ctx.res.redirect(303, '/');
    return;
  }
  audit(ctx.deps.db, ctx.now, { actor: email, role, ip: ctx.ip, action: 'admin.signout', target: email, outcome: 'ok' });
  let target = '/';
  if (viaService) {
    try {
      target = await ctx.deps.signin.logoutUrl();
    } catch (err) {
      ctx.log.warn('stack logout URL unavailable; signed out of the portal only', { errorCode: isOidcError(err) ? err.code : 'unknown' });
    }
  }
  ctx.res.redirect(303, target);
}

export const adminAuthRoutes: RouteSpec[] = [
  { method: 'GET', path: '/admin/login', role: 'public', handler: login },
  { method: 'POST', path: '/admin/login', role: 'public', handler: loginSubmit },
  { method: 'GET', path: '/admin/login/service', role: 'public', handler: loginService },
  { method: 'GET', path: '/admin/callback', role: 'public', handler: callback },
  { method: 'POST', path: '/admin/logout', role: 'public', handler: logout },
];
