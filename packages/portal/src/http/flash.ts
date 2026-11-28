import type { Ctx } from './routes.js';
import { html, type SafeHtml } from '../views/html.js';

/** A one-time message after a redirect (post/redirect/get), kept in the session. */
export interface Flash {
  tone: 'ok' | 'error' | 'warn' | 'info';
  key: string;
  vars?: Record<string, string | number>;
  testid: string;
}

export function setFlash(ctx: Ctx, flash: Flash): void {
  if (!ctx.session) return;
  ctx.session.data.flash = flash;
  ctx.sessions.saveData(ctx.session);
}

export function takeFlash(ctx: Ctx): Flash | null {
  const f = ctx.session?.data.flash as Flash | undefined;
  if (!f || !ctx.session) return null;
  delete ctx.session.data.flash;
  ctx.sessions.saveData(ctx.session);
  return f;
}

export function flashHtml(ctx: Ctx, f: Flash | null | undefined): SafeHtml {
  if (!f) return html``;
  return html`<div class="flash flash-${f.tone}" role="${f.tone === 'error' ? 'alert' : 'status'}" data-testid="${f.testid}"><p>${ctx.t(f.key, f.vars)}</p></div>`;
}
