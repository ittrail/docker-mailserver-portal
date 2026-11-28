/**
 * `npm run dev` (inside the dev container): the portal with the fake worker, a mailer that
 * prints every mail, the fake DNS and a built-in test sign-in, for looking at the pages.
 * Nothing here talks to a real server. Not part of the image.
 *
 *   https://localhost:38080   the portal (self-signed certificate, accept it once)
 *   http://localhost:38081    the test sign-in: type any address, no password
 *
 * Seeded: server admin root@ops.test, domain admin anna@alpha.test (alpha.test, iota.test);
 * every fake mailbox has the password `seedPassword(address)` (printed below).
 *
 * The instance settings of v0.2 are all set, with invented names (an operator "Example
 * Hosting", POP3, filters, webmail). `DEV_MINIMAL=1` leaves every optional one at its
 * default instead, to see the pages as an update that sets nothing new shows them.
 * `DEV_NO_SIGNER=1`: the fake worker can sign but reports no signer (what /setup says then).
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { openDatabase } from '../src/db/db.js';
import { addDomainAdmin } from '../src/db/admins.js';
import { createSignIn } from '../src/auth/oidc.js';
import { Background } from '../src/jobs/background.js';
import { Outbox } from '../src/mail/outbox.js';
import { serve } from '../src/main.js';
import type { Mailer, OutgoingMail } from '../src/mail/mailer.js';
import { FakeWorker, SIGNING_OK, seedPassword } from './fake-worker.js';
import { FakeStack } from './fake-signin.js';
import { FakeDns } from './fake-dns.js';

const PORTAL = process.env.DEV_PUBLIC_URL ?? 'https://localhost:38080';
const SIGNIN = process.env.DEV_SIGNIN_URL ?? 'http://localhost:38081';
const ISSUER = `${SIGNIN}/realms/dev`;
const MAIL_HOST = 'mail.beispiel.test';
const MAIL_IP = '203.0.113.24';
const minimal = process.env.DEV_MINIMAL === '1';
const noSigner = process.env.DEV_NO_SIGNER === '1';
const instance: Record<string, string> = minimal
  ? {}
  : {
      OPERATOR_NAME: 'Example Hosting',
      SIGNIN_NAME: 'Example Login',
      WEBMAIL_URL: 'https://webmail.beispiel.test',
      CLIENT_POP3: '995/tls',
      CLIENT_SIEVE: '4190/starttls',
      TIME_ZONE: 'Europe/Vienna',
    };

const config = loadConfig({
  ADMIN_SIGNIN: 'stack',
  ADMIN_MAILBOX_SIGNIN: 'on',
  PUBLIC_URL: PORTAL,
  PORT: '8080',
  WORKER_TOKEN: 'dummy-dev-worker-token-0123456789abcdef',
  OIDC_ISSUER: ISSUER,
  PLATFORM_URL: `${SIGNIN}/platform`,
  APP_KEY: 'ssk_dev_dummy_app_key',
  SMTP_USER: 'portal@portal.test',
  SMTP_PASSWORD: 'dummy-dev-smtp-password',
  SMTP_FROM: 'Mail-Verwaltung <portal@portal.test>',
  MAIL_SERVER_NAME: MAIL_HOST,
  MAIL_SERVER_IP: MAIL_IP,
  ...instance,
  BOOTSTRAP_SERVER_ADMINS: 'root@ops.test',
  TRUSTED_PROXIES: '127.0.0.1',
  DNS_SERVER_OVERRIDE: '127.0.0.1:5353',
  LOGIN_MIN_RESPONSE_MS: '200',
  LOG_LEVEL: 'info',
});
const log = createLogger({ level: 'info', base: { service: 'mailadmin-portal-dev' } });
const stack = new FakeStack({ issuer: ISSUER, platformUrl: config.platformUrl, clientId: config.clientId });
const db = openDatabase(':memory:');
addDomainAdmin(db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', new Date());
addDomainAdmin(db, 'anna@alpha.test', 'iota.test', 'root@ops.test', new Date());

/** Prints each mail; in the dev setup the links in them are what you click. */
const printingMailer: Mailer = {
  async send(mail: OutgoingMail) {
    process.stdout.write(`\n----- mail to ${mail.to}: ${mail.subject}\n${mail.text}\n----- end of mail\n`);
  },
};

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The test sign-in: the authorization endpoint asks for an address and sends the browser back. */
const signinServer = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', SIGNIN);
  const authPath = new URL(`${ISSUER}/protocol/openid-connect/auth`).pathname;
  const logoutPath = new URL(`${ISSUER}/protocol/openid-connect/logout`).pathname;
  if (req.method === 'GET' && url.pathname === authPath) {
    const q = escape(url.search.slice(1));
    const pick = ['root@ops.test', 'anna@alpha.test', 'nobody@example.test']
      .map((e) => `<button name="email" value="${e}">${e}</button>`)
      .join(' ');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Test sign-in</title>
<h1>Test sign-in (dev only)</h1><form method="post"><input type="hidden" name="q" value="${q}">
<p>${pick}</p><p><label>Other address <input name="email" type="email"></label> <button>Sign in</button></p></form>`);
    return;
  }
  if (req.method === 'POST' && url.pathname === authPath) {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const form = new URLSearchParams(body);
      const q = new URLSearchParams(form.get('q') ?? '');
      const email = (form.getAll('email').find((e) => e.trim() !== '') ?? '').trim();
      const back = q.get('redirect_uri') ?? '';
      if (!email || !back.startsWith(`${PORTAL}/`)) {
        res.writeHead(400, { 'content-type': 'text/plain' }).end('need an address and a redirect_uri of the portal');
        return;
      }
      const { code, state } = stack.authorize(`${ISSUER}/protocol/openid-connect/auth?${q}`, { email });
      res.writeHead(303, { location: `${back}?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}` }).end();
    });
    return;
  }
  if (url.pathname === logoutPath) {
    const back = url.searchParams.get('post_logout_redirect_uri') ?? '';
    res.writeHead(303, { location: back.startsWith(`${PORTAL}/`) || back === PORTAL ? back : `${PORTAL}/` }).end();
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
});

/**
 * alpha.test set up as the operator would, with the optional records in each state:
 * autoconfig present, autodiscover missing, imaps present, submissions pointing elsewhere.
 */
function devDns(worker: FakeWorker): FakeDns {
  const dns = new FakeDns();
  const key = worker.state.dkim['alpha.test']?.active;
  dns.setMx('alpha.test', [10, `${MAIL_HOST}.`]);
  dns.setTxt('alpha.test', `v=spf1 a:${MAIL_HOST} ~all`);
  dns.setAddresses(MAIL_HOST, MAIL_IP);
  if (key) dns.setTxt(key.dnsName, key.dnsValue);
  dns.setTxt('_dmarc.alpha.test', 'v=DMARC1; p=none; rua=mailto:postmaster@alpha.test');
  dns.setCname('autoconfig.alpha.test', `${new URL(PORTAL).hostname}.`);
  dns.setSrv('_imaps._tcp.alpha.test', [0, 1, 993, `${MAIL_HOST}.`]);
  dns.setSrv('_pop3s._tcp.alpha.test', [0, 1, 995, `${MAIL_HOST}.`]);
  dns.setSrv('_submissions._tcp.alpha.test', [0, 1, 465, 'smtp.anderswo.test.']);
  return dns;
}

async function main(): Promise<void> {
  const key = fs.readFileSync(process.env.DEV_TLS_KEY ?? '/tmp/dev.key');
  const cert = fs.readFileSync(process.env.DEV_TLS_CERT ?? '/tmp/dev.crt');
  signinServer.listen(8081, '0.0.0.0');
  const background = new Background(log);
  const clock = () => new Date();
  const worker = new FakeWorker({ latencyMs: 30, signing: { ...SIGNING_OK, signer: noSigner ? null : MAIL_HOST } });
  const running = await serve(
    {
      config,
      log,
      clock,
      db,
      worker,
      signin: createSignIn(config, log, { fetch: stack.fetch, retryDelaysMs: [50] }),
      mailer: printingMailer,
      outbox: new Outbox({ mailer: printingMailer, db, log, clock, background }, { delaysMs: config.mailRetryDelaysSeconds.map((s) => s * 1000) }),
      background,
      dns: devDns(worker),
    },
    { createServer: (app) => https.createServer({ key, cert }, app) },
  );
  process.stdout.write(
    `\nmailadmin-portal dev: ${PORTAL}  (test sign-in at ${SIGNIN})\n` +
      `server admin root@ops.test, domain admin anna@alpha.test; mailbox carl@alpha.test password: ${seedPassword('carl@alpha.test')}\n\n`,
  );
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      signinServer.close();
      void running.stop().then(() => process.exit(0));
    });
  }
}

void main();
