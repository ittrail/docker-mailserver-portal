/**
 * Entry point: configuration → logger → Docker shell → registry (one write queue shared
 * with the trash purge) → HTTP server. SIGTERM/SIGINT stop accepting requests, let the
 * running write finish and exit.
 */
import type http from 'node:http';
import { ConfigError, loadConfig, type Config } from './config.js';
import { createLogger, type Logger } from './log.js';
import { createServer } from './http/server.js';
import { createDockerShell, type MailserverShell } from './mailserver/shell.js';
import { startPurgeTimer } from './mailserver/trash.js';
import { WriteQueue } from './guard/queue.js';
import { createRegistry } from './tasks/registry.js';
import { createHandlers } from './tasks/index.js';
import { VERSION } from './version.js';

export interface Running {
  server: http.Server;
  config: Config;
  log: Logger;
  stop(): Promise<void>;
}

export async function start(env: NodeJS.ProcessEnv, deps: { shell?: MailserverShell; write?: (line: string) => void } = {}): Promise<Running> {
  const config = loadConfig(env);
  const log = createLogger(config.logLevel, deps.write);
  const shell = deps.shell ?? createDockerShell(config, log);
  const queue = new WriteQueue();
  const runner = createRegistry(createHandlers(), { shell, config, log, queue });
  const server = createServer(config, log, runner);
  const purge = startPurgeTimer({
    shell,
    log,
    now: () => new Date(),
    backupKeep: config.backupKeep,
    readOnly: config.readOnly,
    enqueue: (job) => queue.run(job),
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, () => {
      server.off('error', reject);
      resolve();
    });
  });
  log.info('worker started', {
    version: VERSION,
    port: config.port,
    container: config.container,
    readOnly: config.readOnly,
    maxDeletesPerHour: config.maxDeletesPerHour,
    trashRetentionDays: config.trashRetentionDays,
  });
  if (config.readOnly) log.warn('read-only mode: every task that would change the mailserver is refused (WORKER_READ_ONLY=false to allow changes)');

  let stopping: Promise<void> | null = null;
  const stop = () => {
    stopping ??= (async () => {
      log.info('worker stopping');
      purge.stop();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      });
      await queue.drain();
      log.info('worker stopped');
    })();
    return stopping;
  };
  return { server, config, log, stop };
}

async function main(): Promise<void> {
  let running: Running;
  try {
    running = await start(process.env);
  } catch (err) {
    const message = err instanceof ConfigError ? err.message : 'startup failed';
    process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: 'worker not started', reason: message }) + '\n');
    if (!(err instanceof ConfigError)) process.stderr.write(String(err instanceof Error ? err.message : err) + '\n');
    process.exit(1);
  }
  const shutdown = () => {
    const hard = setTimeout(() => process.exit(1), 25_000);
    hard.unref();
    void running.stop().then(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

if (require.main === module) void main();
