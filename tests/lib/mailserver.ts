/**
 * Helpers that act on the real mailserver container through `docker exec`: the image's
 * own tools (`setup`, `doveadm`, `supervisorctl`, `fail2ban-client`) and its files.
 * Values are passed as arguments or on stdin, never spliced into a shell script.
 */
import { createHash } from 'node:crypto';
import { ENV } from './env.js';
import { exec, inspect, recreate, restart, start, stop, type ExecResult } from './docker.js';
import { MS } from './fixtures.js';

export { MS };

const C = (): string => ENV.mailserverContainer;

export async function run(argv: readonly string[], opts: { stdin?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
  return exec(C(), argv, opts);
}

/** Like run(), but throws with stderr on a non-zero exit. Returns stdout as text. */
export async function must(argv: readonly string[], opts: { stdin?: string; timeoutMs?: number } = {}): Promise<string> {
  const r = await run(argv, opts);
  if (r.exitCode !== 0) {
    throw new Error(`${argv.join(' ')} exited ${r.exitCode}: ${r.stderr.toString()}${r.stdout.toString()}`);
  }
  return r.stdout.toString('utf8');
}

/** Write a file in the container in place (`cat > file`), content on stdin. Keeps inode, owner, mode. */
export async function writeInPlace(path: string, content: string): Promise<void> {
  await must(['sh', '-c', 'cat > "$1"', 'sh', path], { stdin: content });
}

/** Replace a file by rename (write a temp file next to it, then mv), as an atomic writer would. */
export async function writeByRename(path: string, content: string): Promise<void> {
  await must(['sh', '-c', 'cat > "$1.tmp-test" && mv -f "$1.tmp-test" "$1"', 'sh', path], { stdin: content });
}

/**
 * `doveadm auth login <user> <password>` — Dovecot's own passdb + userdb lookup, the same one
 * IMAP uses. `home` tells whose Maildir the login opens.
 */
export async function doveadmLogin(user: string, password: string): Promise<{ ok: boolean; home: string | null }> {
  const r = await run(['doveadm', 'auth', 'login', user, password]);
  const out = r.stdout.toString('utf8') + r.stderr.toString('utf8');
  return { ok: r.exitCode === 0 && /auth succeeded/.test(out), home: /\bhome=(\S+)/.exec(out)?.[1] ?? null };
}

export async function readText(path: string): Promise<string> {
  return must(['cat', '--', path]);
}

export async function exists(path: string): Promise<boolean> {
  return (await run(['test', '-e', path])).exitCode === 0;
}

export function sha512(text: string | Buffer): string {
  return createHash('sha512').update(text).digest('hex');
}

/**
 * The change detector's record (`/tmp/docker-mailserver-config-chksum`) holds the
 * sha512 of each monitored file as of the last change it finished applying (it is
 * renamed into place only after Postfix and Dovecot were reloaded). When the record
 * matches the file's current content, the mailserver has applied that content.
 */
export async function changeApplied(path: string): Promise<boolean> {
  const content = await run(['cat', '--', path]);
  const record = await run(['cat', '--', MS.chksum]);
  if (record.exitCode !== 0) return false;
  const want = content.exitCode === 0 ? sha512(content.stdout) : null;
  const line = record.stdout.toString('utf8').split('\n').find((l) => l.endsWith(`  ${path}`));
  if (want === null) return line === undefined;
  return line?.startsWith(want) ?? false;
}

export async function waitUntilApplied(path: string, timeoutMs = 60_000): Promise<number> {
  const t0 = Date.now();
  for (;;) {
    if (await changeApplied(path)) return Date.now() - t0;
    if (Date.now() - t0 > timeoutMs) throw new Error(`${path}: change not applied within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** `supervisorctl status` as a map name → state. */
export async function supervisorStatus(): Promise<Map<string, string>> {
  const r = await run(['supervisorctl', 'status']);
  const map = new Map<string, string>();
  for (const line of r.stdout.toString('utf8').split('\n')) {
    const m = /^(\S+)\s+(\S+)/.exec(line);
    if (m?.[1] && m[2]) map.set(m[1], m[2]);
  }
  return map;
}

export async function health(): Promise<string | null> {
  const info = await inspect(C());
  return info?.State?.Health?.Status ?? null;
}

/**
 * Ready for tests: container healthy, Postfix/Dovecot/OpenDKIM/fail2ban RUNNING and the
 * change detector up (it records its first checksum file at the end of startup).
 */
export async function waitReady(timeoutMs = Number(process.env.READY_TIMEOUT_MS ?? 240_000)): Promise<void> {
  const t0 = Date.now();
  let last = '';
  for (;;) {
    try {
      const h = await health();
      const s = await supervisorStatus();
      const need = ['postfix', 'dovecot', 'opendkim', 'fail2ban', 'changedetector'];
      const notRunning = need.filter((n) => s.get(n) !== 'RUNNING');
      const chk = await exists(MS.chksum);
      last = `health=${h} notRunning=${notRunning.join(',')} chksum=${chk}`;
      if (h === 'healthy' && notRunning.length === 0 && chk) return;
    } catch (e) {
      last = String(e);
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`mailserver not ready after ${timeoutMs} ms: ${last}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

export async function stopMailserver(): Promise<void> {
  await stop(C(), 60);
}

export async function startMailserver(): Promise<void> {
  await start(C());
  await waitReady();
}

export async function restartMailserver(): Promise<void> {
  await restart(C(), 60);
  await waitReady();
}

/**
 * A new mailserver container from the same configuration and volumes (what an image update
 * or `docker compose up --force-recreate` does). Unlike restartMailserver(), the image's
 * setup runs again and copies the configuration volume into place (docs/dms-notes.md F6).
 * Returns the new container id.
 */
export async function recreateMailserver(): Promise<string> {
  const id = await recreate(C(), 60);
  await waitReady();
  return id;
}

/**
 * Restarts fail2ban alone, as supervisord does after a crash: it reads the jail files again
 * and restores its current bans from the database. Test code only; the worker never does it.
 */
export async function restartFail2ban(): Promise<void> {
  const r = await run(['supervisorctl', 'restart', 'fail2ban'], { timeoutMs: 120_000 });
  const out = r.stdout.toString('utf8') + r.stderr.toString('utf8');
  if (!/fail2ban: started/.test(out)) throw new Error(`supervisorctl restart fail2ban: ${out}`);
  await waitFail2ban();
}

/** Until fail2ban answers with its three jails (supervisor's RUNNING comes before that). */
export async function waitFail2ban(timeoutMs = 60_000): Promise<void> {
  const t0 = Date.now();
  for (;;) {
    const s = await run(['fail2ban-client', 'status']);
    if (s.exitCode === 0 && /Jail list:\s*custom, dovecot, postfix\s*$/m.test(s.stdout.toString('utf8'))) return;
    if (Date.now() - t0 > timeoutMs) throw new Error(`fail2ban did not answer with its jails within ${timeoutMs} ms`);
    await new Promise((res) => setTimeout(res, 1000));
  }
}

/** The image's own `setup` command. */
export async function setup(args: readonly string[]): Promise<ExecResult> {
  return run(['setup', ...args], { timeoutMs: 120_000 });
}

/** Lines of the mail log appended after `fromBytes` (use logSize() before acting). */
export async function logSize(path = MS.mailLog): Promise<number> {
  const r = await run(['stat', '-c', '%s', path]);
  return r.exitCode === 0 ? Number(r.stdout.toString().trim()) : 0;
}

export async function logSince(fromBytes: number, path = MS.mailLog): Promise<string> {
  const r = await run(['tail', '-c', `+${fromBytes + 1}`, path]);
  return r.stdout.toString('utf8');
}

/**
 * A submission outage for chosen clients (`security/35-mail-outage`). An nftables table
 * of its own in the mailserver's network namespace answers their connections to port 587 with
 * a TCP reset, so they see ECONNREFUSED, and counts every one it refused. Postfix keeps
 * running, other clients and port 25 are not touched, and no Postfix setting (such as the
 * test-only `service_throttle_time`) makes it shorter or longer: it lasts until `end()`.
 */
const OUTAGE_TABLE = 'mailadmin_test_outage';

export interface SubmissionOutage {
  /** Connections to 587 refused so far (one per send attempt). */
  refused(): Promise<number>;
  end(): Promise<void>;
}

export async function submissionOutage(clients: readonly string[]): Promise<SubmissionOutage> {
  for (const ip of clients) if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) throw new Error(`not an IPv4 address: ${ip}`);
  await run(['nft', 'delete', 'table', 'inet', OUTAGE_TABLE]); // left over from an aborted run, if any
  await must(['nft', 'add', 'table', 'inet', OUTAGE_TABLE]);
  await must(['nft', 'add', 'chain', 'inet', OUTAGE_TABLE, 'input', '{', 'type', 'filter', 'hook', 'input', 'priority', '0', ';', 'policy', 'accept', ';', '}']);
  await must(['nft', 'add', 'rule', 'inet', OUTAGE_TABLE, 'input', 'ip', 'saddr', '{', clients.join(', '), '}', 'tcp', 'dport', '587', 'counter', 'reject', 'with', 'tcp', 'reset']);
  let ended = false;
  return {
    async refused() {
      const out = await must(['nft', 'list', 'table', 'inet', OUTAGE_TABLE]);
      return Number(/counter packets (\d+)/.exec(out)?.[1] ?? NaN);
    },
    async end() {
      if (ended) return;
      ended = true;
      await must(['nft', 'delete', 'table', 'inet', OUTAGE_TABLE]);
    },
  };
}
