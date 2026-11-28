import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { domainOf, isSafeAddress, isValidDomain, normalize } from '@mailadmin/contract';
import { canonicalHost } from '../config.js';
import type { ReadyDeps } from '../app.js';
import type { ManifestEntry } from '../http/routes.js';
import { clientIp } from '../http/security.js';
import { allow, clientKey, retryAfterSeconds } from '../policy/ratelimit.js';
import { WorkerCallError } from '../worker/client.js';
import { clientSettings } from './settings.js';
import { buildAutoconfigXml } from './autoconfig.js';
import { AUTODISCOVER_MAX_BYTES, addressFromAutodiscover, buildAutodiscoverXml } from './autodiscover.js';

/** Mozilla autoconfig, at both places a client looks. */
export const AUTOCONFIG_PATHS = ['/mail/config-v1.1.xml', '/.well-known/autoconfig/mail/config-v1.1.xml'] as const;
/** POX autodiscover; Express matches it without regard to case. */
export const AUTODISCOVER_PATH = '/autodiscover/autodiscover.xml';

/** The answers mail apps fetch: outside the page pipeline, no session, no cookie. */
export const SETUP_XML_ROUTES: ManifestEntry[] = [
  ...AUTOCONFIG_PATHS.map((path): ManifestEntry => ({ method: 'GET', path, role: 'public', params: [], csrf: false })),
  { method: 'POST', path: AUTODISCOVER_PATH, role: 'public', params: [], csrf: false },
];

/**
 * The host name of a Host header in the one form both sides are compared in:
 * lower case, without port and without one trailing dot. A second dot stays, so
 * `alpha.test..` is no name of anything.
 */
export function hostNameOf(header: string | undefined): string {
  const h = (header ?? '').trim().toLowerCase();
  const name = h.startsWith('[') ? h.slice(0, h.indexOf(']') + 1) : h.replace(/:\d*$/, '');
  return name.replace(/\.$/, '');
}

/**
 * Under a host name that is not PUBLIC_URL's, only the setup files and /healthz answer:
 * they are mounted before this rule, and every other request gets a plain 404 here,
 * before any session is read or cookie set (`autoconfig.customer.test/admin`
 * is no way into the portal).
 */
export function hostRule(publicUrl: string) {
  const own = ownHostName(publicUrl);
  return (req: Request, res: Response, next: NextFunction): void => {
    if (hostNameOf(req.headers.host) === own) return next();
    res.locals.routePattern = 'foreign-host';
    res.status(404).type('text/plain').setHeader('Cache-Control', 'no-store').send('404');
  };
}

/** PUBLIC_URL's host in the form of hostNameOf. */
export function ownHostName(publicUrl: string): string {
  const hostname = new URL(publicUrl).hostname;
  return canonicalHost(hostname) ?? hostname.toLowerCase();
}

function plain(res: Response, status: number): void {
  res.status(status).type('text/plain').send(String(status));
}

/** RL_SETUP_* per client address; false when refused (the 429 is sent). */
function counted(deps: ReadyDeps, req: Request, res: Response, bucket: string): boolean {
  const { config, db } = deps;
  const ip = clientKey(clientIp(req, config.trustedProxies));
  const now = deps.clock();
  if (allow(db, bucket, ip, config.setupPerIp, config.setupWindowSeconds, now)) return true;
  res.setHeader('Retry-After', String(retryAfterSeconds(db, bucket, ip, config.setupWindowSeconds, now)));
  plain(res, 429);
  return false;
}

/** 200 with the XML when the domain is on this server, 404 otherwise, 503 without any domain list. */
async function answer(deps: ReadyDeps, res: Response, domain: string | null, xml: () => string): Promise<void> {
  if (domain === null) return plain(res, 404);
  let hosted: boolean;
  try {
    hosted = await deps.hosted.has(domain, res.locals.reqId as string);
  } catch (err) {
    deps.log.warn('setup: no domain list', { reqId: res.locals.reqId, errorCode: err instanceof WorkerCallError ? err.code : 'ERROR' });
    return plain(res, 503);
  }
  if (!hosted) return plain(res, 404);
  res.status(200).type('text/xml').send(xml());
}

function first(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return null;
}

/** A checked, normalized address, or null. */
function address(raw: string): string | null {
  const a = normalize(raw);
  return isSafeAddress(a) ? a : null;
}

/** Mount the autoconfig and autodiscover routes. Call before the host rule and the pages. */
export function mountSetupXml(app: Express, deps: ReadyDeps): void {
  const { config } = deps;
  const settings = clientSettings(config);
  const docsUrl = `${config.publicUrl}/setup`;

  for (const path of AUTOCONFIG_PATHS) {
    app.get(path, (req, res, next) => {
      res.locals.routePattern = path;
      res.locals.plainAnswers = true;
      res.setHeader('Cache-Control', 'no-store');
      if (!counted(deps, req, res, 'setup-autoconfig')) return;
      // The domain of `emailaddress` when given (an empty one counts as absent), else the
      // host without a leading `autoconfig.`; only a valid name is looked up or reflected.
      const given = first(req.query.emailaddress);
      let domain: string | null;
      if (given !== null && given.trim() !== '') {
        const a = address(given);
        domain = a === null ? null : domainOf(a);
      } else {
        const fromHost = hostNameOf(req.headers.host).replace(/^autoconfig\./, '');
        domain = isValidDomain(fromHost) ? fromHost : null;
      }
      const shown = domain ?? '';
      answer(deps, res, domain, () => buildAutoconfigXml(settings, shown, config.operatorName || shown, docsUrl)).catch(next);
    });
  }

  app.get(AUTODISCOVER_PATH, (_req, res) => {
    res.locals.routePattern = AUTODISCOVER_PATH;
    res.locals.plainAnswers = true;
    res.setHeader('Allow', 'POST');
    res.setHeader('Cache-Control', 'no-store');
    plain(res, 405);
  });

  app.post(
    AUTODISCOVER_PATH,
    (req: Request, res: Response, next: NextFunction) => {
      res.locals.routePattern = AUTODISCOVER_PATH;
      res.locals.plainAnswers = true;
      res.setHeader('Cache-Control', 'no-store');
      if (counted(deps, req, res, 'setup-autodiscover')) next();
    },
    express.text({ type: () => true, limit: AUTODISCOVER_MAX_BYTES }),
    (req: Request, res: Response, next: NextFunction) => {
      const body = typeof req.body === 'string' ? req.body : '';
      const found = addressFromAutodiscover(body);
      const a = found === null ? null : address(found);
      answer(deps, res, a === null ? null : domainOf(a), () => buildAutodiscoverXml(settings, a!)).catch(next);
    },
    (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      const status = typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 500;
      if (status === 413) return plain(res, 413);
      if (status >= 400 && status < 500) return plain(res, 400);
      deps.log.error('autodiscover failed', { reqId: res.locals.reqId, error: err });
      plain(res, 500);
    },
  );
}
