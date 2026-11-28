import type { Request } from 'express';
import { safeEqual, type SessionRecord } from './session.js';

/**
 * Every POST carries `_csrf`, the secret of the session that rendered the form. It is
 * checked before roles and before anything else happens, also for the sign-in forms.
 * A session that does not exist (or expired) has no secret, so its POSTs fail too.
 */
export function csrfValid(session: SessionRecord | null, submitted: string): boolean {
  if (!session || submitted.length === 0 || submitted.length > 200) return false;
  return safeEqual(submitted, session.csrf);
}

/**
 * A browser names where a POST comes from; one from elsewhere is refused even with a
 * valid token. The token is checked after this on every POST in any case.
 *
 * - `Origin` equal to the public origin: allowed.
 * - `Origin: null` (the literal): every browser sends it on a form POST from a page
 *   served with `Referrer-Policy: no-referrer`, same-origin ones included (Fetch
 *   standard, "serializing a request origin"). Then `Sec-Fetch-Site` decides:
 *   `same-origin` allowed; absent (browsers without Fetch Metadata) left to the token;
 *   anything else refused. `same-site` stays refused: Roundcube lives on a sibling host
 *   of the same registrable domain.
 * - any other `Origin`: refused.
 * - no `Origin` at all: `Sec-Fetch-Site` absent (old browsers, curl), `same-origin` or
 *   `none` allowed; anything else refused.
 */
export function originAllowed(req: Pick<Request, 'headers'>, publicOrigin: string): boolean {
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (origin === undefined) return site === undefined || site === 'same-origin' || site === 'none';
  if (origin === publicOrigin) return true;
  if (origin === 'null') return site === undefined || site === 'same-origin';
  return false;
}

const FETCH_SITES = new Set(['same-origin', 'same-site', 'cross-site', 'none']);

/** The header shape of a POST, as fixed words for the refusal log (never the raw values). */
export function requestShape(req: Pick<Request, 'headers'>, publicOrigin: string): { origin: string; fetchSite: string } {
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  return {
    origin: origin === undefined ? 'absent' : origin === publicOrigin ? 'public' : origin === 'null' ? 'null' : 'other',
    fetchSite: site === undefined ? 'absent' : typeof site === 'string' && FETCH_SITES.has(site) ? site : 'other',
  };
}
