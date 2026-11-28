import { withOperator, type InstanceNames, type Lang } from '../i18n/index.js';
import { html, type SafeHtml } from './html.js';
import { PORTAL_VERSION } from '../version.js';

/** The version as a query on the asset URLs (since 0.3.0): an update arrives without a hard reload. */
const ASSET_VERSION = encodeURIComponent(PORTAL_VERSION);

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface NavItem {
  href: string;
  labelKey: string;
  testid: string;
  current: boolean;
}

export interface LayoutModel {
  lang: Lang;
  t: Translate;
  serverLabel: string;
  /** OPERATOR_NAME and SIGNIN_NAME, for the header and the footer. */
  names: InstanceNames;
  title: string;
  body: SafeHtml;
  /** Path of this page without query, for the language switch. */
  currentPath: string;
  /** Who is signed in, shown in the header with a sign-out button. */
  who?: { label: string; logoutAction: string; csrf: string; testid: string };
  nav?: NavItem[];
  /** Notices above the content. */
  banners?: SafeHtml[];
  wide?: boolean;
}

function langSwitch(m: LayoutModel): SafeHtml {
  const items = (['de', 'en'] as const).map((l) =>
    l === m.lang
      ? html`<span class="lang-current" aria-current="true" lang="${l}">${l.toUpperCase()}</span>`
      : html`<a href="${m.currentPath}?lang=${l}" hreflang="${l}" lang="${l}" data-testid="lang-${l}" title="${m.t(`lang.${l}`)}">${l.toUpperCase()}</a>`,
  );
  return html`<nav class="lang" aria-label="${m.t('lang.label')}">${items}</nav>`;
}

function navBar(m: LayoutModel): SafeHtml {
  if (!m.nav?.length && !m.who) return html``;
  const links = (m.nav ?? []).map(
    (n) =>
      html`<a href="${n.href}" data-testid="${n.testid}" aria-current="${n.current ? 'page' : 'false'}">${m.t(n.labelKey)}</a>`,
  );
  const who = m.who
    ? html`<form method="post" action="${m.who.logoutAction}" class="who" data-testid="${m.who.testid}">
        <input type="hidden" name="_csrf" value="${m.who.csrf}">
        <span class="who-name">${m.who.label}</span>
        <button type="submit" class="link-button" data-testid="logout-button">${m.t('nav.logout')}</button>
      </form>`
    : html``;
  return html`<div class="subnav"><div class="wrap${m.wide ? ' wide' : ''}"><nav class="sections" aria-label="${m.t('nav.sections')}">${links}</nav>${who}</div></div>`;
}

/** The frame of every page: header, language switch, optional navigation, content. */
export function layout(m: LayoutModel): SafeHtml {
  const header = withOperator(m.lang, m.names, 'app.header', { label: m.serverLabel });
  const operatorLine = m.names.operatorName ? html`<span data-testid="footer-operator">${withOperator(m.lang, m.names, 'app.footer')}</span> ` : html``;
  return html`<!doctype html>
<html lang="${m.lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>${m.title} – ${header}</title>
<link rel="stylesheet" href="/assets/style.css?v=${ASSET_VERSION}">
<link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
<script src="/assets/app.js?v=${ASSET_VERSION}" defer></script>
</head>
<body>
<a class="skip" href="#main">${m.t('nav.skip')}</a>
<header class="site">
  <div class="wrap${m.wide ? ' wide' : ''} bar">
    <a class="brand" href="/" data-testid="brand"><img src="/assets/icon.svg" alt="" width="28" height="28"><span>${header}</span></a>
    ${langSwitch(m)}
  </div>
  ${navBar(m)}
</header>
<main id="main" class="wrap${m.wide ? ' wide' : ''}">
${m.banners ?? []}
${m.body}
</main>
<footer class="site-footer"><div class="wrap${m.wide ? ' wide' : ''}"><p>${operatorLine}${m.t('app.footer')}</p></div></footer>
<p id="busy-status" class="visually-hidden" role="status" data-testid="busy-status" data-busy-text="${m.t('busy.sending')}"></p>
</body>
</html>`;
}
