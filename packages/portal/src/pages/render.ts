import type { Ctx } from '../http/routes.js';
import { layout, type NavItem } from '../views/layout.js';
import type { SafeHtml } from '../views/html.js';
import { messageBody } from '../views/common.js';

export interface PageOptions {
  wide?: boolean;
  banners?: SafeHtml[];
}

function adminNav(ctx: Ctx): NavItem[] {
  const p = ctx.principal;
  if (!p || (p.kind !== 'server_admin' && p.kind !== 'domain_admin')) return [];
  const path = ctx.req.path;
  const item = (href: string, labelKey: string, testid: string): NavItem => ({
    href,
    labelKey,
    testid,
    current: href === '/admin' ? path === '/admin' : path === href || path.startsWith(href + '/'),
  });
  const items = [item('/admin', 'nav.overview', 'nav-overview'), item('/admin/domains', 'nav.domains', 'nav-domains')];
  if (p.kind === 'server_admin') {
    items.push(
      item('/admin/fail2ban', 'nav.fail2ban', 'nav-fail2ban'),
      item('/admin/admins', 'nav.admins', 'nav-admins'),
      item('/admin/audit', 'nav.audit', 'nav-audit'),
    );
  }
  return items;
}

/** Render a full page and send it. */
export function sendPage(ctx: Ctx, status: number, title: string, body: SafeHtml, opts: PageOptions = {}): void {
  const p = ctx.principal;
  let who;
  if (ctx.session?.kind === 'admin') {
    who = { label: ctx.session.adminEmail ?? '', logoutAction: '/admin/logout', csrf: ctx.csrfToken(), testid: 'admin-logout-form' };
  } else if (ctx.session?.kind === 'mailbox') {
    who = { label: ctx.session.mailbox ?? '', logoutAction: '/mailbox/logout', csrf: ctx.csrfToken(), testid: 'mailbox-logout-form' };
  }
  const page = layout({
    lang: ctx.lang,
    t: ctx.t,
    serverLabel: ctx.deps.config.serverLabel,
    names: ctx.deps.config,
    title,
    body,
    currentPath: ctx.req.path,
    who,
    nav: p ? adminNav(ctx) : [],
    banners: opts.banners,
    wide: opts.wide ?? (p?.kind === 'server_admin' || p?.kind === 'domain_admin'),
  });
  ctx.res.status(status).type('html').send(page.value);
}

/** A page with one message, e.g. an error. */
export function sendMessage(
  ctx: Ctx,
  status: number,
  opts: { titleKey: string; textKey: string; vars?: Record<string, string | number>; testid: string; tone?: 'info' | 'error' | 'ok'; actions?: SafeHtml },
): void {
  sendPage(ctx, status, ctx.t(opts.titleKey, opts.vars), messageBody(ctx.t, opts));
}
