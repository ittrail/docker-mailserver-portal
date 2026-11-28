/**
 * v0.3: what the tests of the sign-in modes, the quota and the budget share.
 *
 * Every name below is marked `source` (read in packages/portal/src). A name that changes is
 * changed here only.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { newSession, type Session } from './signin.js';
import { has } from './portal.js';
import { unescapeHtml, type Res } from './http.js';
import { ENV } from './env.js';

/* ------------------------------------------------------------------ names */

export const PH = {
  /* /admin/login — source: packages/portal/src/pages/admin-auth.ts */
  loginService: 'admin-login-service', // source: the service's button on the page with both ways
  loginServicePath: '/admin/login/service', // source: GET, public
  loginForm: 'admin-login-form', // source
  loginOr: 'admin-login-or', // source
  loginFields: (address: string, password: string) => ({ address, password }), // source: name="address", name="password"
  noAccess: 'no-access', // source (unchanged since 0.1)
  /** source (pages/admin-auth.ts): the no-access sentence that a server admin has to release this way (reason not_released). */
  noAccessRelease: 'no-access-not-released',
  /** source: the both-off warning in the log (main.ts). */
  bothOffWarning: /no admin sign-in is switched on/,

  /* quota per mailbox — source: pages/admin-mailboxes.ts, views/size.ts */
  /** source: the size form on the mailbox detail page. */
  quotaForm: 'quota-form',
  /** source: the "remove" form next to it (only while the mailbox has its own limit). */
  quotaRemoveForm: 'quota-remove-form',
  /** source: field names of the size input (parseSize(text, unit)); units MB and GB. */
  quotaFields: (size: string, unit: 'MB' | 'GB') => ({ size, unit }),
  /** source: flash after a set / a removal. */
  quotaFlashSet: 'flash-quota-set',
  quotaFlashRemoved: 'flash-quota-removed',
  /** source: the size input in the create form (fields size and unit as above). */
  createQuotaInput: 'create-size',
  /** source (pages/selfservice.ts): the usage panel on the owner's page /mailbox. */
  ownerUsage: 'mailbox-usage',

  /* budget per domain — source: pages/admin-domains.ts */
  /** source: the storage block on the domain page. */
  storageBlock: 'storage-block',
  /** source: the budget form (server admins only). */
  budgetForm: 'budget-form',
  /** source: field names of the budget input; an empty size clears the budget (flash-budget-cleared). */
  budgetFields: (size: string, unit: 'MB' | 'GB') => ({ size, unit }),

  /* releasing the mailbox password — source: pages/admin-admins.ts */
  /** source: the dialog of GET /admin/admins/mailbox-signin?email=… */
  releaseDialog: 'mailbox-signin-dialog',
  /** source: field names of POST /admin/admins/mailbox-signin. `mode` new or keep. */
  releaseFields: (email: string, mode: 'new' | 'keep', password = ''): Record<string, string> =>
    mode === 'new' ? { email, mode, password, password2: password } : { email, mode },
  /** source: field name of POST /admin/admins/mailbox-signin/remove. */
  revokeFields: (email: string) => ({ email }),
  /**
   * source: per address on /admin/admins, the release state badge; its data-state is released,
   * not_released, stale, bootstrap, no_mailbox or no_role: a stored release whose
   * address has no admin role any more.
   */
  releaseState: (email: string) => `mailbox-signin-state-${email}`,
  /** source: the link that opens the dialog for an address (only while not released or stale, and only with the switch on). */
  releaseOpen: (email: string) => `mailbox-signin-grant-${email}`,
  /** source: the "take back" form of a stored release; with the switch off the only action offered. */
  releaseRemove: (email: string) => `mailbox-signin-remove-${email}`,
  /** source: the sentence of the release section while ADMIN_MAILBOX_SIGNIN is off. */
  releaseSwitchOff: 'mailbox-signin-off',
} as const;

/** The session's runtimes (30 min idle, 8 h at most) are those of the service; not timed here. */
export const RELEASE_ROUTE = '/admin/admins/mailbox-signin';

/* ------------------------------------------------------------------ signing in */

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Whether this session is an admin session now: GET /admin answers 200 (no redirect to the sign-in). */
export async function isAdmin(s: Session): Promise<boolean> {
  const r = await s.client.raw('GET', '/admin');
  return r.status === 200;
}

/** The value of the session cookie this session holds (undefined: none). */
export function sessionCookie(s: Session): string | undefined {
  return s.client.jar.get(new URL(s.client.base).hostname, '__Host-mailadmin');
}

/**
 * POST /admin/login with the mailbox password, the token read from /admin/login. Returns
 * the first answer (no redirect followed) and the session afterwards.
 */
export async function passwordLogin(base: string, address: string, password: string, session: Session = newSession(base)): Promise<{ session: Session; res: Res }> {
  const res = await session.post('/admin/login', PH.loginFields(address, password), { csrfPage: '/admin/login', follow: false });
  return { session, res };
}

/** passwordLogin, and it must end in an admin session. */
export async function passwordSignIn(base: string, address: string, password: string): Promise<Session> {
  const { session, res } = await passwordLogin(base, address, password);
  assert.ok(res.status === 303 || res.status === 302, `${address}: POST /admin/login answered ${res.status}, expected a redirect into the admin pages`);
  assert.ok(await isAdmin(session), `${address}: no admin session after the mailbox password`);
  return session;
}

/**
 * The service's way on a portal that shows both ways (portal-both): /admin/login → the
 * service's button → the stand-in's page → the person's link → back at the portal.
 */
export async function serviceSignIn(email: string, session: Session): Promise<Session> {
  const { client } = session;
  const page = await client.get('/admin/login');
  assert.ok(has(page.body, PH.loginService), `no ${PH.loginService} on /admin/login (status ${page.status})`);
  const href = new RegExp(`href="([^"]+)"[^>]*data-testid="${PH.loginService}"|data-testid="${PH.loginService}"[^>]*href="([^"]+)"`).exec(page.body);
  const target = unescapeHtml(href?.[1] ?? href?.[2] ?? PH.loginServicePath);
  const start = await client.get(target);
  if (!start.url.startsWith(ENV.signinPublicUrl)) throw new Error(`the service's button did not lead to the stand-in (ended at ${start.url})`);
  const link = new RegExp(`data-email="${escapeRe(email)}"\\s+href="([^"]+)"`).exec(start.body)?.[1];
  if (!link) throw new Error(`${email} is not offered on the sign-in page`);
  const done = await client.get(new URL(unescapeHtml(link), start.url).toString());
  if (!done.url.startsWith(client.base)) throw new Error(`sign-in did not return to the portal (ended at ${done.url})`);
  if (!sessionCookie(session)) throw new Error('no __Host-mailadmin cookie after sign-in');
  return session;
}

/* ------------------------------------------------------------------ releasing */

/** A server admin releases `email` for the mailbox password. `password` only with mode new. */
export async function release(root: Session, email: string, mode: 'new' | 'keep', password = ''): Promise<Res> {
  return root.post(RELEASE_ROUTE, PH.releaseFields(email, mode, password), { csrfPage: `${RELEASE_ROUTE}?email=${encodeURIComponent(email)}` });
}

export async function revoke(root: Session, email: string): Promise<Res> {
  return root.post(`${RELEASE_ROUTE}/remove`, PH.revokeFields(email), { csrfPage: '/admin/admins' });
}

/** The `data-state` of an address's release badge on /admin/admins (undefined: no badge). */
export function releaseStateOf(body: string, email: string): string | undefined {
  const tag = new RegExp(`<[^>]*data-testid="${escapeRe(PH.releaseState(email))}"[^>]*>`).exec(body)?.[0];
  return tag ? /data-state="([^"]*)"/.exec(tag)?.[1] : undefined;
}

/* ------------------------------------------------------------------ uniform answers */

/** The body without what differs per request by design (CSRF field, CSP nonce); as security/10-uniform. */
export function normalized(body: string): string {
  return body.replace(/(name="_csrf"\s+value=")[^"]*"/g, '$1"').replace(/nonce="[^"]*"/g, 'nonce=""').replace(/'nonce-[^']*'/g, "'nonce-'");
}

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
}

export interface Sample { status: number; hash: string; ms: number; cookie: string | undefined }

/** One POST of a form with a fresh token of `s`; status, body hash, time, and the session cookie afterwards. */
export async function timedPost(s: Session, path: string, form: Record<string, string>, token: string): Promise<Sample> {
  const t0 = performance.now();
  const r = await s.client.postForm(path, { ...form, _csrf: token }, { follow: false });
  const ms = performance.now() - t0;
  return { status: r.status, hash: createHash('sha256').update(normalized(r.body)).digest('hex').slice(0, 16), ms, cookie: sessionCookie(s) };
}

/* ------------------------------------------------------------------ headers */

/** The header rules of security/50-headers for one page; returns what is wrong. */
export function headerProblems(where: string, r: Res): string[] {
  const h = r.headers;
  const wrong: string[] = [];
  const csp = h.get('content-security-policy') ?? '';
  if (!/default-src 'self'/.test(csp)) wrong.push(`${where}: CSP default-src: ${csp || 'none'}`);
  if (!/frame-ancestors 'none'/.test(csp)) wrong.push(`${where}: CSP frame-ancestors`);
  if (/'unsafe-inline'|'unsafe-eval'|\*/.test(csp)) wrong.push(`${where}: CSP allows unsafe-inline/eval or *`);
  if (h.get('x-content-type-options') !== 'nosniff') wrong.push(`${where}: X-Content-Type-Options ${h.get('x-content-type-options')}`);
  if (h.get('referrer-policy') !== 'no-referrer') wrong.push(`${where}: Referrer-Policy ${h.get('referrer-policy')}`);
  if (!/max-age=\d{7,}/.test(h.get('strict-transport-security') ?? '')) wrong.push(`${where}: HSTS ${h.get('strict-transport-security')}`);
  if (!/no-store/.test(h.get('cache-control') ?? '')) wrong.push(`${where}: Cache-Control ${h.get('cache-control')}`);
  return wrong;
}
