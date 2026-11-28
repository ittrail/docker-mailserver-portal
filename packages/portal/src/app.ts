import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import type { Config } from './config.js';
import type { Logger } from './log.js';
import type { Db } from './db/db.js';
import type { Worker } from './worker/client.js';
import type { SignIn } from './auth/oidc.js';
import type { Mailer } from './mail/mailer.js';
import type { Outbox } from './mail/outbox.js';
import { emailChannel, type RecoveryChannel } from './mail/channel.js';
import type { Background } from './jobs/background.js';
import { guardWorker } from './worker/guard.js';
import { clientIp, isTrustedPeer, normalizeIp, securityHeaders } from './http/security.js';
import { HttpError } from './http/errors.js';
import type { DnsClient } from './dns/client.js';
import { assertUnique, manifestOf, type Ctx, type RouteSpec, type ManifestEntry } from './http/routes.js';
import { SessionStore, SESSION_COOKIE, sessionCookie, clearedSessionCookie, sessionVia, type SessionRecord } from './http/session.js';
import { csrfValid, originAllowed, requestShape } from './http/csrf.js';
import { instanceVars, isLang, parseCookies, pickLanguage, t as translate, type Lang } from './i18n/index.js';
import { sendMessage } from './pages/render.js';
import { resolveAdmin, isAdmin, type Principal } from './auth/principal.js';
import { actorFor } from './auth/actor.js';
import { mailboxSigninAllowed } from './auth/mailbox-signin.js';
import { adminNotSetUp, adminSigninOn, noAccessPage } from './pages/admin-auth.js';
import { allPageRoutes } from './pages/index.js';
import { createHostedDomains, createSigningStatus, type HostedDomains, type SigningCache } from './setup/settings.js';
import { SETUP_XML_ROUTES, hostNameOf, hostRule, mountSetupXml, ownHostName } from './setup/endpoints.js';

export type Clock = () => Date;

function serviceSessionValid(config: Config, session: SessionRecord): boolean {
  if (config.adminSignin === 'off') return false;
  const issuer = session.data.issuer;
  return typeof issuer !== 'string' || issuer === config.oidcIssuer;
}

export interface AppDeps {
  config: Config;
  log: Logger;
  clock: Clock;
  db: Db;
  worker: Worker;
  signin: SignIn;
  /** One attempt per call; the pages never call it directly. */
  mailer: Mailer;
  /** Every mail of the pages and flows: retries in the background, final failures audited. */
  outbox: Outbox;
  /** Defaults to e-mail through `outbox`. */
  channel?: RecoveryChannel;
  background: Background;
  /** DNS lookups for the domain checks. */
  dns: DnsClient;
}

/**
 * AppDeps as the pages see them: the worker behind the scope guard, the channel set, and
 * the two short caches of the public setup routes.
 */
export type ReadyDeps = AppDeps & { channel: RecoveryChannel; hosted: HostedDomains; signing: SigningCache };

export interface AppOptions {
  /** Routes added for tests only. */
  extraRoutes?: RouteSpec[];
}

const PUBLIC_DIR = path.resolve(__dirname, '../../public');

/** The routes outside the page pipeline, listed so the manifest is complete. */
const BARE_ROUTES: ManifestEntry[] = [
  { method: 'GET', path: '/healthz', role: 'public', params: [], csrf: false },
  { method: 'GET', path: '/assets/*', role: 'public', params: [], csrf: false },
  ...SETUP_XML_ROUTES,
];

/** Every page route of the portal. */
export function pageRoutes(): RouteSpec[] {
  return allPageRoutes();
}

/** The route manifest: method, path pattern and minimum role of every route. */
export function routeManifest(extra: RouteSpec[] = []): ManifestEntry[] {
  return [...BARE_ROUTES, ...manifestOf([...pageRoutes(), ...extra])];
}

function langCookie(lang: Lang): string {
  return `lang=${lang}; Path=/; Max-Age=31536000; SameSite=Lax; Secure; HttpOnly`;
}

export function createApp(given: AppDeps, opts: AppOptions = {}): Express {
  const { config, log } = given;
  const worker = guardWorker(given.worker, log);
  const deps: ReadyDeps = {
    ...given,
    worker,
    channel: given.channel ?? emailChannel(given.outbox),
    hosted: createHostedDomains(worker, given.clock),
    signing: createSigningStatus(worker, given.clock),
  };
  const sessions = new SessionStore(deps.db, config);
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.set('query parser', 'simple');

  // Request id, and one log line per request that names the route pattern, never the URL.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const reqId = randomUUID();
    const started = process.hrtime.bigint();
    res.locals.reqId = reqId;
    res.on('finish', () => {
      log.info('request', {
        reqId,
        method: req.method,
        route: (res.locals.routePattern as string | undefined) ?? null,
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
      });
    });
    next();
  });

  // Whether this request came under a host name that is not PUBLIC_URL's: its answers are
  // plain and carry no HSTS or CORP.
  const ownHost = ownHostName(config.publicUrl);
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.locals.foreignHost = hostNameOf(req.headers.host) !== ownHost;
    next();
  });

  // Behind a proxy TRUSTED_PROXIES does not name, every visitor counts as the proxy (limits,
  // audit log). Direct exposure is a valid setup, so the default stays; the first request
  // that shows a proxy says so, once per process. Only the peer is named.
  let proxyHintWritten = false;
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (!proxyHintWritten && req.headers['x-forwarded-for'] !== undefined) {
      const peer = normalizeIp(req.socket?.remoteAddress ?? '');
      if (!isTrustedPeer(peer, config.trustedProxies)) {
        proxyHintWritten = true;
        log.warn('X-Forwarded-For from a peer that TRUSTED_PROXIES does not name: every visitor counts as this address until TRUSTED_PROXIES names it', {
          peer,
          variable: 'TRUSTED_PROXIES',
        });
      }
    }
    next();
  });

  // sign-out of the sign-in service is a form POST that ends in a redirect there; mode off has none
  app.use(securityHeaders({ formActionOrigins: config.oidcIssuer ? [new URL(config.oidcIssuer).origin] : [] }));

  app.get('/healthz', (_req, res) => {
    res.locals.routePattern = '/healthz';
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  });

  // The files mail apps fetch answer under any host name; after them, a foreign host gets
  // a plain 404 for everything else.
  mountSetupXml(app, deps);
  app.use(hostRule(config.publicUrl));

  app.use(
    '/assets',
    (_req, res, next) => {
      res.locals.routePattern = '/assets/*';
      next();
    },
    express.static(PUBLIC_DIR, { index: false, fallthrough: true, redirect: false, maxAge: '1h' }),
  );

  // Everything below is a page: never cached.
  app.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // `?lang=de|en` sets the cookie and sends the browser to the same page without it.
  app.use((req, res, next) => {
    const wanted = req.query.lang;
    if (req.method !== 'GET' || !isLang(wanted)) return next();
    res.append('Set-Cookie', langCookie(wanted));
    const rest = new URLSearchParams();
    for (const [k, v] of Object.entries(req.query)) if (k !== 'lang' && typeof v === 'string') rest.set(k, v);
    const qs = rest.toString();
    res.redirect(303, req.path + (qs ? `?${qs}` : ''));
  });

  app.use(express.urlencoded({ extended: false, limit: '32kb', parameterLimit: 100 }));

  const routes = [...pageRoutes(), ...(opts.extraRoutes ?? [])];
  assertUnique(routes);
  for (const spec of routes) {
    const register = spec.method === 'GET' ? app.get.bind(app) : app.post.bind(app);
    register(spec.path, (req: Request, res: Response) => {
      res.locals.routePattern = spec.path;
      let ctx: Ctx | undefined;
      try {
        ctx = buildCtx(deps, sessions, req, res, spec);
        runRoute(ctx).catch((err: unknown) => failRequest(ctx!, err));
      } catch (err) {
        if (ctx) failRequest(ctx, err);
        else {
          log.error('request setup failed', { error: err, route: spec.path });
          res.status(500).type('text/plain').send('500');
        }
      }
    });
  }

  app.use((req: Request, res: Response) => {
    const ctx = buildCtx(deps, sessions, req, res, { method: 'GET', path: '*', role: 'public', handler: () => undefined });
    sendMessage(ctx, 404, { titleKey: 'error.404.title', textKey: 'error.404.text', testid: 'error-404', tone: 'error' });
  });

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status = typeof (err as { status?: unknown }).status === 'number' ? (err as { status: number }).status : 500;
    // Under a foreign host, and for the files mail apps fetch, every answer is plain, the 500
    // too: no page, no session, no cookie.
    if (res.locals.foreignHost === true || res.locals.plainAnswers === true) {
      const code = status >= 400 && status < 500 ? status : 500;
      if (code === 500) log.error('request failed', { reqId: res.locals.reqId, route: (res.locals.routePattern as string | undefined) ?? null, error: err });
      else log.warn('bad request', { reqId: res.locals.reqId, status: code, error: (err as Error).message });
      if (res.headersSent) return;
      res.status(code).type('text/plain').setHeader('Cache-Control', 'no-store');
      res.send(String(code));
      return;
    }
    const ctx = buildCtx(deps, sessions, req, res, { method: 'GET', path: '*', role: 'public', handler: () => undefined });
    if (status >= 400 && status < 500) {
      ctx.log.warn('bad request', { status, error: (err as Error).message });
      sendMessage(ctx, status, { titleKey: 'error.400.title', textKey: 'error.400.text', testid: 'error-400', tone: 'error' });
      return;
    }
    failRequest(ctx, err);
  });

  return app;
}

function buildCtx(deps: ReadyDeps, sessions: SessionStore, req: Request, res: Response, route: RouteSpec): Ctx {
  const lang = pickLanguage(req);
  const reqId = (res.locals.reqId as string) ?? randomUUID();
  const first = (v: unknown): string => (typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : '');
  const now = deps.clock();
  const names = instanceVars(lang, deps.config);
  const ctx: Ctx = {
    req,
    res,
    deps,
    route,
    reqId,
    ip: clientIp(req, deps.config.trustedProxies),
    lang,
    nonce: (res.locals.nonce as string) ?? '',
    log: deps.log.child({ reqId }),
    now,
    session: null,
    principal: null,
    sessions,
    t: (key, vars) => translate(lang, key, { ...names, ...vars }),
    csrfToken: () => {
      if (!ctx.session) ctx.beginSession('anon');
      return ctx.session!.csrf;
    },
    beginSession: (kind, who) => {
      if (ctx.session) sessions.destroy(ctx.session.idHash);
      const { id, record } = sessions.create(kind, now, who);
      res.append('Set-Cookie', sessionCookie(id));
      ctx.session = record;
      return record;
    },
    endSession: () => {
      if (ctx.session) sessions.destroy(ctx.session.idHash);
      ctx.session = null;
      ctx.principal = null;
      res.append('Set-Cookie', clearedSessionCookie());
    },
    actor: () => {
      if (!ctx.principal || ctx.principal.kind === 'none') throw new HttpError(403, 'error.403.text');
      return actorFor(ctx.principal, deps.db, ctx.ip, deps.config.bootstrapAddresses);
    },
    param: (name) => first((req.params as Record<string, unknown>)[name]),
    field: (name) => first((req.body as Record<string, unknown> | undefined)?.[name]),
    query: (name) => first((req.query as Record<string, unknown>)[name]),
  };
  return ctx;
}

/** Who the session belongs to, with rights read from the database now. */
function principalOf(deps: ReadyDeps, session: SessionRecord | null): Principal | null {
  if (!session) return null;
  if (session.kind === 'admin' && session.adminEmail) return resolveAdmin(deps.db, session.adminEmail);
  if (session.kind === 'mailbox' && session.mailbox) return { kind: 'mailbox', address: session.mailbox };
  return null;
}

function loginRedirect(ctx: Ctx, base: '/admin/login' | '/mailbox/login'): void {
  const next = ctx.req.method === 'GET' && base === '/admin/login' ? `?next=${encodeURIComponent(ctx.req.path)}` : '';
  ctx.res.redirect(303, base + next);
}

async function runRoute(ctx: Ctx): Promise<void> {
  const { route, deps } = ctx;
  // 1. The session, already checked for expiry; a use moves the idle limit.
  const cookieId = parseCookies(ctx.req.headers.cookie)[SESSION_COOKIE];
  ctx.session = ctx.sessions.load(cookieId, ctx.now);
  // An admin session begun with the mailbox password lives only while the switch, a role
  // and the release still hold; checked on every request, ended otherwise.
  if (ctx.session?.kind === 'admin' && sessionVia(ctx.session) === 'mailbox' && !mailboxSigninAllowed(deps.db, deps.config, ctx.session.adminEmail ?? '')) {
    ctx.log.info('admin session begun with the mailbox password ended: sign-in no longer allowed');
    ctx.sessions.destroy(ctx.session.idHash);
    ctx.session = null;
  }
  // One begun through a sign-in service lives only while that service is the one switched on:
  // ADMIN_SIGNIN not off, and the issuer it recorded the configured one. A
  // session written by 0.2.0 records none and counts as the current one.
  if (ctx.session?.kind === 'admin' && sessionVia(ctx.session) === 'service' && !serviceSessionValid(deps.config, ctx.session)) {
    ctx.log.info('admin session begun through the sign-in service ended: that service is no longer the one switched on');
    ctx.sessions.destroy(ctx.session.idHash);
    ctx.session = null;
  }
  if (ctx.session) ctx.sessions.touch(ctx.session, ctx.now);
  else if (cookieId !== undefined) ctx.res.append('Set-Cookie', clearedSessionCookie());
  ctx.principal = principalOf(deps, ctx.session);

  // 2. CSRF before anything else: every POST, signed in or not.
  if (route.method === 'POST') {
    const publicOrigin = new URL(deps.config.publicUrl).origin;
    const originOk = originAllowed(ctx.req, publicOrigin);
    if (!originOk || !csrfValid(ctx.session, ctx.field('_csrf'))) {
      ctx.log.warn('csrf check failed', {
        route: route.path,
        hasSession: ctx.session !== null,
        failed: originOk ? 'form' : 'origin',
        ...requestShape(ctx.req, publicOrigin),
      });
      sendMessage(ctx, 403, { titleKey: 'error.csrf.title', textKey: 'error.csrf.text', testid: 'error-csrf', tone: 'error' });
      return;
    }
  }

  // 3. The route's minimum role.
  switch (route.role) {
    case 'public':
      break;
    case 'mailbox':
      if (ctx.principal?.kind !== 'mailbox') return loginRedirect(ctx, '/mailbox/login');
      break;
    case 'domain_admin':
    case 'server_admin':
      if (!adminSigninOn(deps.config)) return adminNotSetUp(ctx);
      if (ctx.session?.kind !== 'admin') return loginRedirect(ctx, '/admin/login');
      if (!isAdmin(ctx.principal)) return noAccessPage(ctx);
      if (route.role === 'server_admin' && ctx.principal.kind !== 'server_admin') {
        throw new HttpError(403, 'error.403.text');
      }
      break;
  }
  await route.handler(ctx);
}

function failRequest(ctx: Ctx, err: unknown): void {
  if (ctx.res.headersSent) {
    ctx.log.error('error after the response started', { error: err });
    return;
  }
  if (err instanceof HttpError) {
    sendMessage(ctx, err.status, { titleKey: `error.${err.status}.title`, textKey: err.messageKey, vars: err.vars, testid: `error-${err.status}`, tone: 'error' });
    return;
  }
  ctx.log.error('request failed', { error: err, route: ctx.route.path });
  try {
    sendMessage(ctx, 500, { titleKey: 'error.500.title', textKey: 'error.500.text', testid: 'error-500', tone: 'error' });
  } catch (renderErr) {
    ctx.log.error('error page failed', { error: renderErr });
    ctx.res.status(500).type('text/plain').send('500');
  }
}
