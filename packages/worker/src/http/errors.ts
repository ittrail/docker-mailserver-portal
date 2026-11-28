import type { ErrorCode } from '@mailadmin/contract';

/**
 * The only error a handler throws on purpose. `message` is English, for logs and the
 * server admin; it never carries a password, hash or token. Anything that is not a
 * TaskError becomes INTERNAL with a generic message.
 */
export class TaskError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'TaskError';
    this.code = code;
    this.details = details;
  }
}

export function isTaskError(value: unknown): value is TaskError {
  return value instanceof TaskError;
}
