/**
 * Dex: walk its own sign-in page the way a browser does. Dex has one connector here
 * (the local password database), so its authorization URL leads straight to the password form
 * (`/dex/auth/local/login?…`, fields `login` and `password`); after the POST it goes through
 * `/dex/approval` (skipApprovalScreen) to the client's redirect URI with `code` and `state`.
 */
import { ENV } from './env.js';
import { HttpClient, unescapeHtml, type Res } from './http.js';
import raw from '../stack/seed/fixtures.json';
import type { Session } from './signin.js';

export interface DexUser {
  email: string;
  username: string;
  password: string;
}

export const DEX_USERS: readonly DexUser[] = raw.dexUsers;

export function dexPasswordOf(email: string): string {
  const u = DEX_USERS.find((x) => x.email === email);
  if (!u) throw new Error(`no Dex user ${email} in fixtures.json`);
  return u.password;
}

/** The action of Dex's password form on a page, or null when the page has none. */
export function dexLoginAction(page: Res): string | null {
  if (!/name="password"/.test(page.body) || !/name="login"/.test(page.body)) return null;
  const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/i.exec(page.body)?.[1] ?? /<form[^>]*action="([^"]+)"[^>]*method="post"/i.exec(page.body)?.[1];
  return action ? new URL(unescapeHtml(action), page.url).toString() : null;
}

/**
 * From an authorization URL to the redirect Dex sends back to the client, without following
 * that last one (`stopAt`: the client's redirect URI). Throws with the page Dex ended on when
 * it does not get there (a wrong password leaves Dex on its form).
 */
export async function dexLogin(client: HttpClient, authUrl: string, email: string, password: string, stopAt: string): Promise<URL> {
  let cur = await client.raw('GET', authUrl);
  let posted = false;
  for (let i = 0; i < 12; i++) {
    if (cur.status >= 300 && cur.status < 400 && cur.headers.get('location')) {
      const next = new URL(cur.headers.get('location') ?? '', cur.url);
      if (next.toString().startsWith(stopAt)) return next;
      cur = await client.raw('GET', next.toString());
      continue;
    }
    const action = cur.status === 200 ? dexLoginAction(cur) : null;
    if (action && !posted) {
      posted = true;
      cur = await client.raw('POST', action, {
        body: new URLSearchParams({ login: email, password }).toString(),
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: new URL(action).origin },
      });
      continue;
    }
    break;
  }
  const err = new Error(`Dex did not send ${email} back to ${stopAt} (ended at ${cur.url}, status ${cur.status})`) as Error & { page?: Res };
  err.page = cur;
  throw err;
}

/** The whole admin sign-in at portal-dex: /admin/login → Dex → /admin/callback → the portal. */
export async function dexSignIn(email: string, session: Session, password: string = dexPasswordOf(email)): Promise<Res> {
  const { client } = session;
  const start = await client.raw('GET', '/admin/login');
  const location = start.headers.get('location') ?? '';
  if (start.status < 300 || start.status >= 400 || !location.startsWith(ENV.dexIssuer)) {
    throw new Error(`/admin/login at ${client.base} did not lead to Dex (status ${start.status}, location ${location || '-'})`);
  }
  const back = await dexLogin(client, location, email, password, `${client.base}/admin/callback`);
  return client.get(back.toString());
}
