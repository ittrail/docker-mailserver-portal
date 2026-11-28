/**
 * Integration harness: the real worker (registry, handlers, Docker shell) against the
 * pinned docker-mailserver image in the mailadmin-wdev stack. Only `.test` data.
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { Actor } from '@mailadmin/contract';
import { loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/log.js';
import { createDockerShell, type MailserverShell } from '../../src/mailserver/shell.js';
import { createRegistry } from '../../src/tasks/registry.js';
import { createHandlers } from '../../src/tasks/index.js';
import { PATHS } from '../../src/mailserver/paths.js';
import { SWAP_SCRIPT, SWAP_STALE_EXIT } from '../../src/mailserver/files.js';

export const CONTAINER = process.env.MAILSERVER_CONTAINER ?? 'mailadmin-wdev-mailserver-1';
export const SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
/** A local sender: the image refuses senders in domains that do not resolve (reject_unknown_sender_domain). */
export const SENDER = 'itest-probe@beta.test';
export const admin: Actor = { kind: 'server_admin', id: 'itest@ops.test' };

export interface Integration {
  shell: MailserverShell;
  lines: string[];
  /** How often the compare-and-swap script refused a swap because the file had changed. */
  stats: { staleSwaps: number };
  /** Every argv the worker ran (never stdin), oldest first. */
  argvs: string[][];
  run: (task: string, actor: Actor, params?: Record<string, unknown>) => Promise<unknown>;
  sh: (argv: string[], stdin?: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>;
  cat: (path: string) => Promise<string | null>;
}

export function integration(env: Record<string, string> = {}): Integration {
  const lines: string[] = [];
  const config = loadConfig({
    WORKER_TOKEN: 'i'.repeat(40), WORKER_READ_ONLY: 'false', MAILSERVER_CONTAINER: CONTAINER, DOCKER_SOCKET: SOCKET,
    MAX_DELETES_PER_HOUR: '1000', LOG_LEVEL: 'debug', ...env,
  });
  const log = createLogger('debug', (l) => lines.push(l));
  const docker = createDockerShell(config, log);
  const stats = { staleSwaps: 0 };
  const argvs: string[][] = [];
  const shell: MailserverShell = {
    status: () => docker.status(),
    exec: async (argv, options) => {
      argvs.push([...argv]);
      const r = await docker.exec(argv, options);
      if (argv[2] === SWAP_SCRIPT && r.exitCode === SWAP_STALE_EXIT) stats.staleSwaps++;
      return r;
    },
  };
  const runner = createRegistry(createHandlers(), { shell, config, log });
  const sh = (argv: string[], stdin?: string) => shell.exec(argv, { ...(stdin === undefined ? {} : { stdin }), timeoutMs: 120_000 });
  const cat = async (path: string) => {
    const r = await shell.exec(['cat', path], { encoding: 'latin1' });
    return r.exitCode === 0 ? r.stdout : null;
  };
  return { shell, lines, stats, argvs, run: (task, actor, params = {}) => runner(task, { actor, params }, `itest-${randomBytes(3).toString('hex')}`), sh, cat };
}

/** Dovecot's own password check (what IMAP/POP3/SMTP AUTH use). Test passwords only. */
export async function authOk(i: Integration, address: string, password: string): Promise<boolean> {
  const r = await i.sh(['doveadm', 'auth', 'test', '-x', 'service=imap', '--', address, password]);
  return r.exitCode === 0;
}

export function uid(): string {
  return randomBytes(4).toString('hex');
}

/** Submits a message on port 25 from inside the mailserver. 'queued' or 'rejected' (at RCPT). */
export async function deliver(i: Integration, from: string, to: string, subject: string): Promise<'queued' | 'rejected' | string> {
  const r = await i.sh(['swaks', '--server', '127.0.0.1', '--port', '25', '--from', from, '--to', to, '--header', `Subject: ${subject}`, '--body', 'integration test of mailadmin-worker']);
  const out = r.stdout + r.stderr;
  if (/<-\s+250 2\.0\.0 Ok: queued/.test(out)) return 'queued';
  if (/<\*\*\s+5\d\d/.test(out)) return 'rejected';
  return `swaks exit ${r.exitCode}: ${out.slice(-300)}`;
}

/** The path of the message with that subject in a maildir (new/ or cur/, not Dovecot's index files), waiting up to `ms`. */
export async function waitForMail(i: Integration, maildir: string, subject: string, ms = 60_000): Promise<string | null> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const r = await i.sh(['sh', '-c', 'grep -rlF -- "$2" "$1/new" "$1/cur" 2>/dev/null | head -1', 'sh', maildir, `Subject: ${subject}`]);
    if (r.stdout.trim()) return r.stdout.trim();
    await sleep(1000);
  }
  return null;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function maildir(address: string): string {
  const [local, domain] = address.split('@');
  return `${PATHS.mailDir}/${domain}/${local}`;
}

/** Engine API call on the socket (test code only; the worker itself never restarts anything). */
export function engine(method: string, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: SOCKET, method, path, headers: { host: 'docker' } }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function waitHealthy(ms = 240_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const r = await engine('GET', `/containers/${CONTAINER}/json`).catch(() => null);
    if (r && r.status === 200 && JSON.parse(r.body).State?.Health?.Status === 'healthy') return;
    await sleep(2000);
  }
  throw new Error('mailserver did not become healthy');
}
