import fs from 'node:fs';
import path from 'node:path';
import type { Actor } from '@mailadmin/contract';
import { loadConfig, type Config } from '../src/config.js';
import { createLogger, type Logger } from '../src/log.js';
import { createRegistry } from '../src/tasks/registry.js';
import { createHandlers, type HandlerOptions } from '../src/tasks/index.js';
import { PATHS } from '../src/mailserver/paths.js';
import { TaskError } from '../src/http/errors.js';
import { FakeShell } from './fake-shell.js';
import { FakeDovecot } from './fake-dovecot.js';
import assert from 'node:assert/strict';

/** Compiled tests live in dist/test/…; fixtures stay in the source tree. */
const FIXTURES = path.resolve(__dirname, '..', '..', 'test', 'fixtures');

export function fixture(name: string): string {
  return fs.readFileSync(path.join(FIXTURES, name), 'latin1');
}

export const TOKEN = 'x'.repeat(40);

export const serverAdmin: Actor = { kind: 'server_admin', id: 'root@ops.test', ip: '198.51.100.7' };
export const system: Actor = { kind: 'system', id: 'portal' };
export function domainAdmin(domains: string[], protectedAddresses: string[] = []): Actor {
  return { kind: 'domain_admin', id: 'anna@alpha.test', domains, protectedAddresses };
}
export function mailboxActor(address: string): Actor {
  return { kind: 'mailbox', id: address };
}

/**
 * A FakeShell holding the fixture files at their mailserver paths, an empty quota file (as
 * the image creates it) and a FakeDovecot (quotas on, no default) with the fixture's usage.
 */
export function seededShell(): FakeShell {
  const sh = new FakeShell();
  sh.files.set(PATHS.accounts, fixture('accounts.cf'));
  sh.files.set(PATHS.deactivated, fixture('deactivated.cf'));
  sh.files.set(PATHS.virtual, fixture('virtual.cf'));
  sh.files.set(`${PATHS.dkimDir}/KeyTable`, fixture('KeyTable'));
  sh.files.set(`${PATHS.dkimDir}/SigningTable`, fixture('SigningTable'));
  sh.mkdirp(PATHS.mailDir);
  sh.files.set(PATHS.quotas, '');
  dovecotOf.set(sh, new FakeDovecot(sh));
  dovecot(sh).seedUsage(fixture('quota.tsv'));
  return sh;
}

const dovecotOf = new WeakMap<FakeShell, FakeDovecot>();

/** The FakeDovecot of a seededShell. */
export function dovecot(sh: FakeShell): FakeDovecot {
  const d = dovecotOf.get(sh);
  if (!d) throw new Error('not a seededShell');
  return d;
}

export interface Harness {
  shell: FakeShell;
  config: Config;
  log: Logger;
  lines: string[];
  now: { value: Date };
  run: (task: string, actor: Actor, params?: Record<string, unknown>) => Promise<unknown>;
}

/** Short waits for the fake shell; a test passes its own to measure them. */
export const FAST_APPLY: HandlerOptions = { applyTimeoutMs: 50, applyIntervalMs: 1, applySettleMs: 20, applyRollbackMs: 80 };

export function harness(shell: FakeShell = seededShell(), env: Record<string, string> = {}, apply: HandlerOptions = {}): Harness {
  const lines: string[] = [];
  const log = createLogger('debug', (l) => lines.push(l));
  const config = loadConfig({ WORKER_TOKEN: TOKEN, MAILSERVER_CONTAINER: 'mailadmin-wdev-mailserver-1', WORKER_READ_ONLY: 'false', ...env });
  const now = { value: new Date('2026-11-25T10:00:00.000Z') };
  const runner = createRegistry(createHandlers({ ...FAST_APPLY, ...apply }), { shell, config, log, now: () => now.value });
  return { shell, config, log, lines, now, run: (task, actor, params = {}) => runner(task, { actor, params }, 'test-req') };
}

export async function expectCode(p: Promise<unknown>, code: string, details?: Record<string, unknown>): Promise<TaskError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof TaskError, String(e instanceof Error ? e.stack : e));
    assert.equal(e.code, code, e.message);
    if (details) for (const [k, v] of Object.entries(details)) assert.deepEqual(e.details?.[k], v, k);
    return e;
  }
  assert.fail(`expected ${code}`);
}
