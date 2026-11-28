/**
 * Error codes the worker answers with. The set is closed: a new failure maps onto one of
 * these, with the specifics in `message` and `details`.
 */
export const ERROR_CODES = [
  'UNAUTHORIZED', // missing or wrong bearer token
  'FORBIDDEN_SCOPE', // the actor's kind or scope does not cover this task or target
  'INVALID_INPUT', // malformed body, unknown field shape, or a value that fails validation
  'NOT_FOUND', // the mailbox, alias, key, ban or trash item does not exist
  'CONFLICT', // the target already exists, or is in a state that forbids the task
  'LIMIT_EXCEEDED', // a guard rail tripped (delete breaker)
  'READ_ONLY', // WORKER_READ_ONLY is on and the task would change something
  'UNKNOWN_TASK', // no such task name
  'MAILSERVER_UNAVAILABLE', // the mailserver container is missing, stopped or not answering
  'COMMAND_FAILED', // a command in the mailserver container failed or the change did not take effect
  'INTERNAL', // a bug in the worker
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** HTTP status the worker sends with each code. */
export const HTTP_STATUS: Readonly<Record<ErrorCode, number>> = {
  UNAUTHORIZED: 401,
  FORBIDDEN_SCOPE: 403,
  INVALID_INPUT: 400,
  NOT_FOUND: 404,
  CONFLICT: 409,
  LIMIT_EXCEEDED: 429,
  READ_ONLY: 423,
  UNKNOWN_TASK: 404,
  MAILSERVER_UNAVAILABLE: 503,
  COMMAND_FAILED: 502,
  INTERNAL: 500,
};

export interface WorkerError {
  code: ErrorCode;
  /** English, for logs and for the server admin; never contains a password, hash or token. */
  message: string;
  /**
   * Machine-readable extras. Known keys:
   * - `field`: the parameter that failed validation (INVALID_INPUT)
   * - `reason`: the ScopeFailure (FORBIDDEN_SCOPE)
   * - `conflict`: what stands in the way (CONFLICT): 'mailbox' | 'deactivated' | 'active' |
   *   'alias' | 'maildir' | 'target' | 'pending'; since 1.3.0 also 'budget' |
   *   'quota_required' | 'usage' | 'quota_off' (quota rules in tasks.ts)
   * - `budgetBytes`, `assignedBytes`: with `conflict: 'budget'` — the budget the request
   *   carried and the sum of the limits of the domain's other mailboxes
   * - `usedBytes`: with `conflict: 'usage'` — what the mailbox holds
   * - `rolledBack`: true when a failed change was undone (COMMAND_FAILED)
   * - `applied`: 'no' | 'unknown' — whether the mailserver may have taken the change (COMMAND_FAILED)
   */
  details?: Record<string, unknown>;
}

export type WorkerResponse<R> = { ok: true; result: R } | { ok: false; error: WorkerError };
