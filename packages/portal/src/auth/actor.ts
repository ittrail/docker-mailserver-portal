import type { Actor } from '@mailadmin/contract';
import type { Db } from '../db/db.js';
import { protectedAddresses, type Principal } from './principal.js';

/**
 * The actor sent to the worker, built from a principal that was just read from the
 * database. `bootstrap`: the addresses of BOOTSTRAP_SERVER_ADMINS, protected like admins.
 */
export function actorFor(principal: Principal, db: Db, ip: string, bootstrap: readonly string[]): Actor {
  switch (principal.kind) {
    case 'server_admin':
      return { kind: 'server_admin', id: principal.email, ip };
    case 'domain_admin':
      return {
        kind: 'domain_admin',
        id: principal.email,
        domains: [...principal.domains],
        protectedAddresses: protectedAddresses(db, principal.domains, bootstrap),
        ip,
      };
    case 'mailbox':
      return { kind: 'mailbox', id: principal.address, ip };
    case 'none':
      throw new Error('a person without a role has no actor');
  }
}

/** The portal itself, for read-only background work. */
export const SYSTEM_ACTOR: Actor = { kind: 'system', id: 'portal' };
