/**
 * On whose behalf a task runs. The portal decides this (it owns sign-in, roles and reset
 * links); the worker re-checks every task against it.
 */
export type ActorKind = 'server_admin' | 'domain_admin' | 'mailbox' | 'system';

export interface ServerAdminActor {
  kind: 'server_admin';
  /** The admin's verified sign-in address, lower case. */
  id: string;
  /** The browser's IP as the portal saw it, for the worker's own trail. */
  ip?: string;
}

export interface DomainAdminActor {
  kind: 'domain_admin';
  id: string;
  /** Every domain this person administers, lower case. Never empty. */
  domains: string[];
  /**
   * Addresses inside `domains` that carry admin rights (any server admin's or domain
   * admin's sign-in address). A domain admin may read them but no task may change the
   * mailbox or an alias at one of these addresses. May be empty.
   */
  protectedAddresses: string[];
  ip?: string;
}

/**
 * A mailbox owner acting on their own mailbox: they proved the current password, or
 * they hold a valid reset or admin-issued link. The portal verified that; the worker
 * only enforces that the task targets exactly `id`.
 */
export interface MailboxActor {
  kind: 'mailbox';
  /** The mailbox address, lower case. */
  id: string;
  ip?: string;
}

/** The portal itself, for read-only background work (existence checks, daily DNS check). */
export interface SystemActor {
  kind: 'system';
  id: 'portal';
}

export type Actor = ServerAdminActor | DomainAdminActor | MailboxActor | SystemActor;

export const ACTOR_KINDS: readonly ActorKind[] = ['server_admin', 'domain_admin', 'mailbox', 'system'];
