import { checkScope, type DomainAdminActor, type ScopeTarget, type ServerAdminActor, type TaskName } from '@mailadmin/contract';
import type { Config } from '../config.js';
import type { Db } from '../db/db.js';
import type { Logger } from '../log.js';
import type { SessionStore } from '../http/session.js';
import type { Outbox } from '../mail/outbox.js';
import type { RecoveryChannel } from '../mail/channel.js';
import type { Background } from '../jobs/background.js';
import { WorkerCallError, type Worker } from '../worker/client.js';
import { HttpError } from '../http/errors.js';
import { audit, type AuditAction } from '../db/audit.js';
import type { DnsClient } from '../dns/client.js';

/** What every flow needs; the pages build it from the request context. */
export interface FlowDeps {
  config: Config;
  db: Db;
  worker: Worker;
  log: Logger;
  sessions: SessionStore;
  /** Every mail goes through it: retried in the background, a final failure audited. */
  outbox: Outbox;
  channel: RecoveryChannel;
  background: Background;
  dns: DnsClient;
}

/** A signed-in admin, with the actor built from rights read on this request. */
export interface AdminWho {
  actor: ServerAdminActor | DomainAdminActor;
  email: string;
  role: 'server_admin' | 'domain_admin';
  ip: string;
  reqId: string;
  now: Date;
}

/**
 * A refusal of the portal's own rules (a field, a limit, a typed confirmation): the
 * page shows it next to the form. `code` names the dictionary entry, `field` the input.
 */
export class FlowError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly field?: string,
  ) {
    super(`flow refused: ${code}`);
    this.name = 'FlowError';
  }
}

/**
 * The scope rule for a change that happens in the portal only (a link, a recovery
 * address): the same `checkScope` the worker applies to the task it stands for.
 */
export function assertScope(who: AdminWho, task: TaskName, target: ScopeTarget): void {
  const r = checkScope(task, who.actor, target);
  if (!r.ok) throw new WorkerCallError('FORBIDDEN_SCOPE', `refused by the portal: ${r.reason}`, { reason: r.reason, refusedBy: 'portal' });
}

/**
 * One audit entry per write attempt: ok, refused or failed. `failureDetail` gives the detail
 * of an entry for a worker error, from its code (and the error, for its details): a change
 * that may have been written (WORKER_UNREACHABLE, COMMAND_FAILED) keeps what was asked for.
 * Null keeps the code.
 */
export async function audited<T>(
  d: FlowDeps,
  who: AdminWho,
  action: AuditAction,
  target: string,
  fn: () => Promise<T> | T,
  opts: {
    domain?: string | null;
    detail?: (r: T) => string | null;
    outcome?: (r: T) => 'ok' | 'refused' | 'failed';
    failureDetail?: (code: string, err: WorkerCallError) => string | null;
  } = {},
): Promise<T> {
  const entry = { actor: who.email, role: who.role, ip: who.ip, action, target, domain: opts.domain };
  try {
    const result = await fn();
    audit(d.db, who.now, { ...entry, outcome: opts.outcome?.(result) ?? 'ok', detail: opts.detail?.(result) ?? null });
    return result;
  } catch (err) {
    if (err instanceof WorkerCallError) {
      audit(d.db, who.now, { ...entry, outcome: err.code === 'FORBIDDEN_SCOPE' ? 'refused' : 'failed', detail: opts.failureDetail?.(err.code, err) ?? err.code });
    } else if (err instanceof FlowError) {
      audit(d.db, who.now, { ...entry, outcome: 'refused', detail: err.code });
    } else if (err instanceof HttpError) {
      audit(d.db, who.now, { ...entry, outcome: 'refused', detail: String(err.status) });
    } else {
      audit(d.db, who.now, { ...entry, outcome: 'failed', detail: 'internal' });
    }
    throw err;
  }
}
