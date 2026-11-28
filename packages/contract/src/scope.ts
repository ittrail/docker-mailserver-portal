import type { Actor, ActorKind } from './actor.js';
import { TASKS, type TaskName } from './tasks.js';
import { domainOf, isCatchAll } from './validate.js';

/**
 * Why a task was refused for an actor:
 * - `kind`: this kind of actor may not call the task at all;
 * - `domain`: the target lies outside the domain admin's domains;
 * - `protected`: the target is an address that carries admin rights;
 * - `catch_all`: only a server admin may change a catch-all;
 * - `not_self`: a mailbox actor may only target its own mailbox.
 */
export type ScopeFailure = 'kind' | 'domain' | 'protected' | 'catch_all' | 'not_self';

export type ScopeResult = { ok: true } | { ok: false; reason: ScopeFailure };

/**
 * What a task acts on. Give every part the task names:
 * - `address`: a mailbox address;
 * - `alias`: the left side of an alias (`local@domain` or `@domain`);
 * - `domain`: a domain.
 * A forwarding target is not a target in this sense and is never passed here.
 * All values must already be normalized (trimmed, lower case).
 */
export interface ScopeTarget {
  address?: string;
  alias?: string;
  domain?: string;
}

export function taskAllowedFor(task: TaskName, kind: ActorKind): boolean {
  return TASKS[task].actors.includes(kind);
}

/**
 * The one rule both the portal and the worker use to decide whether an actor may run a
 * task against a target. The portal decides first; the worker decides again.
 */
export function checkScope(task: TaskName, actor: Actor, target: ScopeTarget): ScopeResult {
  if (!taskAllowedFor(task, actor.kind)) return { ok: false, reason: 'kind' };

  switch (actor.kind) {
    case 'server_admin':
    case 'system':
      return { ok: true };

    case 'mailbox': {
      if (target.alias !== undefined || target.domain !== undefined) return { ok: false, reason: 'not_self' };
      if (target.address === undefined || target.address !== actor.id) return { ok: false, reason: 'not_self' };
      return { ok: true };
    }

    case 'domain_admin': {
      const write = TASKS[task].write;
      const domains = [
        target.address !== undefined ? domainOf(target.address) : undefined,
        target.alias !== undefined ? domainOf(target.alias) : undefined,
        target.domain,
      ].filter((d): d is string => d !== undefined);
      for (const domain of domains) {
        if (domain === '' || !actor.domains.includes(domain)) return { ok: false, reason: 'domain' };
      }
      if (write) {
        if (target.alias !== undefined && isCatchAll(target.alias)) return { ok: false, reason: 'catch_all' };
        if (target.address !== undefined && actor.protectedAddresses.includes(target.address)) {
          return { ok: false, reason: 'protected' };
        }
        if (target.alias !== undefined && actor.protectedAddresses.includes(target.alias)) {
          return { ok: false, reason: 'protected' };
        }
      }
      return { ok: true };
    }
  }
}

/** Whether a listing result in `domain` is visible to the actor. Used to filter lists. */
export function domainVisibleTo(actor: Actor, domain: string): boolean {
  switch (actor.kind) {
    case 'server_admin':
    case 'system':
      return true;
    case 'domain_admin':
      return actor.domains.includes(domain);
    case 'mailbox':
      return domainOf(actor.id) === domain;
  }
}
