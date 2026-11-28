/**
 * The process: read the environment, open the database in DATA_DIR, wire the real worker
 * client, sign-in, mailer and DNS client, serve HTTP on PORT and run the background jobs.
 * SIGTERM/SIGINT stop the jobs, let open requests and mail attempts under way finish, drop
 * mails that wait for a retry (their number is logged), then exit.
 */
import fs from 'node:fs';
import http, { type Server } from 'node:http';
import path from 'node:path';
import type { Express } from 'express';
import { loadConfig, type Config } from './config.js';
import { createLogger } from './log.js';
import { openDatabase } from './db/db.js';
import { createWorker } from './worker/client.js';
import { guardWorker } from './worker/guard.js';
import { createSignIn } from './auth/oidc.js';
import { ensureBootstrapAdmins } from './auth/principal.js';
import { audit } from './db/audit.js';
import { removeRecoveryContact } from './db/recovery.js';
import { revokeLinks } from './policy/links.js';
import { maskAddress } from './policy/mask.js';
import { createMailer } from './mail/mailer.js';
import { emailChannel } from './mail/channel.js';
import { Outbox } from './mail/outbox.js';
import { createDnsClient } from './dns/client.js';
import { Background } from './jobs/background.js';
import { Scheduler } from './jobs/scheduler.js';
import { SessionStore } from './http/session.js';
import { createApp, type AppDeps } from './app.js';

export const DB_FILE = 'mailadmin.sqlite';

export interface Running {
  server: Server;
  scheduler: Scheduler;
  stop(): Promise<void>;
}

/** Serve a complete set of dependencies: bootstrap admins, HTTP, jobs. */
export async function serve(
  deps: AppDeps,
  opts: { host?: string; createServer?: (app: Express) => Server; jobs?: boolean } = {},
): Promise<Running> {
  const { config, log } = deps;
  const added = ensureBootstrapAdmins(deps.db, config.bootstrapServerAdmins, deps.clock());
  if (added.length) log.info('bootstrap server admins added', { count: added.length });
  if (config.adminSignin === 'off' && !config.adminMailboxSignin) {
    log.warn('no admin sign-in is switched on: only self-service and /setup are available');
  }
  if (config.adminSignin === 'off' && config.adminMailboxSignin) cleanUpBootstrapAddresses(deps);

  const app = createApp(deps);
  const server = (opts.createServer ?? ((a) => http.createServer(a)))(app);
  server.requestTimeout = 120_000;
  server.headersTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, opts.host ?? '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });

  // The jobs call the worker through the same scope guard as the pages.
  const scheduler = new Scheduler(
    {
      config,
      db: deps.db,
      worker: guardWorker(deps.worker, log),
      log,
      sessions: new SessionStore(deps.db, config),
      outbox: deps.outbox,
      channel: deps.channel ?? emailChannel(deps.outbox),
      background: deps.background,
      dns: deps.dns,
    },
    deps.clock,
  );
  if (opts.jobs !== false) scheduler.start();
  log.info('portal listening', { port: config.port });

  let stopping: Promise<void> | null = null;
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      scheduler.stop();
      deps.signin.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      });
      // mails waiting for a retry are dropped (their number is logged); attempts under way finish
      deps.outbox.stop();
      await deps.background.idle();
      deps.db.close();
    })());
  return { server, scheduler, stop };
}

/**
 * Only the mailbox password, no sign-in service: the bootstrap addresses
 * count as released, so at every start their open links expire, their mailbox sessions
 * end and their recovery address goes. One log line (the address masked) and one audit
 * entry per address.
 */
function cleanUpBootstrapAddresses(deps: AppDeps): void {
  const { db, config, log } = deps;
  const now = deps.clock();
  const sessions = new SessionStore(db, config);
  for (const address of config.bootstrapAddresses) {
    const links = revokeLinks(db, address);
    const ended = sessions.destroyMailboxSessions(address);
    const recovery = removeRecoveryContact(db, address) ? 1 : 0;
    log.info('bootstrap address: links, mailbox sessions and recovery address removed', { address: maskAddress(address), links, sessions: ended, recovery });
    audit(db, now, { actor: 'portal', role: 'system', ip: '', action: 'admin.bootstrap_cleanup', target: address, outcome: 'ok', detail: `links=${links},sessions=${ended},recovery=${recovery}` });
  }
}

/** Production dependencies from a configuration. */
export function productionDeps(config: Config): AppDeps {
  const log = createLogger({ level: config.logLevel, base: { service: 'mailadmin-portal' } });
  fs.mkdirSync(config.dataDir, { recursive: true });
  const clock = () => new Date();
  const db = openDatabase(path.join(config.dataDir, DB_FILE));
  const mailer = createMailer(config, log);
  const background = new Background(log);
  return {
    config,
    log,
    clock,
    db,
    worker: createWorker(config, log),
    signin: createSignIn(config, log),
    mailer,
    outbox: new Outbox({ mailer, db, log, clock, background }, { delaysMs: config.mailRetryDelaysSeconds.map((s) => s * 1000) }),
    background,
    dns: createDnsClient(config),
  };
}

async function main(): Promise<void> {
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    // One line that names the variable and the reason, never a secret value.
    process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: (err as Error).message }) + '\n');
    process.exit(1);
  }
  const deps = productionDeps(config);
  const { log } = deps;
  process.on('unhandledRejection', (err) => log.error('unhandled rejection', { error: err }));
  const running = await serve(deps);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      log.info('shutting down', { signal });
      running.stop().then(
        () => process.exit(0),
        (err: unknown) => {
          log.error('shutdown failed', { error: err });
          process.exit(1);
        },
      );
    });
  }
}

if (require.main === module) {
  main().catch((err: unknown) => {
    process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: 'start failed', error: (err as Error).message }) + '\n');
    process.exit(1);
  });
}
