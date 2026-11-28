import { BlockList, isIP } from 'node:net';
import { randomBytes } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

/** `::ffff:192.0.2.1` → `192.0.2.1`; anything else unchanged. */
export function normalizeIp(value: string): string {
  const v = value.trim();
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(v);
  return mapped ? mapped[1]! : v;
}

const matchers = new WeakMap<readonly string[], BlockList>();

function matcherFor(trusted: readonly string[]): BlockList {
  let list = matchers.get(trusted);
  if (list) return list;
  list = new BlockList();
  for (const entry of trusted) {
    const slash = entry.indexOf('/');
    const ip = slash < 0 ? entry : entry.slice(0, slash);
    const family = isIP(ip);
    if (family === 0) continue;
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (slash < 0) list.addAddress(ip, type);
    else list.addSubnet(ip, Number(entry.slice(slash + 1)), type);
  }
  matchers.set(trusted, list);
  return list;
}

function isTrusted(list: BlockList, ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  return list.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/** Whether TRUSTED_PROXIES names this connection's address (an IPv4-mapped one counts as IPv4). */
export function isTrustedPeer(ip: string, trusted: readonly string[]): boolean {
  return isTrusted(matcherFor(trusted), normalizeIp(ip));
}

/**
 * The browser's address. `X-Forwarded-For` counts only when the connection comes
 * from a trusted proxy, and then only up to the first hop that is not itself a
 * trusted proxy, read from the right: everything left of that was written by the
 * client and can be forged.
 */
export function clientIp(req: Request, trusted: readonly string[]): string {
  const remote = normalizeIp(req.socket?.remoteAddress ?? '');
  const list = matcherFor(trusted);
  if (!isTrusted(list, remote)) return remote;
  const header = req.headers['x-forwarded-for'];
  const joined = Array.isArray(header) ? header.join(',') : (header ?? '');
  const hops = joined.split(',').map((h) => normalizeIp(h)).filter((h) => h !== '');
  let candidate = remote;
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!;
    if (isIP(hop) === 0) break;
    candidate = hop;
    if (!isTrusted(list, hop)) break;
  }
  return candidate;
}

/**
 * Security headers on every response. The nonce is fresh per request; pages use no
 * inline script or style at all, so it only matters for anything added later.
 * Under a foreign host (`res.locals.foreignHost`, set before this) no HSTS and no CORP:
 * that host name belongs to the customer, and the portal does not pin it to
 * HTTPS or decide who may embed what is served under it.
 */
export function securityHeaders(opts: { formActionOrigins: string[] }) {
  const formAction = ["'self'", ...opts.formActionOrigins].join(' ');
  return (_req: Request, res: Response, next: NextFunction): void => {
    const nonce = randomBytes(16).toString('base64');
    res.locals.nonce = nonce;
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        `script-src 'self' 'nonce-${nonce}'`,
        `style-src 'self' 'nonce-${nonce}'`,
        "img-src 'self'",
        "font-src 'self'",
        "connect-src 'self'",
        `form-action ${formAction}`,
        "frame-ancestors 'none'",
        "base-uri 'none'",
        "object-src 'none'",
      ].join('; '),
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const own = res.locals.foreignHost !== true;
    if (own) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    if (own) res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    next();
  };
}
