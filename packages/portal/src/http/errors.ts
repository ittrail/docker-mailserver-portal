import type { WorkerErrorCode } from '../worker/client.js';

/**
 * A refusal or failure that ends a request with an error page: the status and the
 * dictionary key of the message the person sees.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly messageKey: string,
    readonly vars?: Record<string, string | number>,
  ) {
    super(`http ${status}: ${messageKey}`);
    this.name = 'HttpError';
  }
}

/** Not allowed for this person (role, domain or protected address). */
export function forbidden(messageKey = 'error.403.text'): HttpError {
  return new HttpError(403, messageKey);
}

export function notFound(messageKey = 'error.404.generic'): HttpError {
  return new HttpError(404, messageKey);
}

/** The dictionary key of the message for a worker error code. */
export function workerErrorKey(code: WorkerErrorCode): string {
  return `worker.error.${code}`;
}

/** The status of the page that reports a worker error. */
export function workerErrorStatus(code: WorkerErrorCode): number {
  switch (code) {
    case 'FORBIDDEN_SCOPE':
      return 403;
    case 'INVALID_INPUT':
      return 400;
    case 'NOT_FOUND':
    case 'UNKNOWN_TASK':
      return 404;
    case 'CONFLICT':
      return 409;
    case 'LIMIT_EXCEEDED':
      return 429;
    case 'READ_ONLY':
      return 423;
    case 'MAILSERVER_UNAVAILABLE':
    case 'WORKER_UNREACHABLE':
      return 503;
    case 'COMMAND_FAILED':
      return 502;
    case 'UNAUTHORIZED':
    case 'INTERNAL':
      return 500;
  }
}
