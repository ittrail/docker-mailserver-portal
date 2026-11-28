import type { Actor, ActorKind } from './actor.js';

/* ------------------------------------------------------------------ data shapes */

export type MailboxStatus = 'active' | 'deactivated';

/**
 * Since 1.3.0. Where the limit of a mailbox comes from:
 * - `own`: a quota set for this mailbox (through `mailbox.setQuota` or `mailbox.create`, or
 *   by hand in the mailserver's quota file);
 * - `default`: the mailbox has none of its own and the server's default applies, which may
 *   be "no limit" (`MailserverQuota.defaultBytes`). A line the worker writes only to keep a
 *   mailbox from taking over another mailbox's limit (rule 6 below) counts as `default`;
 * - `off`: the mailserver runs without quotas.
 */
export type QuotaSource = 'own' | 'default' | 'off';

/** Since 1.3.0. What the mailserver does about quotas. */
export interface MailserverQuota {
  /** Whether the mailserver enforces quotas at all. null when that could not be read. */
  enabled: boolean | null;
  /** The limit of a mailbox without a quota of its own, in bytes. null: no limit, or not readable. */
  defaultBytes: number | null;
}

export interface MailboxInfo {
  address: string;
  domain: string;
  status: MailboxStatus;
  /** Bytes used, from the mailserver's quota accounting. null when it cannot be read. */
  usedBytes: number | null;
  messages: number | null;
  /**
   * The storage limit in bytes: for an active mailbox the one the mailserver applies, for a
   * deactivated one the one it will apply once the mailbox is reactivated. null: no limit
   * (always null when `quotaSource` is 'off'). Up to 1.2.0 this was display only and null
   * for every deactivated mailbox.
   */
  quotaBytes: number | null;
  /** Since 1.3.0; the worker always sets it. Where `quotaBytes` comes from. */
  quotaSource?: QuotaSource;
  /**
   * Since 1.1.0; the worker always sets it. Where mail addressed to this mailbox goes
   * when it does NOT reach the mailbox itself (first hop only, not followed further):
   * - the mailbox has an alias line of its own that leaves the mailbox out → that line's targets;
   * - the mailbox has no alias line of its own and its domain has a catch-all whose
   *   targets do not include the mailbox → the catch-all's targets (Postfix applies
   *   `@domain` to every address without a line of its own, mailbox or not);
   * - otherwise null: the mailbox receives its own mail.
   */
  redirectedTo?: string[] | null;
}

export interface DomainInfo {
  name: string;
  /** Active mailboxes. */
  mailboxes: number;
  deactivated: number;
  /** Alias lines whose address is in this domain, the catch-all included. */
  aliases: number;
  /** Targets of the domain's catch-all (`@domain`), or null when it has none. */
  catchAllTargets: string[] | null;
  /** Sum of usedBytes over the domain's mailboxes; null when no size could be read. */
  usedBytes: number | null;
  /**
   * Since 1.3.0; the worker always sets both. Over the domain's mailboxes, active and
   * deactivated: the sum of `quotaBytes` where it is a number, and how many have no limit.
   * This sum is what a domain's storage budget is compared with.
   */
  quotaAssignedBytes?: number;
  unlimitedMailboxes?: number;
  dkimActiveSelector: string | null;
  dkimHasPending: boolean;
}

/**
 * - `alias`: an address that is not a mailbox and forwards to its targets.
 * - `catch_all`: `@domain`.
 * - `mailbox_forward`: the alias address is also a mailbox (active or deactivated).
 */
export type AliasKind = 'alias' | 'catch_all' | 'mailbox_forward';

export interface AliasInfo {
  /** `local@domain`, or `@domain` for a catch-all. */
  alias: string;
  domain: string;
  kind: AliasKind;
  /** In file order. */
  targets: string[];
  /**
   * Targets in a domain this server has mailboxes or aliases for that are themselves
   * neither an active mailbox nor an alias.
   */
  danglingTargets: string[];
  /** For `mailbox_forward`: whether the mailbox itself is among the targets. Else null. */
  keepsLocalCopy: boolean | null;
  /**
   * Since 1.1.0; the worker always sets it. The mailserver makes every alias with a
   * local mailbox as target a login name for that mailbox, and picks the password by an
   * unanchored text match over the accounts file. When that match hits a DIFFERENT
   * mailbox first (target `ida@x`, earlier account `frida@x`), this is the address
   * whose password the alias login accepts; else null. Never set for a catch-all.
   *
   * Exactly, as the image does it: the target that counts is the first target of the
   * line, in written order, that the image finds anywhere in the accounts file (an
   * external first target is skipped); the password is that of the first account line,
   * in file order, containing that target as a substring. Null while the alias address
   * is itself an ACTIVE mailbox: its own account entry comes first and wins, so that
   * login keeps the mailbox's own password (this also covers identity lines). Once that
   * mailbox is deactivated, the alias rule applies.
   */
  loginPasswordOf?: string | null;
}

export interface AliasesPointingTo {
  /** Alias addresses (or `@domain`) inside the actor's scope that list the address as a target. */
  aliases: string[];
  /** How many more exist outside the actor's scope. Always 0 for server_admin and system. */
  outOfScopeCount: number;
}

export interface DkimKey {
  selector: string;
  bits: number;
  /** ISO 8601 UTC. */
  createdAt: string;
  /** `<selector>._domainkey.<domain>` */
  dnsName: string;
  /** The TXT value as one string: `v=DKIM1; h=sha256; k=rsa; p=<base64>` (tags as the key file has them). */
  dnsValue: string;
  /** The `p=` value alone, base64 without whitespace. This is what a DNS check compares. */
  publicKey: string;
}

export interface DkimState {
  domain: string;
  /** The key the mailserver signs this domain's mail with, or null when it signs none. */
  active: DkimKey | null;
  /** A generated key that is not used for signing yet. At most one per domain. */
  pending: DkimKey | null;
  retired: Array<DkimKey & { retiredAt: string }>;
}

export interface BanJail {
  jail: string;
  bannedAt: string;
  /**
   * When fail2ban will end the ban, by the ban time in force now (see
   * `Fail2banThresholds.banTimeSeconds`). null for a ban that does not expire.
   */
  expiresAt: string | null;
}

export interface BanInfo {
  ip: string;
  jails: BanJail[];
  /** Failures fail2ban counted for this ban (highest over the jails). */
  failures: number;
  /** Distinct login names tried from this IP, lower case, at most 20, most frequent first. */
  logins: string[];
  /**
   * The most recent log lines that led to the ban, at most 5, each one line (a match the
   * fail2ban database stores as a list is joined) and cut to 500 characters. The worker
   * replaces the `(SHA1 of given password: <hex>)` part of a line with
   * `(SHA1 of given password: removed)`: it is a fingerprint of the password somebody tried.
   */
  matches: string[];
}

export interface BanFilter {
  /** Exact IP or a leading part of it (`203.0.113.`). */
  ip?: string;
  /** Exact login name that was tried. */
  login?: string;
  /** Bans with at least one tried login in this domain. */
  domain?: string;
  jail?: string;
}

export interface BanPage {
  total: number;
  page: number;
  pageSize: number;
  /** Newest ban first. */
  items: BanInfo[];
}

export interface IgnoreList {
  /** What fail2ban ignores right now, beyond loopback. Lost when the mailserver restarts unless also permanent. */
  runtime: Array<{ ip: string; jails: string[] }>;
  /** IPs or networks written to the mailserver's fail2ban configuration by this worker. */
  permanent: string[];
}

/* Since 1.2.0: the three fail2ban thresholds. */

export type ThresholdKey = 'maxRetry' | 'findTime' | 'banTime';

export interface Fail2banThresholds {
  /** Matches until an address is banned. One failed IMAP, POP3 or webmail login makes two. */
  maxRetry: number;
  /** Seconds in which the matches must fall. */
  findTimeSeconds: number;
  /**
   * Seconds a ban lasts. fail2ban ends every ban it made since it last started by the value
   * in force, so a change moves the end of those bans too. A ban it restored from its
   * database at start ends by the shorter of its own ban time and the value in force at
   * that start; later changes do not move it.
   */
  banTimeSeconds: number;
}

export interface JailThresholds extends Fail2banThresholds {
  jail: string;
  /** Keys this jail sets in its own section of the configuration; the common values never change these. */
  own: ThresholdKey[];
  /** False when a value in force differs from what the configuration says for this jail. */
  inSync: boolean;
}

export interface Fail2banSettings {
  /** What the configuration says for jails without own values. */
  common: Fail2banThresholds;
  /** What the image sets when the operator configured nothing. */
  image: Fail2banThresholds;
  /** True when the mailserver's user configuration carries at least one of the three keys. */
  customized: boolean;
  /** What each jail applies right now, sorted by jail name. */
  jails: JailThresholds[];
}

/* Since 1.2.0: signing Apple configuration profiles. */

/**
 * Why signing is not possible:
 * - `unavailable`: the mailserver is not running, or its certificate could not be read;
 * - `no_certificate`: the mailserver is configured without a certificate;
 * - `self_signed`: no device would accept it, so an unsigned profile is just as good;
 * - `expired`.
 */
export type SigningUnavailable = 'unavailable' | 'no_certificate' | 'self_signed' | 'expired';

export interface SigningStatus {
  /** Whether `profile.sign` would work right now. */
  possible: boolean;
  /** Common name of the mailserver's certificate: the name a device shows as the signer. null when unknown. */
  signer: string | null;
  /** End of the certificate's validity, ISO 8601 UTC. null when unknown. */
  validUntil: string | null;
  /** Set exactly when `possible` is false. */
  reason: SigningUnavailable | null;
}

export interface TrashItem {
  id: string;
  address: string;
  domain: string;
  deletedAt: string;
  purgeAt: string;
  sizeBytes: number | null;
  /**
   * Since 1.3.0; the worker always sets it. The quota of its own the mailbox had when it
   * was deleted, null when it had none. `mailbox.restore` sets it again.
   */
  quotaBytes?: number | null;
}

export interface WorkerStatus {
  worker: {
    version: string;
    readOnly: boolean;
    maxDeletesPerHour: number;
    trashRetentionDays: number;
  };
  mailserver: {
    container: string;
    /** The Docker daemon answered and the container exists. */
    reachable: boolean;
    running: boolean;
    /** docker-mailserver's version string, or null when it could not be read. */
    version: string | null;
    /** Since 1.2.0; the worker always sets it. May be up to five minutes old. */
    signing: SigningStatus;
    /**
     * Since 1.3.0; the worker always sets it. May be up to five minutes old. A portal that
     * does not get it (an older worker) treats quotas as not readable.
     */
    quota?: MailserverQuota;
  };
}

export type UnbanMode = 'once' | 'until_restart' | 'permanent';

type Empty = Record<string, never>;

/* ------------------------------------------------------------------ the tasks */

/**
 * Quota rules (since 1.3.0), for `mailbox.setQuota` and for `mailbox.create` with the two
 * optional fields:
 *
 * 1. Values. `quotaBytes` is a whole number of MiB inside the limits (isValidQuotaBytes),
 *    `budgetBytes` a whole number of MiB inside its limits or null (isValidBudgetBytes);
 *    else INVALID_INPUT naming the field. The worker writes the mailserver's quota file in
 *    whole `M`.
 * 2. The budget. `budgetBytes` is what the portal knows about the storage budget of the
 *    mailbox's domain: a number, or null for "this domain has none". A request of a domain
 *    admin must carry the field; a request of any other actor must not (INVALID_INPUT,
 *    field `budgetBytes`, either way). The worker checks it against the limits in force
 *    while it holds its write lock, so two requests cannot pass the budget together:
 *    - with a number, the sum of `quotaBytes` over the domain's mailboxes (active and
 *      deactivated) after the change must not exceed it: CONFLICT with
 *      `details.conflict = 'budget'`, `details.budgetBytes` and `details.assignedBytes`
 *      (the sum over the domain's other mailboxes). One exception: `mailbox.setQuota` to a
 *      value not above the mailbox's present limit is always allowed, so a domain admin can
 *      lower quotas in a domain whose budget is already exceeded;
 *    - with a number, the mailbox must end with a quota of its own: `mailbox.create`
 *      without `quotaBytes` and `mailbox.setQuota` with null are refused, CONFLICT with
 *      `details.conflict = 'quota_required'`;
 *    - with null there is no such check.
 * 3. Not below what is stored. `mailbox.setQuota` with a number below the mailbox's
 *    `usedBytes` is refused for every actor: CONFLICT with `details.conflict = 'usage'`
 *    and `details.usedBytes`. When the usage cannot be read: COMMAND_FAILED with
 *    `details.applied = 'no'`.
 * 4. A mailserver without quotas (`MailserverQuota.enabled` false): CONFLICT with
 *    `details.conflict = 'quota_off'` for `mailbox.setQuota`, and for `mailbox.create` when
 *    it carries `quotaBytes` or a budget that is a number.
 * 5. `mailbox.setQuota`: NOT_FOUND for an unknown mailbox; CONFLICT with
 *    `details.conflict = 'deactivated'` for a deactivated one, whose quota stays as it is
 *    and counts toward the budget. `quotaBytes: null` removes the mailbox's own quota, so
 *    the server's default applies; it is not an error when there was none.
 * 6. Nobody else's limit. The mailserver finds a mailbox's quota line by an unanchored text
 *    match, so one mailbox can take over the line of another whose address ends the same
 *    way. After every task that changes a quota or adds a mailbox (`mailbox.create`,
 *    `mailbox.restore`, `mailbox.reactivate`), each active mailbox has exactly the limit
 *    intended for it. The worker reads this back from the mailserver: always the limit of
 *    the mailbox the task is about, and the limit of every other active mailbox whenever
 *    the task changed the quota file (their limits depend on that file alone). On a
 *    difference it undoes the change and answers COMMAND_FAILED with
 *    `details.rolledBack = true`. A mailbox whose limit the mailserver cannot report at all
 *    is not a difference; the worker's log counts such mailboxes.
 * 7. The answer is the mailbox as read after the mailserver has applied the change.
 */

/**
 * Every task the worker knows. A request is `POST /v1/tasks/<name>` with a JSON body
 * `{ actor, params }`; the answer is a WorkerResponse of the task's result.
 */
export interface TaskMap {
  'status.get': { params: Empty; result: WorkerStatus };

  /** For a domain admin: only their domains. */
  'domains.list': { params: Empty; result: DomainInfo[] };

  /** Without `domain`: everything in the actor's scope. */
  'mailboxes.list': { params: { domain?: string }; result: MailboxInfo[] };
  'mailbox.get': { params: { address: string }; result: MailboxInfo };
  /**
   * Checks a password against the stored hash without touching the mailserver's login
   * path. `valid` is false for a wrong password, an unknown address and a deactivated
   * mailbox alike, in the same time.
   */
  'mailbox.verifyPassword': { params: { address: string; password: string }; result: { valid: boolean } };
  /**
   * CONFLICT when the address is a mailbox (active or deactivated) or an alias, or when a
   * mail directory that holds mail is left over for it from a mailbox removed by hand
   * (`details.conflict = 'maildir'`): a new mailbox starts empty and never opens old mail.
   * The worker does not move or delete such a directory; that is the server admin's call.
   *
   * Since 1.3.0: `quotaBytes` gives the new mailbox a quota of its own; mailbox and quota
   * come into being together or not at all. `budgetBytes` as in the quota rules above.
   */
  'mailbox.create': {
    params: { address: string; password: string; quotaBytes?: number; budgetBytes?: number | null };
    result: MailboxInfo;
  };
  /** NOT_FOUND for an unknown mailbox, CONFLICT for a deactivated one. */
  'mailbox.setPassword': { params: { address: string; password: string }; result: Empty };
  /**
   * Since 1.3.0. Sets the mailbox's own quota (a number) or removes it (null). See the
   * quota rules above.
   */
  'mailbox.setQuota': {
    params: { address: string; quotaBytes: number | null; budgetBytes?: number | null };
    result: MailboxInfo;
  };
  /** CONFLICT when already deactivated. */
  'mailbox.deactivate': { params: { address: string }; result: MailboxInfo };
  /** CONFLICT when not deactivated, or when the address has become an alias meanwhile. */
  'mailbox.reactivate': { params: { address: string }; result: MailboxInfo };
  /** Works on active and deactivated mailboxes. Never changes an alias. */
  'mailbox.delete': { params: { address: string }; result: TrashItem };
  /**
   * CONFLICT when the address exists again as a mailbox or an alias, or when a mail
   * directory stands where the trashed one would go back (`details.conflict = 'maildir'`).
   * Since 1.3.0 the restored mailbox gets back the quota of its own that the trash item
   * carries; no budget is checked (server admins only).
   */
  'mailbox.restore': { params: { trashId: string; password: string }; result: MailboxInfo };
  'trash.list': { params: { domain?: string }; result: TrashItem[] };

  'aliases.list': { params: { domain?: string }; result: AliasInfo[] };
  'aliases.pointingTo': { params: { address: string }; result: AliasesPointingTo };
  /** Creates the alias when it does not exist. CONFLICT when the target is already listed. */
  'alias.addTarget': { params: { alias: string; target: string }; result: AliasInfo };
  /** Removes the alias line when its last target goes; `alias` is then null. */
  'alias.removeTarget': { params: { alias: string; target: string }; result: { alias: AliasInfo | null } };

  'dkim.get': { params: { domain: string }; result: DkimState };
  /** CONFLICT when the domain already has a pending key. Signing is unchanged. */
  'dkim.createPending': { params: { domain: string }; result: DkimState };
  /** NOT_FOUND when there is none. */
  'dkim.discardPending': { params: { domain: string }; result: DkimState };
  /**
   * Makes the pending key the active one. The caller has verified the DNS record; the
   * worker has no network and does not. On a failed self-check the worker restores the
   * previous state and answers COMMAND_FAILED with `details.rolledBack = true`.
   */
  'dkim.activatePending': { params: { domain: string }; result: DkimState };

  'fail2ban.bans.list': { params: { filter?: BanFilter; page?: number; pageSize?: number }; result: BanPage };
  'fail2ban.ignores.list': { params: Empty; result: IgnoreList };
  /**
   * `once` and `until_restart` take a single IP; `permanent` takes an IP or a network.
   * Lifting a ban that does not exist is not an error: `unbannedFrom` is then empty and
   * the ignore entry is still made for the two lasting modes.
   */
  'fail2ban.unban': { params: { ip: string; mode: UnbanMode }; result: { unbannedFrom: string[] } };
  /** NOT_FOUND when the entry does not exist in that scope. */
  'fail2ban.ignore.remove': { params: { ip: string; scope: 'runtime' | 'permanent' }; result: Empty };
  /** COMMAND_FAILED when fail2ban does not answer. */
  'fail2ban.settings.get': { params: Empty; result: Fail2banSettings };
  /**
   * Writes the three values for all jails to the mailserver's configuration and applies
   * them at run time, without a reload: bans and run-time exceptions stay. A jail keeps
   * every value it sets in its own section. The answer is the state read back afterwards.
   * - INVALID_INPUT outside the limits (see isValidThresholds).
   * - COMMAND_FAILED when fail2ban does not answer before anything is written; nothing
   *   has changed then.
   * - A jail that does not take a value at run time is not an error: the configuration
   *   is written, the jail shows `inSync: false` and applies the value from the next time
   *   the mailserver container is created.
   */
  'fail2ban.settings.set': { params: Fail2banThresholds; result: Fail2banSettings };
  /** Removes the three values from the configuration and applies the image's values at run time. Otherwise as `set`. */
  'fail2ban.settings.reset': { params: Empty; result: Fail2banSettings };

  /**
   * Signs an Apple configuration profile with the mailserver's own certificate, inside
   * the mailserver container; the key never leaves it. Changes nothing on the mailserver,
   * so it also works while WORKER_READ_ONLY is on.
   * - `profile` is the XML text (see isSignableProfile, else INVALID_INPUT).
   * - `signed` is the base64 of the DER-encoded signature that carries the profile,
   *   byte for byte, and the certificate chain. The worker always signs with signed
   *   attributes, so the task cannot be used to sign anything but such a message.
   * - CONFLICT with `details.reason` (a SigningUnavailable) when signing is not possible.
   */
  'profile.sign': { params: { profile: string }; result: { signed: string } };
}

export type TaskName = keyof TaskMap;
export type TaskParams<T extends TaskName> = TaskMap[T]['params'];
export type TaskResult<T extends TaskName> = TaskMap[T]['result'];

export interface TaskRequest<T extends TaskName> {
  actor: Actor;
  params: TaskParams<T>;
}

export interface TaskMeta {
  /** A write changes something on the mailserver. Refused while WORKER_READ_ONLY is on. */
  write: boolean;
  /** The actor kinds that may call the task at all. Scope is checked on top (see scope.ts). */
  actors: readonly ActorKind[];
}

const ADMINS: readonly ActorKind[] = ['server_admin', 'domain_admin'];
const SERVER: readonly ActorKind[] = ['server_admin'];

export const TASKS: Readonly<Record<TaskName, TaskMeta>> = {
  'status.get': { write: false, actors: ['server_admin', 'system'] },
  'domains.list': { write: false, actors: ['server_admin', 'domain_admin', 'system'] },
  'mailboxes.list': { write: false, actors: ['server_admin', 'domain_admin', 'system'] },
  'mailbox.get': { write: false, actors: ['server_admin', 'domain_admin', 'mailbox', 'system'] },
  'mailbox.verifyPassword': { write: false, actors: ['mailbox'] },
  'mailbox.create': { write: true, actors: ADMINS },
  'mailbox.setPassword': { write: true, actors: ['server_admin', 'domain_admin', 'mailbox'] },
  'mailbox.setQuota': { write: true, actors: ADMINS },
  'mailbox.deactivate': { write: true, actors: ADMINS },
  'mailbox.reactivate': { write: true, actors: ADMINS },
  'mailbox.delete': { write: true, actors: ADMINS },
  'mailbox.restore': { write: true, actors: SERVER },
  'trash.list': { write: false, actors: ADMINS },
  'aliases.list': { write: false, actors: ADMINS },
  'aliases.pointingTo': { write: false, actors: ADMINS },
  'alias.addTarget': { write: true, actors: ADMINS },
  'alias.removeTarget': { write: true, actors: ADMINS },
  'dkim.get': { write: false, actors: ['server_admin', 'domain_admin', 'system'] },
  'dkim.createPending': { write: true, actors: SERVER },
  'dkim.discardPending': { write: true, actors: SERVER },
  'dkim.activatePending': { write: true, actors: SERVER },
  'fail2ban.bans.list': { write: false, actors: SERVER },
  'fail2ban.ignores.list': { write: false, actors: SERVER },
  'fail2ban.unban': { write: true, actors: SERVER },
  'fail2ban.ignore.remove': { write: true, actors: SERVER },
  'fail2ban.settings.get': { write: false, actors: SERVER },
  'fail2ban.settings.set': { write: true, actors: SERVER },
  'fail2ban.settings.reset': { write: true, actors: SERVER },
  'profile.sign': { write: false, actors: ['system'] },
};

export const TASK_NAMES = Object.keys(TASKS) as TaskName[];

export function isTaskName(name: string): name is TaskName {
  return Object.prototype.hasOwnProperty.call(TASKS, name);
}

/** URL path of a task on the worker. */
export function taskPath(name: TaskName): string {
  return `/v1/tasks/${name}`;
}

export const WORKER_DEFAULT_PORT = 8081;
/** Unauthenticated liveness probe; answers `{ "ok": true }` and nothing else. */
export const HEALTH_PATH = '/healthz';
/** The worker rejects larger request bodies with INVALID_INPUT. */
export const MAX_BODY_BYTES = 65536;
export const REQUEST_ID_HEADER = 'x-request-id';
