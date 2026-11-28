/**
 * Sign in to the portal as a person of the sign-in stand-in, the way a browser does:
 * GET /admin/login → 302 to signin.test → pick the person → 302 to /admin/callback →
 * the portal sets `__Host-mailadmin` → /admin. Plus control of the stand-in.
 */
import { ENV } from './env.js';
import { csrfFrom, HttpClient, unescapeHtml, type Res } from './http.js';

export type { Res } from './http.js';

export interface Session {
  readonly client: HttpClient;
  get(path: string): Promise<Res>;
  /**
   * POST a form; fetches the `_csrf` token from `csrfPage` (default: `path` itself) first.
   * `follow: false` returns the first answer without following a redirect.
   */
  post(path: string, form: Record<string, string>, opts?: { csrfPage?: string; follow?: boolean; headers?: Record<string, string> }): Promise<Res>;
  /** The CSRF token of this session, read from a page that has a form (default `/forgot`). */
  csrf(page?: string): Promise<string>;
}

export function newSession(base: string = ENV.portalUrl): Session {
  const client = new HttpClient(base);
  const csrf = async (page = '/forgot'): Promise<string> => {
    const r = await client.get(page);
    const token = csrfFrom(r.body);
    if (token === null) throw new Error(`no _csrf field on ${page} (status ${r.status})`);
    return token;
  };
  return {
    client,
    get: (path) => client.get(path),
    csrf,
    async post(path, form, opts = {}) {
      const token = await csrf(opts.csrfPage ?? path);
      return client.postForm(path, { ...form, _csrf: token }, { follow: opts.follow, headers: opts.headers });
    },
  };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Walks the full admin sign-in. Throws when it does not end on the portal with a session. */
export async function signInAs(email: string, session: Session = newSession()): Promise<Session> {
  const { client } = session;
  const start = await client.request('GET', '/admin/login');
  if (!start.url.startsWith(ENV.signinPublicUrl)) {
    throw new Error(`/admin/login did not lead to the sign-in stand-in (ended at ${start.url}, status ${start.status})`);
  }
  const link = new RegExp(`data-email="${escapeRe(email)}"\\s+href="([^"]+)"`).exec(start.body)?.[1];
  if (!link) throw new Error(`${email} is not offered on the sign-in page`);
  const done = await client.get(new URL(unescapeHtml(link), start.url).toString());
  if (!done.url.startsWith(client.base)) throw new Error(`sign-in did not return to the portal (ended at ${done.url})`);
  if (!client.jar.get(new URL(client.base).hostname, '__Host-mailadmin')) throw new Error('no __Host-mailadmin cookie after sign-in');
  return session;
}

/**
 * The sign-in of a person the portal must not let in (`email_verified: false`): walks the
 * same way and returns the session as it is afterwards, plus the page it ended on.
 */
export async function attemptSignIn(email: string, session: Session = newSession()): Promise<{ session: Session; end: Res }> {
  const { client } = session;
  const start = await client.request('GET', '/admin/login');
  const link = new RegExp(`data-email="${escapeRe(email)}"\\s+href="([^"]+)"`).exec(start.body)?.[1];
  if (!link) throw new Error(`${email} is not offered on the sign-in page`);
  const end = await client.get(new URL(unescapeHtml(link), start.url).toString());
  return { session, end };
}

/* ------------------------------------------------------------------ stand-in control */

async function control(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${ENV.signinControlUrl}/_control/${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`signin control ${path}: ${res.status}`);
  return res.json();
}

export type SigninMode = 'up' | 'down' | 'hang' | 'error';

export const signinControl = {
  state: () => control('GET', 'state'),
  mode: (mode: SigninMode) => control('POST', 'mode', { mode }),
  /** emailVerified false: unconfirmed; null: no `email_verified` claim at all (v0.3). */
  addPerson: (p: { email: string; emailVerified?: boolean | null; sub?: string; name?: string }) => control('POST', 'people', p),
  reset: (keepClient = true) => control('POST', 'reset', { keepClient }),
  /** v0.3: registration calls since the stand-in started, by app id and by caller IP (never reset). */
  registrationCount: async (): Promise<{ total: number; byApp: Record<string, number>; byIp: Record<string, number> }> =>
    (await control('GET', 'state')).registrationCount,
};
