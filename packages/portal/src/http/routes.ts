import type { Request, Response } from 'express';
import type { Lang } from '../i18n/index.js';
import type { Logger } from '../log.js';
import type { ReadyDeps } from '../app.js';
import type { Actor } from '@mailadmin/contract';
import type { SessionKind, SessionRecord, SessionStore } from './session.js';
import type { Principal } from '../auth/principal.js';

/** The minimum a route needs. */
export type Role = 'public' | 'mailbox' | 'domain_admin' | 'server_admin';
export const ROLES: readonly Role[] = ['public', 'mailbox', 'domain_admin', 'server_admin'];

/** Everything a handler gets for one request. */
export interface Ctx {
  req: Request;
  res: Response;
  deps: ReadyDeps;
  route: RouteSpec;
  reqId: string;
  /** The browser's address (trusted proxies honoured). */
  ip: string;
  lang: Lang;
  nonce: string;
  log: Logger;
  /** One clock reading for the whole request. */
  now: Date;
  /** The current session, already checked for expiry. */
  session: SessionRecord | null;
  /** Set by role enforcement: who this is, read fresh from the database. */
  principal: Principal | null;
  t(key: string, vars?: Record<string, string | number>): string;
  /** The CSRF token for forms; creates an anonymous session when there is none yet. */
  csrfToken(): string;
  sessions: SessionStore;
  /**
   * Replace the current session (if any) by a new one of this kind: a new id at every
   * change of kind. Sets the cookie.
   */
  beginSession(kind: SessionKind, who?: { mailbox?: string; adminEmail?: string; adminSub?: string; data?: Record<string, unknown> }): SessionRecord;
  /** End the current session and clear the cookie. */
  endSession(): void;
  /** The worker actor of the current principal (with fresh rights). Throws without one. */
  actor(): Actor;
  /** A path parameter, as Express decoded it. */
  param(name: string): string;
  /** A form field (first value), trimmed of nothing; '' when absent. */
  field(name: string): string;
  /** A query parameter (first value); '' when absent. */
  query(name: string): string;
}

export type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

export interface RouteSpec {
  method: 'GET' | 'POST';
  /** Express path pattern, e.g. `/reset/:token`. */
  path: string;
  role: Role;
  handler: Handler;
}

export interface ManifestEntry {
  method: 'GET' | 'POST';
  path: string;
  role: Role;
  /** Names of the path parameters, in order. */
  params: string[];
  /** Whether the request needs a valid `_csrf` form field (every POST). */
  csrf: boolean;
}

export function manifestOf(routes: readonly RouteSpec[]): ManifestEntry[] {
  return routes.map((r) => ({
    method: r.method,
    path: r.path,
    role: r.role,
    params: [...r.path.matchAll(/:(\w+)/g)].map((m) => m[1]!),
    csrf: r.method === 'POST',
  }));
}

/** A route list with a duplicate method + path is a bug. */
export function assertUnique(routes: readonly RouteSpec[]): void {
  const seen = new Set<string>();
  for (const r of routes) {
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) throw new Error(`route defined twice: ${key}`);
    seen.add(key);
  }
}
