import { domainOf, isSafeAddress, normalize } from '@mailadmin/contract';
import type { Ctx, RouteSpec } from '../http/routes.js';
import type { ClientEndpoint } from '../config.js';
import { html, join, type SafeHtml } from '../views/html.js';
import { csrfField } from '../views/common.js';
import { sendPage } from './render.js';
import { clientSettings, SIGN_PER_MINUTE } from '../setup/settings.js';
import { buildAppleProfile, profileFileName } from '../setup/apple.js';
import { allow, clientKey, retryAfterSeconds } from '../policy/ratelimit.js';
import { SYSTEM_ACTOR } from '../auth/actor.js';
import { WorkerCallError } from '../worker/client.js';

type Service = 'imap' | 'pop3' | 'smtp' | 'sieve';

/** What the Apple section says above its form after a POST that gave no profile. */
export type AppleNotice = { kind: 'refused' } | { kind: 'later' } | { kind: 'limited'; minutes: number };

export interface SetupView {
  notice?: AppleNotice;
  /** A refused request (429) reads the signing status only from the cache: no worker call. */
  cachedOnly?: boolean;
  /** What was typed, shown again after a refusal. */
  address?: string;
  displayName?: string;
}

/**
 * What the Apple section says about signing: the signer only as the worker
 * reported it, "not signed" when the profile will go out unsigned, and nothing when signing
 * is possible but the worker named no signer. `read` asks the worker when nothing is cached;
 * `cached` (a refused request) never does, and says nothing when nothing is cached.
 */
export type SigningHint = { kind: 'signed'; signer: string } | { kind: 'unsigned' } | null;

export async function signingHint(ctx: Ctx, mode: 'read' | 'cached'): Promise<SigningHint> {
  if (ctx.deps.config.appleProfileSigning === 'off') return { kind: 'unsigned' };
  const status = mode === 'read' ? await ctx.deps.signing.get(ctx.reqId) : ctx.deps.signing.peek();
  if (status === null) return mode === 'read' ? { kind: 'unsigned' } : null;
  if (!status.possible) return { kind: 'unsigned' };
  return status.signer ? { kind: 'signed', signer: status.signer } : null;
}

function endpointBlock(ctx: Ctx, service: Service, server: string, e: ClientEndpoint, recommend: boolean): SafeHtml {
  const recommended = recommend ? html`<p><span class="badge badge-green" data-testid="setup-${service}-recommended">${ctx.t('setup.recommended')}</span></p>` : html``;
  return html`<li data-testid="setup-${service}-${e.port}">
      ${recommended}
      <dl class="kv">
        <dt>${ctx.t('setup.field.server')}</dt><dd><code>${server}</code></dd>
        <dt>${ctx.t('setup.field.port')}</dt><dd>${e.port}</dd>
        <dt>${ctx.t('setup.field.security')}</dt><dd>${ctx.t(`setup.security.${e.security}`)}</dd>
        <dt>${ctx.t('setup.field.auth')}</dt><dd>${ctx.t('setup.auth.password')}</dd>
        <dt>${ctx.t('setup.field.username')}</dt><dd>${ctx.t('setup.username.value')}</dd>
      </dl>
    </li>`;
}

function serviceBlock(ctx: Ctx, service: Service, server: string, list: ClientEndpoint[], withHint: boolean): SafeHtml {
  if (list.length === 0) return html``;
  const hint = withHint ? html`<p class="hint">${ctx.t(`setup.service.${service}.hint`)}</p>` : html``;
  return html`<section class="panel" data-testid="setup-${service}">
    <h3>${ctx.t(`setup.service.${service}`)}</h3>
    ${hint}
    <ul class="endpoints">
      ${join(list.map((e, i) => endpointBlock(ctx, service, server, e, i === 0 && list.length > 1)))}
    </ul>
  </section>`;
}

function appleNotice(ctx: Ctx, notice: AppleNotice | undefined): SafeHtml {
  if (!notice) return html``;
  if (notice.kind === 'refused') return html`<div class="banner banner-warn" role="alert" data-testid="setup-apple-refused"><p>${ctx.t('setup.apple.refused')}</p></div>`;
  if (notice.kind === 'later') return html`<div class="banner banner-warn" role="alert" data-testid="setup-apple-later"><p>${ctx.t('setup.apple.later')}</p></div>`;
  return html`<div class="banner banner-warn" role="alert" data-testid="setup-limited"><p>${ctx.t('setup.limited', { minutes: notice.minutes })}</p></div>`;
}

/** The page `/setup`. Public; its only form is the Apple profile's. */
export async function setupPage(ctx: Ctx, status: number, view: SetupView = {}): Promise<void> {
  const { config } = ctx.deps;
  const s = clientSettings(config);
  const hint = await signingHint(ctx, view.cachedOnly ? 'cached' : 'read');
  const signing =
    hint === null
      ? html``
      : hint.kind === 'signed'
        ? html`<p class="hint" data-testid="setup-apple-signed">${ctx.t('setup.apple.signed', { signer: hint.signer })}</p>`
        : html`<p class="hint" data-testid="setup-apple-unsigned">${ctx.t('setup.apple.unsigned')}</p>`;
  const webmail = config.webmailUrl ? html` <a href="${config.webmailUrl}" data-testid="setup-webmail">${ctx.t('setup.webmail')}</a>` : html``;
  const body = html`<div class="page-head">
  <h1>${ctx.t('setup.title')}</h1>
  <p class="lead">${ctx.t('setup.lead', { label: config.serverLabel })}</p>
</div>
<section class="panel" data-testid="setup-account">
  <h2>${ctx.t('setup.account.title')}</h2>
  <p>${ctx.t('setup.account.text')}</p>
  <p class="links"><a href="/forgot" data-testid="setup-forgot">${ctx.t('start.forgot.title')}</a>${webmail}</p>
</section>
<section class="panel" id="apple" data-testid="setup-apple">
  <h2>${ctx.t('setup.apple.title')}</h2>
  <p>${ctx.t('setup.apple.text')}</p>
  ${signing}
  ${appleNotice(ctx, view.notice)}
  <form method="post" action="/setup/apple" class="form" data-testid="setup-apple-form">
    ${csrfField(ctx.csrfToken())}
    <div class="field">
      <label for="apple-address">${ctx.t('field.mailbox')}</label>
      <input type="email" id="apple-address" name="address" required maxlength="254" autocomplete="email" inputmode="email" autocapitalize="none" spellcheck="false" value="${view.address ?? ''}" data-testid="setup-apple-address">
    </div>
    <div class="field">
      <label for="apple-name">${ctx.t('setup.apple.name')}</label>
      <input type="text" id="apple-name" name="displayName" maxlength="100" autocomplete="name" value="${view.displayName ?? ''}" aria-describedby="apple-name-hint" data-testid="setup-apple-name">
      <p class="hint" id="apple-name-hint">${ctx.t('setup.apple.name.hint')}</p>
    </div>
    <div class="actions"><button class="button" type="submit" data-testid="setup-apple-submit">${ctx.t('setup.apple.submit')}</button></div>
  </form>
  <p class="hint" data-testid="setup-apple-after">${ctx.t('setup.apple.after')}</p>
</section>
<section class="panel" data-testid="setup-other">
  <h2>${ctx.t('setup.other.title')}</h2>
  <p>${ctx.t('setup.other.text')}</p>
</section>
<h2>${ctx.t('setup.manual.title')}</h2>
<p>${ctx.t('setup.manual.text')}</p>
${serviceBlock(ctx, 'imap', s.server, s.imap, false)}
${serviceBlock(ctx, 'pop3', s.server, s.pop3, true)}
${serviceBlock(ctx, 'smtp', s.server, s.smtp, true)}
${serviceBlock(ctx, 'sieve', s.server, s.sieve, true)}`;
  sendPage(ctx, status, ctx.t('setup.title'), body);
}

async function setupGet(ctx: Ctx): Promise<void> {
  await setupPage(ctx, 200);
}

/** Longest name a recipient sees, in characters (code points), not UTF-16 units. */
const DISPLAY_NAME_MAX = 100;
/**
 * Refused in a display name: control characters (they would end a header line), the
 * noncharacters U+FFFE and U+FFFF (a device rejects the profile) and the bidi controls
 * U+202A–202E and U+2066–2069 (a name that reads backwards).
 */
const REFUSED_CHARS = /[\p{Cc}\p{Zl}\p{Zp}\uFFFE\uFFFF\u202A-\u202E\u2066-\u2069]/u;
function echo(value: string, max: number): string {
  return [...value.replace(new RegExp(REFUSED_CHARS.source, 'gu'), ' ')].slice(0, max).join('');
}
/** profile.sign is quick; a slow worker must not hold the download for 70 s. */
const SIGN_TIMEOUT_MS = 10_000;

/**
 * Count one public request of this client address in `bucket`. When the
 * limit is reached, set `Retry-After` and return the seconds to wait.
 */
export function setupLimited(ctx: Ctx, bucket: string): number | null {
  const { config, db } = ctx.deps;
  if (allow(db, bucket, clientKey(ctx.ip), config.setupPerIp, config.setupWindowSeconds, ctx.now)) return null;
  const wait = retryAfterSeconds(db, bucket, clientKey(ctx.ip), config.setupWindowSeconds, ctx.now);
  ctx.res.setHeader('Retry-After', String(wait));
  return wait;
}

/**
 * The worker's answer as a signature of exactly this profile, or null: base64 of
 * DER that starts with a SEQUENCE (0x30) and, the signature not being detached, carries the
 * profile's own bytes inside.
 */
export function signatureOf(answer: unknown, unsigned: Buffer): Buffer | null {
  if (typeof answer !== 'string') return null;
  const der = Buffer.from(answer, 'base64');
  if (der.length <= unsigned.length || der[0] !== 0x30 || !der.includes(unsigned)) return null;
  return der;
}

/**
 * The profile's bytes: signed by the worker when it can, else the XML as it is. A sign
 * that fails or answers no signature of this profile drops the cached status;
 * either way one warn line, and the client's own line stays at debug.
 */
async function profileBytes(ctx: Ctx, profile: string): Promise<Buffer> {
  const unsigned = Buffer.from(profile, 'utf8');
  const { signing, config } = ctx.deps;
  if (config.appleProfileSigning === 'off') return unsigned;
  const status = await signing.get(ctx.reqId);
  if (!status?.possible) return unsigned;
  const ticket = signing.takeSign();
  if (!ticket.ok) {
    if (ticket.warn) ctx.log.warn('apple profile sent unsigned', { errorCode: null, reason: 'sign_limit', limitPerMinute: SIGN_PER_MINUTE });
    return unsigned;
  }
  let failure: { errorCode: string; reason: string | null };
  try {
    const { signed } = await ctx.deps.worker.call('profile.sign', SYSTEM_ACTOR, { profile }, ctx.reqId, { timeoutMs: SIGN_TIMEOUT_MS, quiet: true });
    const der = signatureOf(signed, unsigned);
    if (der) return der;
    failure = { errorCode: 'INVALID_ANSWER', reason: 'no_signature_of_this_profile' };
  } catch (err) {
    failure = {
      errorCode: err instanceof WorkerCallError ? err.code : 'INVALID_ANSWER',
      reason: err instanceof WorkerCallError && typeof err.details?.reason === 'string' ? err.details.reason : null,
    };
  }
  signing.forget();
  ctx.log.warn('apple profile sent unsigned', failure);
  return unsigned;
}

/**
 * POST /setup/apple: a profile for an address whose domain is on this
 * server. Whether the mailbox exists is neither checked nor told; every refusal is the
 * same message.
 */
async function appleSubmit(ctx: Ctx): Promise<void> {
  const raw = { address: ctx.field('address'), displayName: ctx.field('displayName') };
  /** What goes back into the form: shortened, control characters out. */
  const typed = { address: echo(raw.address, 320), displayName: echo(raw.displayName, 200) };
  const wait = setupLimited(ctx, 'setup-apple');
  if (wait !== null) return setupPage(ctx, 429, { notice: { kind: 'limited', minutes: Math.ceil(wait / 60) }, cachedOnly: true, ...typed });
  const address = normalize(raw.address);
  const displayName = raw.displayName.trim();
  const refused = (): Promise<void> => setupPage(ctx, 200, { notice: { kind: 'refused' }, ...typed });
  if (!isSafeAddress(address) || [...displayName].length > DISPLAY_NAME_MAX || REFUSED_CHARS.test(displayName)) return refused();
  let hosted: boolean;
  try {
    hosted = await ctx.deps.hosted.has(domainOf(address), ctx.reqId);
  } catch (err) {
    ctx.log.warn('setup: no domain list', { errorCode: err instanceof WorkerCallError ? err.code : 'ERROR' });
    return setupPage(ctx, 503, { notice: { kind: 'later' }, ...typed });
  }
  if (!hosted) return refused();
  const { config } = ctx.deps;
  const profile = buildAppleProfile(clientSettings(config), config.operatorName, { address, displayName, lang: ctx.lang });
  const bytes = await profileBytes(ctx, profile);
  ctx.res.status(200);
  ctx.res.setHeader('Content-Type', 'application/x-apple-aspen-config');
  ctx.res.setHeader('Content-Disposition', `attachment; filename="${profileFileName(address)}"`);
  ctx.res.setHeader('Cache-Control', 'no-store');
  ctx.res.end(bytes);
}

export function setupRoutes(): RouteSpec[] {
  return [
    { method: 'GET', path: '/setup', role: 'public', handler: setupGet },
    { method: 'POST', path: '/setup/apple', role: 'public', handler: appleSubmit },
  ];
}
