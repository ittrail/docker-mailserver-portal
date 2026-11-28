import { checkScope, type Actor, type ScopeTarget, type TaskName, type TaskParams, type TaskResult } from '@mailadmin/contract';
import type { Logger } from '../log.js';
import { WorkerCallError, type CallOptions, type Worker } from './client.js';

/** What a task acts on, as `checkScope` wants it, from the parameters that will be sent. */
export function scopeTargetOf(task: TaskName, params: Record<string, unknown>): ScopeTarget {
  const s = (k: string): string | undefined => (typeof params[k] === 'string' ? (params[k] as string) : undefined);
  switch (task) {
    case 'mailboxes.list':
    case 'trash.list':
    case 'aliases.list': {
      const domain = s('domain');
      return domain === undefined ? {} : { domain };
    }
    case 'mailbox.get':
    case 'mailbox.verifyPassword':
    case 'mailbox.create':
    case 'mailbox.setPassword':
    case 'mailbox.setQuota':
    case 'mailbox.deactivate':
    case 'mailbox.reactivate':
    case 'mailbox.delete':
    case 'aliases.pointingTo':
      return { address: s('address') ?? '' };
    case 'alias.addTarget':
    case 'alias.removeTarget':
      return { alias: s('alias') ?? '' };
    case 'dkim.get':
    case 'dkim.createPending':
    case 'dkim.discardPending':
    case 'dkim.activatePending':
      return { domain: s('domain') ?? '' };
    case 'status.get':
    case 'domains.list':
    case 'mailbox.restore':
    case 'fail2ban.bans.list':
    case 'fail2ban.ignores.list':
    case 'fail2ban.unban':
    case 'fail2ban.ignore.remove':
    case 'fail2ban.settings.get':
    case 'fail2ban.settings.set':
    case 'fail2ban.settings.reset':
    case 'profile.sign':
      return {};
  }
}

/**
 * Every call goes through `checkScope` first, with the very actor object that is then
 * sent. A refusal never reaches the worker; it surfaces as FORBIDDEN_SCOPE like the
 * worker's own refusal would.
 */
export function guardWorker(inner: Worker, log: Logger): Worker {
  return {
    call<T extends TaskName>(task: T, actor: Actor, params: TaskParams<T>, reqId: string, opts?: CallOptions): Promise<TaskResult<T>> {
      const scope = checkScope(task, actor, scopeTargetOf(task, (params ?? {}) as Record<string, unknown>));
      if (!scope.ok) {
        log.warn('refused before the worker', { task, reqId, actorKind: actor.kind, reason: scope.reason });
        return Promise.reject(new WorkerCallError('FORBIDDEN_SCOPE', `refused by the portal: ${scope.reason}`, { reason: scope.reason, refusedBy: 'portal' }));
      }
      return inner.call(task, actor, params, reqId, opts);
    },
  };
}
