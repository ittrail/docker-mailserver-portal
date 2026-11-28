import {
  ERROR_CODES,
  REQUEST_ID_HEADER,
  taskPath,
  type Actor,
  type ErrorCode,
  type TaskName,
  type TaskParams,
  type TaskResult,
  type WorkerResponse,
} from '@mailadmin/contract';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';

/** Per call: a read that must not hold a page up (the overview counters) gives up sooner. */
export interface CallOptions {
  /** Instead of the worker's default timeout (70 s). */
  timeoutMs?: number;
  /**
   * The caller writes the one line about a failure itself (a profile that goes out unsigned):
   * the client's own failure lines drop to debug, so one failure is one line, not two.
   */
  quiet?: boolean;
}

/** One call to the worker. Everything the portal changes on the mailserver goes through it. */
export interface Worker {
  call<T extends TaskName>(task: T, actor: Actor, params: TaskParams<T>, reqId: string, opts?: CallOptions): Promise<TaskResult<T>>;
}

export type WorkerErrorCode = ErrorCode | 'WORKER_UNREACHABLE';

/**
 * A task that did not succeed. `code` is the worker's own code, or
 * `WORKER_UNREACHABLE` when no WorkerResponse came back (network, timeout, garbage);
 * `details.applied` then says whether the change may have happened (`no` when the
 * connection never opened, `unknown` otherwise).
 */
export class WorkerCallError extends Error {
  readonly code: WorkerErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: WorkerErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'WorkerCallError';
    this.code = code;
    this.details = details;
  }
}

export function isWorkerError(err: unknown, ...codes: WorkerErrorCode[]): err is WorkerCallError {
  return err instanceof WorkerCallError && (codes.length === 0 || codes.includes(err.code));
}

/**
 * Whether a failed write certainly did not change anything on the mailserver.
 * The worker refuses before acting for every code but COMMAND_FAILED and INTERNAL;
 * for those it says so in `details.applied`.
 */
export function certainlyNotApplied(err: unknown): boolean {
  if (!(err instanceof WorkerCallError)) return false;
  if (err.code === 'COMMAND_FAILED' || err.code === 'INTERNAL' || err.code === 'WORKER_UNREACHABLE') {
    return err.details?.applied === 'no';
  }
  return true;
}

const CONNECT_ERRORS = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

function causeCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let i = 0; i < 4 && current; i++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export const WORKER_TIMEOUT_MS = 70_000;

export function createWorker(
  config: Config,
  log: Logger,
  opts: { timeoutMs?: number; fetch?: typeof globalThis.fetch } = {},
): Worker & { timeoutMs: number } {
  const timeoutMs = opts.timeoutMs ?? WORKER_TIMEOUT_MS;
  const http = opts.fetch ?? globalThis.fetch;
  const base = config.workerUrl.replace(/\/+$/, '');

  async function call<T extends TaskName>(task: T, actor: Actor, params: TaskParams<T>, reqId: string, callOpts: CallOptions = {}): Promise<TaskResult<T>> {
    const started = Date.now();
    const fields = { task, reqId, actorKind: actor.kind };
    const failed = (level: 'info' | 'warn') => (callOpts.quiet ? 'debug' : level);
    let res: Response;
    try {
      res = await http(base + taskPath(task), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${config.workerToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
          [REQUEST_ID_HEADER]: reqId,
        },
        body: JSON.stringify({ actor, params }),
        signal: AbortSignal.timeout(callOpts.timeoutMs ?? timeoutMs),
      });
    } catch (err) {
      const code = causeCode(err);
      const timedOut = (err as Error).name === 'TimeoutError' || (err as Error).name === 'AbortError';
      const applied = !timedOut && code !== undefined && CONNECT_ERRORS.has(code) ? 'no' : 'unknown';
      log[failed('warn')]('worker unreachable', { ...fields, ms: Date.now() - started, reason: timedOut ? 'timeout' : (code ?? 'network'), applied });
      throw new WorkerCallError('WORKER_UNREACHABLE', timedOut ? 'the worker did not answer in time' : 'the worker could not be reached', {
        applied,
      });
    }

    let body: WorkerResponse<TaskResult<T>> | undefined;
    try {
      const text = await res.text();
      body = JSON.parse(text) as WorkerResponse<TaskResult<T>>;
    } catch {
      body = undefined;
    }
    if (!body || typeof body !== 'object' || typeof body.ok !== 'boolean') {
      log[failed('warn')]('worker answered something that is no WorkerResponse', { ...fields, status: res.status, ms: Date.now() - started });
      throw new WorkerCallError('WORKER_UNREACHABLE', `the worker answered ${res.status} without a WorkerResponse`, { applied: 'unknown' });
    }
    if (body.ok) {
      log.debug('worker call', { ...fields, ms: Date.now() - started, outcome: 'ok' });
      return body.result;
    }
    const error = body.error ?? { code: 'INTERNAL', message: 'no error object' };
    const code: ErrorCode = (ERROR_CODES as readonly string[]).includes(error.code) ? error.code : 'INTERNAL';
    const details = error.details && typeof error.details === 'object' ? error.details : undefined;
    log[failed('info')]('worker refused', { ...fields, ms: Date.now() - started, outcome: code, workerMessage: String(error.message ?? '').slice(0, 300) });
    throw new WorkerCallError(code, String(error.message ?? code), details);
  }

  return { call, timeoutMs };
}
