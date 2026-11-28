/**
 * Calling the worker exactly as the portal does: `POST /v1/tasks/<name>` with a bearer
 * token and `{ actor, params }`, typed by the frozen contract. Plus the ready-made actors
 * and the "only the intended line changed" check on the mailserver's files.
 */
import assert from 'node:assert/strict';
import {
  HTTP_STATUS,
  REQUEST_ID_HEADER,
  taskPath,
  type Actor,
  type DomainAdminActor,
  type ErrorCode,
  type MailboxActor,
  type ServerAdminActor,
  type SystemActor,
  type TaskName,
  type TaskParams,
  type TaskResult,
  type WorkerResponse,
} from '@mailadmin/contract';
import { ENV } from './env.js';
import { MS } from './fixtures.js';
import { mailserverFile } from './probes.js';
import { waitUntilApplied } from './mailserver.js';

/* ------------------------------------------------------------------ actors */

export const serverAdmin: ServerAdminActor = { kind: 'server_admin', id: 'root@ops.test', ip: '203.0.113.10' };

/** Anna administers alpha.test and beta.test; her own and boss@alpha.test carry admin rights. */
export const annaAlphaBeta: DomainAdminActor = {
  kind: 'domain_admin',
  id: 'anna@alpha.test',
  domains: ['alpha.test', 'beta.test'],
  protectedAddresses: ['anna@alpha.test', 'boss@alpha.test'],
  ip: '203.0.113.11',
};

export const benGamma: DomainAdminActor = {
  kind: 'domain_admin',
  id: 'ben@gamma.test',
  domains: ['gamma.test'],
  protectedAddresses: ['ben@gamma.test'],
  ip: '203.0.113.12',
};

export function mailboxOf(address: string): MailboxActor {
  return { kind: 'mailbox', id: address, ip: '203.0.113.13' };
}

export const system: SystemActor = { kind: 'system', id: 'portal' };

/**
 * Contract 1.3.0, quota rule 2: a domain admin's `mailbox.create` and `mailbox.setQuota` must
 * carry `budgetBytes`, nobody else's may (INVALID_INPUT, field `budgetBytes`, either way).
 * No domain of the test stack has a budget unless a test sets one, so the field is null.
 */
export function withBudgetField<P extends object>(actor: Actor, params: P): P & { budgetBytes?: null } {
  return actor.kind === 'domain_admin' ? { ...params, budgetBytes: null } : params;
}

/* ------------------------------------------------------------------ calls */

export type Called<R> = WorkerResponse<R> & { httpStatus: number; requestId: string | null };

export interface CallOptions {
  /** Which worker instance (default: the writable one). */
  url?: string;
  /** null = no Authorization header at all. */
  token?: string | null;
  /** Replace the JSON body entirely (for malformed-body tests). */
  rawBody?: string | Buffer;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export async function callWorker<T extends TaskName>(
  task: T,
  actor: Actor,
  params: TaskParams<T>,
  opts: CallOptions = {},
): Promise<Called<TaskResult<T>>> {
  return callTaskPath(taskPath(task), { actor, params }, opts) as Promise<Called<TaskResult<T>>>;
}

/** Any path, any body: for unknown tasks and broken requests. */
export async function callTaskPath(path: string, body: unknown, opts: CallOptions = {}): Promise<Called<unknown>> {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...(opts.headers ?? {}) };
  const token = opts.token === undefined ? ENV.workerToken : opts.token;
  if (token !== null) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${opts.url ?? ENV.workerUrl}${path}`, {
    method: 'POST',
    headers,
    body: opts.rawBody ?? JSON.stringify(body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
  });
  const text = await res.text();
  let parsed: WorkerResponse<unknown>;
  try {
    parsed = JSON.parse(text) as WorkerResponse<unknown>;
  } catch {
    throw new Error(`worker answered ${res.status} with a body that is not JSON: ${text.slice(0, 200)}`);
  }
  return { ...parsed, httpStatus: res.status, requestId: res.headers.get(REQUEST_ID_HEADER) };
}

/** The result of a successful call, or a readable assertion failure. */
export function ok<R>(r: Called<R>): R {
  if (!r.ok) assert.fail(`expected ok, got ${r.httpStatus} ${r.error.code}: ${r.error.message} ${JSON.stringify(r.error.details ?? {})}`);
  assert.equal(r.httpStatus, 200);
  return r.result;
}

/** Asserts the error code and that the HTTP status matches the contract's table. */
export function err<R>(r: Called<R>, code: ErrorCode, details?: Record<string, unknown>): void {
  if (r.ok) assert.fail(`expected ${code}, got ok: ${JSON.stringify(r.result).slice(0, 300)}`);
  assert.equal(r.error.code, code, `${r.error.code}: ${r.error.message}`);
  assert.equal(r.httpStatus, HTTP_STATUS[code]);
  assert.equal(typeof r.error.message, 'string');
  if (details) for (const [k, v] of Object.entries(details)) assert.deepEqual(r.error.details?.[k], v, `details.${k}`);
}

/* ------------------------------------------------------------------ file proofs */

export interface Files {
  accounts: string;
  virtual: string;
}

export async function snapshot(): Promise<Files> {
  return { accounts: await mailserverFile(MS.accounts), virtual: await mailserverFile(MS.virtual) };
}

/** Lines removed and added between two texts (multiset; order-insensitive). Final newline ignored. */
export function lineDiff(before: string, after: string): { removed: string[]; added: string[] } {
  const a = before.replace(/\n$/, '').split('\n').filter((l) => l !== '');
  const b = after.replace(/\n$/, '').split('\n').filter((l) => l !== '');
  const count = new Map<string, number>();
  for (const l of a) count.set(l, (count.get(l) ?? 0) + 1);
  const added: string[] = [];
  for (const l of b) {
    const n = count.get(l) ?? 0;
    if (n > 0) count.set(l, n - 1);
    else added.push(l);
  }
  const removed = [...count.entries()].flatMap(([l, n]) => Array<string>(n).fill(l));
  return { removed, added };
}

/** Untouched lines must also keep their order. */
export function sameOrderExcept(before: string, after: string, touched: (line: string) => boolean): void {
  const keep = (t: string) => t.replace(/\n$/, '').split('\n').filter((l) => l !== '' && !touched(l));
  assert.deepEqual(keep(after), keep(before), 'untouched lines changed or moved');
}

/**
 * The accounts and virtual files differ from `before` exactly by the given lines
 * (predicates match the lines of an account by address prefix etc.).
 */
export async function assertOnlyChanged(
  before: Files,
  expect: {
    accounts?: { removed?: Array<(l: string) => boolean>; added?: Array<(l: string) => boolean> };
    virtual?: { removed?: Array<(l: string) => boolean>; added?: Array<(l: string) => boolean> };
  },
): Promise<Files> {
  const now = await snapshot();
  for (const file of ['accounts', 'virtual'] as const) {
    const d = lineDiff(before[file], now[file]);
    const want = expect[file] ?? {};
    const check = (kind: 'removed' | 'added') => {
      const lines = d[kind];
      const preds = want[kind] ?? [];
      assert.equal(lines.length, preds.length, `${file}: ${kind} ${lines.length} line(s), expected ${preds.length}: ${JSON.stringify(lines.map(maskHash))}`);
      for (const p of preds) assert.ok(lines.some(p), `${file}: no ${kind} line matches ${p.toString()} in ${JSON.stringify(lines.map(maskHash))}`);
    };
    check('removed');
    check('added');
    if (before[file] === now[file]) continue;
    sameOrderExcept(before[file], now[file], (l) => d.removed.includes(l) || d.added.includes(l));
    assertFinalNewline(file, now[file]);
  }
  return now;
}

/**
 * Contract 1.1.0: every file the worker writes ends with exactly one
 * `\n` and gains no empty lines.
 */
export function assertFinalNewline(name: string, text: string): void {
  if (text === '') return;
  assert.ok(text.endsWith('\n'), `${name}: no final newline after a write`);
  assert.equal(text.endsWith('\n\n'), false, `${name}: empty line at the end after a write`);
  assert.equal(text.slice(0, -1).split('\n').some((l) => l === ''), false, `${name}: an empty line inside the file`);
}

/* ------------------------------------------------------------------ redirect oracle */

/** `postfix-virtual.cf` as key → targets (file order; comments and blank lines skipped). */
export function parseVirtual(text: string): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    if (!l || l.startsWith('#')) continue;
    const [key, rest] = l.split(/\s+/, 2);
    if (key) m.set(key, (rest ?? '').split(',').map((t) => t.trim()).filter(Boolean));
  }
  return m;
}

/**
 * `MailboxInfo.redirectedTo` as its doc comment defines it, computed independently of the
 * worker from the alias file: own line that leaves the mailbox out → its targets; no own
 * line and a catch-all that does not include the mailbox → the catch-all's targets; else null.
 */
export function expectedRedirect(virtual: string, address: string): string[] | null {
  const v = parseVirtual(virtual);
  const own = v.get(address);
  if (own) return own.includes(address) ? null : own;
  const ca = v.get(`@${address.slice(address.lastIndexOf('@') + 1)}`);
  return ca && !ca.includes(address) ? ca : null;
}

export function maskHash(line: string): string {
  return line.replace(/\|.*$/, '|<hash>');
}

export const startsWith = (prefix: string) => (l: string) => l.startsWith(prefix);

export async function applied(): Promise<void> {
  await waitUntilApplied(MS.accounts);
  await waitUntilApplied(MS.virtual);
}

/** Passwords with every character the plan asks for. Dummies, obviously. */
export const AWKWARD_PASSWORDS = [
  'Dummy pass with spaces 0001',
  `Dummy-'single'-"double"-0001`,
  'Dummy-$dollar-$(id)-`tick`-0001',
  'Dummy-back\\slash-|pipe-0001',
  '-Dummy-leading-dash-0001',
];
