import { normalize, type SigningStatus } from '@mailadmin/contract';
import type { ClientEndpoint, Config } from '../config.js';
import type { Worker } from '../worker/client.js';
import { SYSTEM_ACTOR } from '../auth/actor.js';

/** What a mail app needs: the server and each offered service, the recommended entry first. */
export interface ClientSettings {
  /** MAIL_SERVER_NAME */
  server: string;
  imap: ClientEndpoint[];
  pop3: ClientEndpoint[];
  smtp: ClientEndpoint[];
  sieve: ClientEndpoint[];
}

export function clientSettings(config: Config): ClientSettings {
  return {
    server: config.mailServerName,
    imap: config.clientImap.map((e) => ({ ...e })),
    pop3: config.clientPop3.map((e) => ({ ...e })),
    smtp: config.clientSmtp.map((e) => ({ ...e })),
    sieve: config.clientSieve.map((e) => ({ ...e })),
  };
}

/** How long the domain list and the signing status are kept. */
export const SETUP_CACHE_SECONDS = 300;
/** The public routes do not wait for the worker's default 70 s. */
export const SETUP_WORKER_TIMEOUT_MS = 5000;

/**
 * One value read from the worker, kept SETUP_CACHE_SECONDS. Parallel requests share one
 * call; when a refresh fails, the last value stays in use and the next request asks again.
 * Throws only when the worker fails and there is no value yet.
 */
function cached<T>(load: (reqId: string) => Promise<T>, now: () => Date): (reqId?: string) => Promise<T> {
  let value: { data: T; at: number } | null = null;
  let pending: Promise<T> | null = null;
  return async (reqId = 'setup-cache') => {
    if (value && now().getTime() - value.at < SETUP_CACHE_SECONDS * 1000) return value.data;
    pending ??= load(reqId)
      .then((data) => {
        value = { data, at: now().getTime() };
        return data;
      })
      .finally(() => {
        pending = null;
      });
    try {
      return await pending;
    } catch (err) {
      if (value) return value.data;
      throw err;
    }
  };
}

export interface HostedDomains {
  /** Whether the domain is on this server. Any case, a trailing dot ignored. */
  has(domain: string, reqId?: string): Promise<boolean>;
}

/** Domains this server hosts, from `domains.list` as actor system, cached 300 s. Throws when the worker fails and nothing is cached. */
export function createHostedDomains(worker: Worker, now: () => Date): HostedDomains {
  const names = cached(async (reqId) => {
    const list = await worker.call('domains.list', SYSTEM_ACTOR, {}, reqId, { timeoutMs: SETUP_WORKER_TIMEOUT_MS });
    return new Set(list.map((d) => normalize(d.name)));
  }, now);
  return {
    has: async (domain, reqId) => {
      const wanted = normalize(domain).replace(/\.$/, '');
      const set = await names(reqId);
      return wanted !== '' && set.has(wanted);
    },
  };
}

/** The status read behind GET /setup gives up as soon as the overview's counters do. */
export const SIGNING_STATUS_TIMEOUT_MS = 1500;
/** A status read that failed is not tried again for this long: a page does not wait on a worker that is down. */
export const SIGNING_FAILURE_SECONDS = 30;
/**
 * At most this many profiles go to `profile.sign` per minute, across all clients. Each
 * signature is an openssl run inside the mail server container; the per-client limit does
 * not bound many clients. Beyond it a profile goes out unsigned.
 */
export const SIGN_PER_MINUTE = 60;

export type SignTicket = { ok: true } | { ok: false; warn: boolean };

export interface SigningCache {
  /**
   * The worker's signing status, cached 300 s; null when it cannot be read (then not asked
   * again for 30 s). Parallel requests share one read. Never throws.
   */
  get(reqId?: string): Promise<SigningStatus | null>;
  /** The cached status, if any; never asks the worker (a refused request does not cause a call). */
  peek(): SigningStatus | null;
  /** Drop the cached status: a sign failed, so the page claims nothing until a fresh read. */
  forget(): void;
  /** One sign out of SIGN_PER_MINUTE; when refused, `warn` is true at most once a minute. */
  takeSign(): SignTicket;
}

export function createSigningStatus(worker: Worker, now: () => Date): SigningCache {
  let value: { data: SigningStatus; at: number } | null = null;
  let failedAt: number | null = null;
  let pending: Promise<SigningStatus | null> | null = null;
  /** Bumped by forget(): a read that started before a failed sign does not bring the claim back. */
  let generation = 0;
  const signs: number[] = [];
  let warnedAt: number | null = null;
  const current = (): SigningStatus | null => (value && now().getTime() - value.at < SETUP_CACHE_SECONDS * 1000 ? value.data : null);

  return {
    get: async (reqId = 'setup-cache') => {
      const cachedValue = current();
      if (cachedValue) return cachedValue;
      if (failedAt !== null && now().getTime() - failedAt < SIGNING_FAILURE_SECONDS * 1000) return null;
      if (!pending) {
        const gen = generation;
        pending = worker
          .call('status.get', SYSTEM_ACTOR, {}, reqId, { timeoutMs: SIGNING_STATUS_TIMEOUT_MS })
          .then(
            (r) => {
              const data = r.mailserver.signing;
              if (gen === generation) {
                value = { data, at: now().getTime() };
                failedAt = null;
              }
              return data;
            },
            () => {
              value = null;
              failedAt = now().getTime();
              return null;
            },
          )
          .finally(() => {
            pending = null;
          });
      }
      return pending;
    },
    peek: current,
    forget: () => {
      value = null;
      generation++;
    },
    takeSign: () => {
      const t = now().getTime();
      while (signs.length > 0 && t - signs[0]! >= 60_000) signs.shift();
      if (signs.length < SIGN_PER_MINUTE) {
        signs.push(t);
        return { ok: true };
      }
      const warn = warnedAt === null || t - warnedAt >= 60_000;
      if (warn) warnedAt = t;
      return { ok: false, warn };
    },
  };
}
