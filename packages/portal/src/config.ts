import { isIP } from 'node:net';
import { isSafeAddress, isValidDomain, normalize } from '@mailadmin/contract';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * ADMIN_SIGNIN (since 0.3.0, no default): the sign-in service for admins. `stack` the
 * saas-stack sign-in service with its registration, as up to 0.2.0; `oidc` any OpenID provider with a
 * client of its own; `off` none.
 */
export type AdminSignin = 'stack' | 'oidc' | 'off';

/** How a mail program connects: TLS from the first byte, or STARTTLS on a plain port. */
export type ClientSecurity = 'tls' | 'starttls';
export interface ClientEndpoint {
  port: number;
  security: ClientSecurity;
}

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  tlsServername: string;
  tlsCaFile?: string;
}

/** Every setting of the portal. */
export interface Config {
  /** Origin people use, without trailing slash. */
  publicUrl: string;
  port: number;
  dataDir: string;
  serverLabel: string;
  trustedProxies: string[];
  workerUrl: string;
  workerToken: string;
  /** ADMIN_SIGNIN. */
  adminSignin: AdminSignin;
  /** ADMIN_MAILBOX_SIGNIN (`on` | `off`, default `off`): admins may sign in with their mailbox password, once released. */
  adminMailboxSignin: boolean;
  /** The provider's issuer; '' in mode off. */
  oidcIssuer: string;
  oidcDiscoveryUrl?: string;
  oidcTokenEndpoint?: string;
  /** APP_ID; read in mode stack only (its registration), else the default. */
  appId: string;
  /** Mode stack: `<APP_ID>-app`; mode oidc: OIDC_CLIENT_ID; mode off: ''. */
  clientId: string;
  /** OIDC_CLIENT_SECRET, mode oidc only; null otherwise. Never logged, never shown. */
  oidcClientSecret: string | null;
  /** OIDC_SCOPES, mode oidc only (default `openid email profile`); mode stack keeps the client's own scopes. */
  oidcScopes: string;
  /** OIDC_EMAIL_VERIFIED, mode oidc only; `required` in every other mode. */
  oidcEmailVerified: 'required' | 'ignore';
  /** PLATFORM_URL and APP_KEY: mode stack only; '' otherwise. */
  platformUrl: string;
  appKey: string;
  bootstrapServerAdmins: string;
  /** The valid addresses of BOOTSTRAP_SERVER_ADMINS, normalized, each once. */
  bootstrapAddresses: string[];
  smtp: SmtpConfig;
  /** Seconds before each retry of a failed mail; empty: no retries. */
  mailRetryDelaysSeconds: number[];
  mailServerName: string;
  mailServerIp: string;
  dnsSpfSuggestion: string;
  dnsDmarcSuggestion: string;
  dnsPublicResolvers: string[];
  dnsServerOverride?: string;
  dnsCheckHourUtc: number;
  resetLinkTtlSeconds: number;
  adminLinkTtlSeconds: number;
  recoveryConfirmTtlSeconds: number;
  mailboxSessionSeconds: number;
  adminSessionIdleSeconds: number;
  adminSessionMaxSeconds: number;
  rlPasswordPerAddress: number;
  rlPasswordPerIp: number;
  rlPasswordWindowSeconds: number;
  rlLinkPerAddress: number;
  rlLinkPerIp: number;
  rlLinkWindowSeconds: number;
  loginMinResponseMs: number;
  auditRetentionDays: number;
  dkimRetireReminderDays: number;
  logLevel: LogLevel;
  /** OPERATOR_NAME: who runs this instance, for title, footer, mails, Apple profile; '' when unset. */
  operatorName: string;
  /** SIGNIN_NAME: what the texts call the admin sign-in; null → the default of each language. */
  signinName: string | null;
  /** WEBMAIL_URL: linked from the start and setup pages when set. */
  webmailUrl: string | null;
  /** TIME_ZONE: every time shown, and the day filter of the audit log. */
  timeZone: string;
  /** CLIENT_*: what mail programs use; the first entry is the recommended one. */
  clientImap: ClientEndpoint[];
  clientPop3: ClientEndpoint[];
  clientSmtp: ClientEndpoint[];
  clientSieve: ClientEndpoint[];
  appleProfileSigning: 'auto' | 'off';
  /** RL_SETUP_*: requests per client address to the public setup routes in the window. */
  setupPerIp: number;
  setupWindowSeconds: number;
}

type Env = Record<string, string | undefined>;

/** One problem with one variable. The message names the variable and the reason, never a secret's value. */
class ConfigError extends Error {
  constructor(
    readonly variable: string,
    readonly problem: string,
  ) {
    super(`configuration: ${variable} ${problem}`);
    this.name = 'ConfigError';
  }
}

/** Every problem of one start, in one line: an operator fixes them all at once. */
class ConfigErrors extends Error {
  constructor(readonly problems: ConfigError[]) {
    super(`configuration: ${problems.map((p) => `${p.variable} ${p.problem}`).join('; ')}`);
    this.name = 'ConfigError';
  }
}

function value(env: Env, name: string): string | undefined {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function required(env: Env, name: string): string {
  const v = value(env, name);
  if (v === undefined) throw new ConfigError(name, 'is required');
  return v;
}

function text(env: Env, name: string, fallback: string): string {
  return value(env, name) ?? fallback;
}

function int(env: Env, name: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const v = value(env, name);
  if (v === undefined) return fallback;
  if (!/^\d+$/.test(v)) throw new ConfigError(name, `must be a whole number, got ${JSON.stringify(v)}`);
  const n = Number(v);
  if (n < min || n > max) throw new ConfigError(name, `must be between ${min} and ${max}`);
  return n;
}

function list(env: Env, name: string, fallback: string): string[] {
  return (value(env, name) ?? fallback)
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/**
 * MAIL_RETRY_DELAYS_SECONDS: unset gives the default, set but empty means no retries;
 * otherwise 1 to 6 whole numbers from 1 to 600, comma-separated.
 */
function retryDelays(env: Env, name: string, fallback: number[]): number[] {
  const raw = env[name];
  if (raw === undefined) return fallback;
  if (raw.trim() === '') return [];
  const parts = raw.split(',').map((p) => p.trim());
  if (parts.length > 6) throw new ConfigError(name, 'may list at most 6 delays');
  return parts.map((p) => {
    if (!/^\d{1,3}$/.test(p) || Number(p) < 1 || Number(p) > 600) {
      throw new ConfigError(name, 'must be comma-separated whole seconds from 1 to 600');
    }
    return Number(p);
  });
}

/** An IP address or a CIDR network. */
export function isIpOrNetwork(entry: string): boolean {
  const slash = entry.indexOf('/');
  if (slash < 0) return isIP(entry) !== 0;
  const ip = entry.slice(0, slash);
  const prefix = entry.slice(slash + 1);
  const family = isIP(ip);
  if (family === 0 || !/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

/** A host name as the URL parser leaves it (lower case, punycode), or an IP literal. */
const URL_HOST = /^(\[[0-9a-f:.]+\]|[a-z0-9_-]+(\.[a-z0-9_-]+)*)$/;

/**
 * The host of a URL, compared and shown in one form: lower case, without the
 * trailing dot of a fully qualified name. Null when it is no host name.
 */
export function canonicalHost(hostname: string): string | null {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return URL_HOST.test(h) ? h : null;
}

/** A URL setting, parsed: http(s), a host, no white space or control character anywhere. */
function parsedUrl(name: string, raw: string, protocols: readonly string[], expected: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(name, expected);
  }
  if (/[\s\u0000-\u001f\u007f]/.test(raw) || !protocols.includes(url.protocol) || canonicalHost(url.hostname) === null) throw new ConfigError(name, expected);
  return url;
}

function publicOrigin(env: Env): string {
  const raw = required(env, 'PUBLIC_URL');
  const url = parsedUrl('PUBLIC_URL', raw, ['https:'], 'must be an https:// origin');
  if (url.pathname !== '/' || url.search || url.hash || url.username || url.password || raw.includes('?') || raw.includes('#')) {
    throw new ConfigError('PUBLIC_URL', 'must be an https:// origin without path, query or user');
  }
  return `https://${canonicalHost(url.hostname)}${url.port ? `:${url.port}` : ''}`;
}

function absoluteHttpUrl(env: Env, name: string, fallback?: string): string | undefined {
  const v = value(env, name) ?? fallback;
  if (v === undefined) return undefined;
  parsedUrl(name, v, ['http:', 'https:'], 'must be an absolute http(s) URL with a host and without spaces');
  return v.replace(/\/+$/, '');
}

/** As absoluteHttpUrl, but kept as written (only trimmed): an OIDC issuer is compared exactly. */
function exactHttpUrl(env: Env, name: string, fallback: string): string {
  const v = value(env, name) ?? fallback;
  parsedUrl(name, v, ['http:', 'https:'], 'must be an absolute http(s) URL with a host and without spaces');
  return v;
}

/** A DNS name, lower case, without the trailing dot. */
function hostName(env: Env, name: string): string {
  const v = required(env, name).toLowerCase().replace(/\.$/, '');
  if (!isValidDomain(v)) throw new ConfigError(name, 'must be a host name such as mail.example.org');
  return v;
}

/** A name shown in texts: at most 100 characters, no control character, no braces (they would read as placeholders). */
function displayName(env: Env, name: string): string | undefined {
  const v = value(env, name);
  if (v === undefined) return undefined;
  if (v.length > 100 || /[\u0000-\u001f\u007f{}]/.test(v)) throw new ConfigError(name, 'must be at most 100 characters without control characters or braces');
  return v;
}

/** `993/tls,143/starttls`: unset or blank gives the fallback. */
function endpoints(env: Env, name: string, fallback: ClientEndpoint[]): ClientEndpoint[] {
  const v = value(env, name);
  if (v === undefined) return fallback.map((e) => ({ ...e }));
  const out: ClientEndpoint[] = [];
  for (const part of v.split(',').map((p) => p.trim())) {
    const m = /^(\d{1,5})\/(tls|starttls)$/i.exec(part);
    const port = m ? Number(m[1]) : 0;
    if (!m || port < 1 || port > 65535) throw new ConfigError(name, 'must be a comma-separated list of port/tls or port/starttls, such as 993/tls,143/starttls');
    if (out.some((e) => e.port === port)) throw new ConfigError(name, `lists port ${port} twice`);
    out.push({ port, security: m[2]!.toLowerCase() as ClientSecurity });
  }
  return out;
}

function timeZone(env: Env, name: string, fallback: string): string {
  const v = value(env, name) ?? fallback;
  try {
    new Intl.DateTimeFormat('en', { timeZone: v });
  } catch {
    throw new ConfigError(name, 'must be a time zone such as UTC or Europe/Vienna');
  }
  return v;
}

/** RFC 6749 § 3.3: scope tokens are printable ASCII without space, `"` and `\\`. */
const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]+$/;

/** OIDC_SCOPES: space-separated scope tokens, `openid` and `email` among them. */
function scopes(env: Env, name: string, fallback: string): string {
  const tokens = (value(env, name) ?? fallback).split(/\s+/).filter((t) => t !== '');
  if (!tokens.every((t) => SCOPE_TOKEN.test(t))) throw new ConfigError(name, 'must be scope names separated by spaces');
  if (!tokens.includes('openid') || !tokens.includes('email')) throw new ConfigError(name, 'must contain openid and email');
  return [...new Set(tokens)].join(' ');
}

/** The valid addresses of a comma-separated list, normalized, each once; the rest is skipped. */
export function addressList(raw: string): string[] {
  const out: string[] = [];
  for (const part of raw.split(',')) {
    const email = normalize(part);
    if (email !== '' && isSafeAddress(email) && !out.includes(email)) out.push(email);
  }
  return out;
}

/** A DNS suggestion with `{server}` (MAIL_SERVER_NAME) and `{domain}` filled in. */
export function dnsSuggestion(template: string, config: Pick<Config, 'mailServerName'>, domain: string): string {
  return template.replace(/\{server\}/g, config.mailServerName).replace(/\{domain\}/g, domain);
}

export function loadConfig(env: Env): Config {
  const problems: ConfigError[] = [];
  /** One read: its value, or the fallback while its problem is noted (all problems in one start). */
  const take = <T>(read: () => T, fallback: T): T => {
    try {
      return read();
    } catch (err) {
      if (!(err instanceof ConfigError)) throw err;
      problems.push(err);
      return fallback;
    }
  };
  const publicUrl = take(() => publicOrigin(env), 'https://invalid.invalid');
  const workerToken = take(() => {
    const token = required(env, 'WORKER_TOKEN');
    if (token.length < 32) throw new ConfigError('WORKER_TOKEN', 'must be at least 32 characters');
    return token;
  }, '');
  const adminSignin = take((): AdminSignin => {
    const v = value(env, 'ADMIN_SIGNIN');
    if (v === undefined) throw new ConfigError('ADMIN_SIGNIN', 'is required: stack, oidc or off');
    if (v !== 'stack' && v !== 'oidc' && v !== 'off') throw new ConfigError('ADMIN_SIGNIN', 'must be stack, oidc or off');
    return v;
  }, 'stack');
  // Each mode reads only its own settings: mode oidc never needs the stack's.
  const service = adminSignin !== 'off';
  const stack = adminSignin === 'stack';
  const oidc = adminSignin === 'oidc';
  // mode oidc: exactly as in the tokens' `iss`, a trailing slash too (Authentik, Auth0);
  // mode stack: slashes cut as up to 0.2.0
  const oidcIssuer = service
    ? take(() => (oidc ? exactHttpUrl(env, 'OIDC_ISSUER', required(env, 'OIDC_ISSUER')) : absoluteHttpUrl(env, 'OIDC_ISSUER', required(env, 'OIDC_ISSUER'))!), '')
    : '';
  const platformUrl = stack ? take(() => absoluteHttpUrl(env, 'PLATFORM_URL', required(env, 'PLATFORM_URL'))!, '') : '';
  const appKey = stack ? take(() => required(env, 'APP_KEY'), '') : '';
  const oidcClientId = oidc
    ? take(() => {
        const v = required(env, 'OIDC_CLIENT_ID');
        if (!/^[\x21-\x7e]{1,255}$/.test(v)) throw new ConfigError('OIDC_CLIENT_ID', 'must be at most 255 printable characters without spaces');
        return v;
      }, '')
    : '';
  const oidcClientSecret = oidc
    ? take(() => {
        const v = required(env, 'OIDC_CLIENT_SECRET');
        if (/[\u0000-\u001f\u007f]/.test(v)) throw new ConfigError('OIDC_CLIENT_SECRET', 'must not contain control characters');
        return v;
      }, '')
    : null;
  const oidcScopes = oidc ? take(() => scopes(env, 'OIDC_SCOPES', 'openid email profile'), '') : 'openid email profile';
  const oidcEmailVerified = oidc
    ? take(() => {
        const v = text(env, 'OIDC_EMAIL_VERIFIED', 'required');
        if (v !== 'required' && v !== 'ignore') throw new ConfigError('OIDC_EMAIL_VERIFIED', 'must be required or ignore');
        return v;
      }, 'required' as const)
    : 'required';
  const adminMailboxSignin = take(() => {
    const v = text(env, 'ADMIN_MAILBOX_SIGNIN', 'off');
    if (v !== 'on' && v !== 'off') throw new ConfigError('ADMIN_MAILBOX_SIGNIN', 'must be on or off');
    return v === 'on';
  }, false);
  const bootstrapServerAdmins = text(env, 'BOOTSTRAP_SERVER_ADMINS', '');
  const bootstrapAddresses = addressList(bootstrapServerAdmins);
  if (adminSignin === 'off' && adminMailboxSignin && bootstrapAddresses.length === 0) {
    // without a sign-in service only these addresses can get in
    problems.push(new ConfigError('BOOTSTRAP_SERVER_ADMINS', 'must name at least one valid address when ADMIN_SIGNIN is off and ADMIN_MAILBOX_SIGNIN is on'));
  }
  const smtpUser = take(() => required(env, 'SMTP_USER'), '');
  const smtpPassword = take(() => required(env, 'SMTP_PASSWORD'), '');
  const smtpFrom = take(() => required(env, 'SMTP_FROM'), '');
  const mailServerName = take(() => hostName(env, 'MAIL_SERVER_NAME'), 'invalid.invalid');
  const mailServerIp = take(() => {
    const ip = required(env, 'MAIL_SERVER_IP');
    if (isIP(ip) === 0) throw new ConfigError('MAIL_SERVER_IP', 'must be an IPv4 or IPv6 address');
    return ip;
  }, '');
  const appleProfileSigning = take(() => {
    const v = text(env, 'APPLE_PROFILE_SIGNING', 'auto');
    if (v !== 'auto' && v !== 'off') throw new ConfigError('APPLE_PROFILE_SIGNING', 'must be auto or off');
    return v;
  }, 'off' as const);

  const trustedProxies = take(() => {
    const entries = list(env, 'TRUSTED_PROXIES', '');
    for (const entry of entries) {
      if (!isIpOrNetwork(entry)) throw new ConfigError('TRUSTED_PROXIES', `has an entry that is no IP or network: ${JSON.stringify(entry)}`);
    }
    return entries;
  }, [] as string[]);
  const dnsPublicResolvers = take(() => {
    const entries = list(env, 'DNS_PUBLIC_RESOLVERS', '1.1.1.1,9.9.9.9');
    for (const entry of entries) {
      if (isIP(entry) === 0) throw new ConfigError('DNS_PUBLIC_RESOLVERS', `has an entry that is no IP: ${JSON.stringify(entry)}`);
    }
    return entries;
  }, [] as string[]);
  const logLevel = take(() => {
    const v = text(env, 'LOG_LEVEL', 'info');
    if (!['debug', 'info', 'warn', 'error'].includes(v)) throw new ConfigError('LOG_LEVEL', 'must be debug, info, warn or error');
    return v as LogLevel;
  }, 'info' as LogLevel);
  const appId = !stack
    ? 'mailadmin'
    : take(() => {
        const v = text(env, 'APP_ID', 'mailadmin');
        if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(v)) throw new ConfigError('APP_ID', 'must be lowercase letters, digits and hyphens');
        return v;
      }, 'mailadmin');

  const config: Config = {
    publicUrl,
    port: take(() => int(env, 'PORT', 8080, 1, 65535), 8080),
    dataDir: text(env, 'DATA_DIR', '/data'),
    serverLabel: text(env, 'SERVER_LABEL', mailServerName.split('.')[0]!),
    trustedProxies,
    workerUrl: take(() => absoluteHttpUrl(env, 'WORKER_URL', 'http://mailadmin-worker:8081')!, ''),
    workerToken,
    adminSignin,
    adminMailboxSignin,
    oidcIssuer,
    oidcDiscoveryUrl: service ? take(() => absoluteHttpUrl(env, 'OIDC_DISCOVERY_URL'), undefined) : undefined,
    oidcTokenEndpoint: service ? take(() => absoluteHttpUrl(env, 'OIDC_TOKEN_ENDPOINT'), undefined) : undefined,
    appId,
    clientId: stack ? `${appId}-app` : oidcClientId,
    oidcClientSecret,
    oidcScopes,
    oidcEmailVerified,
    platformUrl,
    appKey,
    bootstrapServerAdmins,
    bootstrapAddresses,
    smtp: {
      host: text(env, 'SMTP_HOST', 'mailserver'),
      port: take(() => int(env, 'SMTP_PORT', 587, 1, 65535), 587),
      user: smtpUser,
      password: smtpPassword,
      from: smtpFrom,
      tlsServername: text(env, 'SMTP_TLS_SERVERNAME', mailServerName),
      tlsCaFile: value(env, 'SMTP_TLS_CA_FILE'),
    },
    mailRetryDelaysSeconds: take(() => retryDelays(env, 'MAIL_RETRY_DELAYS_SECONDS', [5, 15, 45]), []),
    mailServerName,
    mailServerIp,
    dnsSpfSuggestion: text(env, 'DNS_SPF_SUGGESTION', 'v=spf1 a:{server} ~all'),
    dnsDmarcSuggestion: text(
      env,
      'DNS_DMARC_SUGGESTION',
      'v=DMARC1; p=none; pct=100; rua=mailto:postmaster@{domain}; adkim=s; aspf=r',
    ),
    dnsPublicResolvers,
    dnsServerOverride: value(env, 'DNS_SERVER_OVERRIDE'),
    dnsCheckHourUtc: take(() => int(env, 'DNS_CHECK_HOUR_UTC', 4, 0, 23), 4),
    resetLinkTtlSeconds: take(() => int(env, 'RESET_LINK_TTL_SECONDS', 1800), 1800),
    adminLinkTtlSeconds: take(() => int(env, 'ADMIN_LINK_TTL_SECONDS', 86400), 86400),
    recoveryConfirmTtlSeconds: take(() => int(env, 'RECOVERY_CONFIRM_TTL_SECONDS', 86400), 86400),
    mailboxSessionSeconds: take(() => int(env, 'MAILBOX_SESSION_SECONDS', 900), 900),
    adminSessionIdleSeconds: take(() => int(env, 'ADMIN_SESSION_IDLE_SECONDS', 1800), 1800),
    adminSessionMaxSeconds: take(() => int(env, 'ADMIN_SESSION_MAX_SECONDS', 28800), 28800),
    rlPasswordPerAddress: take(() => int(env, 'RL_PASSWORD_PER_ADDRESS', 5), 5),
    rlPasswordPerIp: take(() => int(env, 'RL_PASSWORD_PER_IP', 20), 20),
    rlPasswordWindowSeconds: take(() => int(env, 'RL_PASSWORD_WINDOW_SECONDS', 900), 900),
    rlLinkPerAddress: take(() => int(env, 'RL_LINK_PER_ADDRESS', 3), 3),
    rlLinkPerIp: take(() => int(env, 'RL_LINK_PER_IP', 10), 10),
    rlLinkWindowSeconds: take(() => int(env, 'RL_LINK_WINDOW_SECONDS', 3600), 3600),
    loginMinResponseMs: take(() => int(env, 'LOGIN_MIN_RESPONSE_MS', 500, 0), 500),
    auditRetentionDays: take(() => int(env, 'AUDIT_RETENTION_DAYS', 365), 365),
    dkimRetireReminderDays: take(() => int(env, 'DKIM_RETIRE_REMINDER_DAYS', 7, 0), 7),
    logLevel,
    operatorName: take(() => displayName(env, 'OPERATOR_NAME') ?? '', ''),
    signinName: take(() => displayName(env, 'SIGNIN_NAME') ?? null, null),
    webmailUrl: take(() => absoluteHttpUrl(env, 'WEBMAIL_URL') ?? null, null),
    timeZone: take(() => timeZone(env, 'TIME_ZONE', 'UTC'), 'UTC'),
    clientImap: take(() => endpoints(env, 'CLIENT_IMAP', [{ port: 993, security: 'tls' }, { port: 143, security: 'starttls' }]), []),
    clientPop3: take(() => endpoints(env, 'CLIENT_POP3', []), []),
    clientSmtp: take(() => endpoints(env, 'CLIENT_SMTP', [{ port: 465, security: 'tls' }, { port: 587, security: 'starttls' }]), []),
    clientSieve: take(() => endpoints(env, 'CLIENT_SIEVE', []), []),
    appleProfileSigning,
    setupPerIp: take(() => int(env, 'RL_SETUP_PER_IP', 30), 30),
    setupWindowSeconds: take(() => int(env, 'RL_SETUP_WINDOW_SECONDS', 900), 900),
  };
  if (problems.length > 0) throw new ConfigErrors(problems);
  return config;
}
