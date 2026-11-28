import { html, type SafeHtml } from './html.js';
import type { Translate } from './layout.js';

export type PasswordError = 'shape' | 'is_address' | 'common' | 'mismatch';

/**
 * New password twice, the rules as a hint, and the error of the last attempt.
 * `required: false` where the fields are one choice among others (create, restore).
 */
export function passwordFields(t: Translate, error: PasswordError | null, opts: { idPrefix?: string; required?: boolean } = {}): SafeHtml {
  const id = (s: string) => `${opts.idPrefix ?? ''}${s}`;
  const required = opts.required ?? true;
  return html`<div class="field">
    <label for="${id('password')}">${t('field.newpassword')}</label>
    <input type="password" id="${id('password')}" name="password" ${required ? 'required' : ''} minlength="12" maxlength="128" autocomplete="new-password" aria-invalid="${error ? 'true' : 'false'}" aria-describedby="${error ? `${id('password-rules')} ${id('password-error')}` : id('password-rules')}" data-testid="password-new">
    <p class="hint" id="${id('password-rules')}">${t('password.rules')}</p>
  </div>
  <div class="field">
    <label for="${id('password2')}">${t('field.newpassword2')}</label>
    <input type="password" id="${id('password2')}" name="password2" ${required ? 'required' : ''} minlength="12" maxlength="128" autocomplete="new-password" data-testid="password-again">
  </div>
  ${error ? html`<p class="field-error" id="${id('password-error')}" data-testid="password-error-${error}">${t(`password.error.${error}`)}</p>` : ''}`;
}

/** A link shown once for copying (admin-issued links). */
export function oneTimeLink(t: Translate, url: string, o: { sentTo: string | null; hours: number }): SafeHtml {
  return html`<section class="panel" data-testid="admin-link-panel">
  <h2>${t('adminlink.title')}</h2>
  <p>${t('adminlink.text', { hours: o.hours })}</p>
  <div class="record"><code id="admin-link" class="secret-link" data-testid="admin-link">${url}</code><button type="button" class="copy button small secondary" data-copy-target="admin-link" data-copied="${t('copy.done')}" hidden>${t('copy')}</button></div>
  ${o.sentTo ? html`<p data-testid="admin-link-sent">${t('adminlink.sent', { masked: o.sentTo })}</p>` : ''}
  <p class="hint">${t('adminlink.once')}</p>
</section>`;
}
