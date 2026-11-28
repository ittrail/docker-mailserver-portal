import type { AddressInfo } from 'node:net';
import http, { type Server } from 'node:http';
import { createApp, routeManifest, type AppDeps } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { createLogger, type LogLine } from '../src/log.js';
import type { RouteSpec, ManifestEntry } from '../src/http/routes.js';
import { openDatabase } from '../src/db/db.js';
import { createSignIn } from '../src/auth/oidc.js';
import { FakeWorker, type FakeOptions } from './fake-worker.js';
import { FakeStack, type Person } from './fake-signin.js';
import { FakeMailer } from './fake-mailer.js';
import { Outbox } from '../src/mail/outbox.js';
import { Background } from '../src/jobs/background.js';
import { FakeDns, DNS_ENV } from './fake-dns.js';

export const TEST_ENV: Record<string, string> = {
  ADMIN_SIGNIN: 'stack',
  PUBLIC_URL: 'https://mailadmin.test',
  WORKER_TOKEN: 'dummy-worker-token-0123456789abcdef0123',
  OIDC_ISSUER: 'https://signin.test/realms/saas-stack',
  PLATFORM_URL: 'https://platform.signin.test',
  APP_KEY: 'ssk_test_dummy_app_key',
  SMTP_USER: 'portal@portal.test',
  SMTP_PASSWORD: 'dummy-smtp-password',
  SMTP_FROM: 'Mail-Verwaltung <portal@portal.test>',
  TRUSTED_PROXIES: '10.255.255.1',
  LOGIN_MIN_RESPONSE_MS: '20',
  LOG_LEVEL: 'debug',
  ...DNS_ENV,
};

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ ...TEST_ENV, ...env });
}

export interface CapturedLog {
  log: ReturnType<typeof createLogger>;
  lines: LogLine[];
  raw: string[];
}

export function captureLog(level: 'debug' | 'info' = 'debug'): CapturedLog {
  const raw: string[] = [];
  const lines: LogLine[] = [];
  const log = createLogger({
    level,
    write: (line) => {
      raw.push(line);
      lines.push(JSON.parse(line) as LogLine);
    },
  });
  return { log, lines, raw };
}

/** A clock tests move by hand. */
export class TestClock {
  ms: number;
  constructor(start = Date.now()) {
    this.ms = start;
  }
  readonly now = (): Date => new Date(this.ms);
  advance(seconds: number): void {
    this.ms += seconds * 1000;
  }
}

export interface StartOptions {
  env?: Record<string, string>;
  extraRoutes?: RouteSpec[];
  deps?: Partial<AppDeps>;
  fake?: FakeOptions;
  /** Delays between registration attempts. */
  retryDelaysMs?: number[];
  /** Delays before mail retries; default: as many as MAIL_RETRY_DELAYS_SECONDS lists, 1 ms each. */
  mailRetryDelaysMs?: number[];
  registrationFails?: boolean;
  /** The sign-in stand-in: whether its discovery names an end_session_endpoint (default true). */
  endSession?: boolean;
  /** The sign-in stand-in's end_session_endpoint, when not on the issuer (another origin). */
  endSessionEndpoint?: string;
}

export interface TestApp {
  url: string;
  deps: AppDeps;
  config: Config;
  fake: FakeWorker;
  stack: FakeStack;
  mailer: FakeMailer;
  dns: FakeDns;
  /** Wait until every background task (mails after a response) has finished. */
  idle(): Promise<void>;
  clock: TestClock;
  logs: LogLine[];
  rawLogs: string[];
  /** Resolves once sign-in is available (registration succeeded). */
  signinReady(): Promise<void>;
  client(headers?: Record<string, string>): Client;
  signIn(person: Person | string): Promise<Client>;
  close(): Promise<void>;
}

export async function startApp(opts: StartOptions = {}): Promise<TestApp> {
  const config = testConfig(opts.env);
  const captured = captureLog();
  const clock = new TestClock();
  const fake = new FakeWorker({ clock: clock.now, ...opts.fake });
  // In mode oidc and off the portal knows no platform URL: the stand-in still answers at the
  // stack's, so a request there would be counted (registrationCalls, requests).
  const stack = new FakeStack({
    issuer: config.oidcIssuer || TEST_ENV.OIDC_ISSUER!,
    platformUrl: config.platformUrl || TEST_ENV.PLATFORM_URL!,
    clientId: config.clientId || 'mailadmin-app',
    clientSecret: config.oidcClientSecret ?? undefined,
    endSession: opts.endSession,
    endSessionEndpoint: opts.endSessionEndpoint,
    // mode oidc keeps OIDC_ISSUER as written; the stand-in then does the same
    exactIssuer: config.adminSignin === 'oidc',
  });
  stack.registrationFails = opts.registrationFails ?? false;
  const signin = createSignIn(config, captured.log, { fetch: stack.fetch, retryDelaysMs: opts.retryDelaysMs ?? [20] });
  const mailer = new FakeMailer();
  const dns = new FakeDns();
  const db = opts.deps?.db ?? openDatabase(':memory:');
  const background = opts.deps?.background ?? new Background(captured.log);
  const delaysMs = opts.mailRetryDelaysMs ?? config.mailRetryDelaysSeconds.map(() => 1);
  const deps: AppDeps = {
    config,
    log: captured.log,
    clock: clock.now,
    db,
    worker: fake,
    signin,
    mailer,
    outbox: new Outbox({ mailer: opts.deps?.mailer ?? mailer, db, log: captured.log, clock: clock.now, background }, { delaysMs }),
    background,
    dns,
    ...opts.deps,
  };
  const app = createApp(deps, { extraRoutes: opts.extraRoutes });
  // fetch() cannot set Host and always sends the listener's own address. A reverse proxy
  // passes the public host name on, so that address stands for PUBLIC_URL's host here;
  // any other Host (sent with rawRequest) reaches the app as it is.
  const publicHost = new URL(config.publicUrl).host;
  let ownHost = '';
  const server: Server = http.createServer((req, res) => {
    if (req.headers.host === ownHost) req.headers.host = publicHost;
    app(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  ownHost = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = `http://${ownHost}`;
  const t: TestApp = {
    url,
    deps,
    config,
    fake,
    stack,
    mailer,
    dns,
    idle: () => deps.background.idle(),
    clock,
    logs: captured.lines,
    rawLogs: captured.raw,
    signinReady: async () => {
      for (let i = 0; i < 200 && !deps.signin.available(); i++) await new Promise((r) => setTimeout(r, 10));
      if (!deps.signin.available()) throw new Error('sign-in never became available');
    },
    client: (headers) => new Client(url, headers),
    signIn: async (person) => {
      await t.signinReady();
      const p = typeof person === 'string' ? { email: person } : person;
      const c = new Client(url);
      // with the mailbox switch on, /admin/login is a page; the service's button leads here
      const start = await c.get(config.adminMailboxSignin ? '/admin/login/service' : '/admin/login');
      if (start.status !== 303) throw new Error(`/admin/login answered ${start.status}`);
      const { code, state } = stack.authorize(start.headers.get('location') ?? '', p);
      const back = await c.get(`/admin/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`);
      if (back.status !== 303) throw new Error(`/admin/callback answered ${back.status}: ${await back.text()}`);
      return c;
    },
    close: async () => {
      deps.signin.stop();
      deps.outbox.stop();
      await deps.background.idle();
      await new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
      deps.db.close();
    },
  };
  return t;
}

/**
 * What Chromium really sends with a same-origin form POST from a page served with
 * `Referrer-Policy: no-referrer`: the literal `Origin: null`, Fetch Metadata,
 * no Referer.
 */
export const CHROMIUM_FORM_POST: Readonly<Record<string, string>> = {
  origin: 'null',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
};

/** A browser stand-in: keeps cookies, never follows redirects, reads CSRF tokens from forms. */
export class Client {
  readonly cookies = new Map<string, string>();
  /**
   * Send CHROMIUM_FORM_POST with every POST (default), so every HTTP test posts the way a
   * real browser does. Set to false for a client without Fetch Metadata (curl).
   */
  browser = true;
  constructor(
    readonly base: string,
    readonly headers: Record<string, string> = {},
  ) {}

  cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  private remember(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair = '', ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const expired = attrs.some((a) => /^\s*max-age=0/i.test(a)) || value === '';
      if (expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async get(path: string, headers: Record<string, string> = {}): Promise<Response> {
    const res = await fetch(this.base + path, {
      redirect: 'manual',
      headers: { ...this.headers, ...headers, ...(this.cookies.size ? { cookie: this.cookieHeader() } : {}) },
    });
    this.remember(res);
    return res;
  }

  async post(path: string, form: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
    const res = await fetch(this.base + path, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        ...(this.browser ? CHROMIUM_FORM_POST : {}),
        ...this.headers,
        ...headers,
        'content-type': 'application/x-www-form-urlencoded',
        ...(this.cookies.size ? { cookie: this.cookieHeader() } : {}),
      },
      body: new URLSearchParams(form).toString(),
    });
    this.remember(res);
    return res;
  }

  /** Load a page and return its CSRF token. */
  async csrf(path = '/'): Promise<string> {
    const res = await this.get(path);
    const body = await res.text();
    const token = /name="_csrf" value="([^"]+)"/.exec(body)?.[1];
    if (!token) throw new Error(`no CSRF token on ${path} (${res.status})`);
    return token;
  }

  /** GET the page with the form, then POST it with the page's CSRF token. */
  async submit(formPage: string, action: string, form: Record<string, string>): Promise<Response> {
    const token = await this.csrf(formPage);
    return this.post(action, { _csrf: token, ...form });
  }
}

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
}

/**
 * One request with exactly these headers, Host included (fetch() cannot send another
 * Host). For the routes that answer under foreign host names.
 */
export function rawRequest(
  base: string,
  path: string,
  opts: {
    method?: string;
    host: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
    /** Send `path` exactly as written (`//admin`, `/a/../b`, `%2f`), not as a URL would normalize it. */
    verbatim?: boolean;
    /** Send the body as these chunks, `Transfer-Encoding: chunked`, without Content-Length. */
    chunks?: Array<string | Buffer>;
  },
): Promise<RawResponse> {
  const server = new URL(base);
  const target = opts.verbatim ? null : new URL(path, base);
  const sentPath = target ? target.pathname + target.search : path;
  const length = opts.body !== undefined && !opts.chunks ? { 'content-length': String(Buffer.byteLength(opts.body)) } : {};
  const chunked = opts.chunks ? { 'transfer-encoding': 'chunked' } : {};
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: server.hostname, port: server.port, path: sentPath, method: opts.method ?? 'GET', headers: { host: opts.host, ...opts.headers, ...length, ...chunked } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text: body.toString('utf8') });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (opts.chunks) for (const c of opts.chunks) req.write(c);
    else if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

/** Fill the path parameters of a manifest entry with plausible values. */
export function samplePath(entry: ManifestEntry, values: Record<string, string> = {}): string {
  const defaults: Record<string, string> = {
    token: 'A'.repeat(43),
    domain: 'alpha.test',
    address: 'carl@alpha.test',
    id: 'trash-0001-abcdef',
    ...values,
  };
  return entry.path.replace(/:(\w+)/g, (_m, name: string) => encodeURIComponent(defaults[name] ?? 'x')).replace('/*', '/style.css');
}

export function manifest(): ManifestEntry[] {
  return routeManifest();
}

export function testidsOf(body: string): string[] {
  return [...body.matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]!);
}
