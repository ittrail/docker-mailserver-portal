/**
 * runTask(): unknown name → validation and normalization → scope →
 * read-only switch → serial write queue (with the delete breaker) → handler.
 * Every write task, accepted or refused, ends in exactly one trail line.
 */
import { TASKS, checkScope, isTaskName, type Actor, type TaskName, type TaskParams, type TaskResult } from '@mailadmin/contract';
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import type { MailserverShell } from '../mailserver/shell.js';
import { TaskError, isTaskError } from '../http/errors.js';
import type { TaskRunner } from '../http/server.js';
import { WriteQueue } from '../guard/queue.js';
import { DeleteBreaker } from '../guard/breaker.js';
import { Caches } from './cache.js';
import { parseActor, parseParams } from './params.js';

export interface TaskContext {
  actor: Actor;
  reqId: string;
  shell: MailserverShell;
  config: Config;
  log: Logger;
  now: () => Date;
  cache: Caches;
}

export type Handler<T extends TaskName> = (ctx: TaskContext, params: TaskParams<T>) => Promise<TaskResult<T>>;
export type Handlers = { [T in TaskName]: Handler<T> };

export interface RegistryDeps {
  shell: MailserverShell;
  config: Config;
  log: Logger;
  now?: () => Date;
  queue?: WriteQueue;
  breaker?: DeleteBreaker;
  cache?: Caches;
}

interface Trail {
  task: string;
  target: string | null;
  actorKind: string | null;
  actorId: string | null;
  ip: string | null;
  reqId: string;
  detail?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createRegistry(handlers: Handlers, deps: RegistryDeps): TaskRunner {
  const now = deps.now ?? (() => new Date());
  const queue = deps.queue ?? new WriteQueue();
  const breaker = deps.breaker ?? new DeleteBreaker(deps.config.maxDeletesPerHour, () => now().getTime());
  const cache = deps.cache ?? new Caches(() => now().getTime());
  const { log, config, shell } = deps;

  return async function runTask(name: string, body: unknown, reqId: string): Promise<unknown> {
    if (!isTaskName(name)) throw new TaskError('UNKNOWN_TASK', 'No such task');
    const meta = TASKS[name];
    const started = Date.now();
    const trail: Trail = { task: name, target: null, actorKind: null, actorId: null, ip: null, reqId };
    let outcome = 'ok';

    try {
      if (!isPlainObject(body)) throw new TaskError('INVALID_INPUT', 'The request body must be a JSON object with actor and params', { field: 'body' });
      for (const key of Object.keys(body)) {
        if (key !== 'actor' && key !== 'params') throw new TaskError('INVALID_INPUT', `Unknown field '${key.slice(0, 64)}'`, { field: key });
      }
      const actor = parseActor(body.actor);
      trail.actorKind = actor.kind;
      trail.actorId = actor.id;
      trail.ip = 'ip' in actor && actor.ip !== undefined ? actor.ip : null;

      const { params, target, trailTarget, trailDetail } = parseParams(name, body.params);
      trail.target = trailTarget;
      if (trailDetail !== null) trail.detail = trailDetail;

      const scope = checkScope(name, actor, target);
      if (!scope.ok) throw new TaskError('FORBIDDEN_SCOPE', `Not allowed for this actor (${scope.reason})`, { reason: scope.reason });

      if (meta.write && config.readOnly) throw new TaskError('READ_ONLY', 'The worker is in read-only mode');

      const ctx: TaskContext = { actor, reqId, shell, config, log, now, cache };
      const handler = handlers[name] as unknown as Handler<TaskName>;
      if (!meta.write) return await handler(ctx, params as never);

      return await queue.run(async () => {
        try {
          if (name === 'mailbox.delete') breaker.check();
          const result = await handler(ctx, params as never);
          if (name === 'mailbox.delete') breaker.record();
          return result;
        } finally {
          cache.invalidate();
        }
      });
    } catch (err) {
      outcome = isTaskError(err) ? err.code : 'INTERNAL';
      throw err;
    } finally {
      if (meta.write) log.audit('task', { ...trail, outcome, ms: Date.now() - started });
    }
  };
}
