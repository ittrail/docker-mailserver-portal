import { html, type SafeHtml } from './html.js';
import type { Translate } from './layout.js';

/** A page that says one thing: a heading, a paragraph and optional actions. */
export function messageBody(
  t: Translate,
  opts: { titleKey: string; textKey: string; vars?: Record<string, string | number>; testid: string; tone?: 'info' | 'error' | 'ok'; actions?: SafeHtml },
): SafeHtml {
  return html`<section class="message message-${opts.tone ?? 'info'}" data-testid="${opts.testid}">
  <h1>${t(opts.titleKey, opts.vars)}</h1>
  <p>${t(opts.textKey, opts.vars)}</p>
  ${opts.actions ?? html`<p><a href="/" class="button secondary" data-testid="back-home">${t('error.back')}</a></p>`}
</section>`;
}

/** The hidden CSRF field every form carries. */
export function csrfField(token: string): SafeHtml {
  return html`<input type="hidden" name="_csrf" value="${token}">`;
}
