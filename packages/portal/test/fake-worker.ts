/**
 * An in-memory mailserver behind the worker contract: all 29 tasks, the same actor
 * table (`TASKS[...].actors`), the same `checkScope` and input rules as the real
 * worker, read-only mode, the delete breaker, and injectable failures. It records
 * every call so tests can assert that a refused request never reached it.
 *
 * Its starting data has the shape of a real server's files, with `.test` domains.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  TASKS,
  checkScope,
  domainOf,
  domainVisibleTo,
  isAliasSource,
  isCatchAll,
  isNewAddress,
  isSafeAddress,
  isValidDomain,
  isValidIp,
  isValidIpOrCidr,
  isValidIpPrefix,
  isValidJailName,
  isValidLoginFilter,
  isValidPage,
  isValidPageSize,
  isValidPasswordShape,
  isValidTrashId,
  isSignableProfile,
  isValidThresholds,
  isValidQuotaBytes,
  isValidBudgetBytes,
  LIMITS,
  type Actor,
  type AliasInfo,
  type BanInfo,
  type DkimKey,
  type DkimState,
  type DomainInfo,
  type ErrorCode,
  type Fail2banSettings,
  type Fail2banThresholds,
  type IgnoreList,
  type MailboxInfo,
  type MailserverQuota,
  type ScopeTarget,
  type SigningStatus,
  type TaskName,
  type ThresholdKey,
  type TaskParams,
  type TaskResult,
  type TrashItem,
  type WorkerError,
} from '@mailadmin/contract';
import { WorkerCallError, type CallOptions, type Worker } from '../src/worker/client.js';

export interface FakeMailbox {
  address: string;
  status: 'active' | 'deactivated';
  passwordHash: string;
  usedBytes: number | null;
  messages: number | null;
  /** The mailbox's quota of its own; null: none (the server's default applies). */
  quotaBytes: number | null;
}

export interface FakeState {
  mailboxes: FakeMailbox[];
  /** In file order. */
  aliases: Array<{ alias: string; targets: string[] }>;
  dkim: Record<string, { active: DkimKey | null; pending: DkimKey | null; retired: Array<DkimKey & { retiredAt: string }> }>;
  bans: Array<BanInfo & { newestAt: string }>;
  ignores: IgnoreList;
  trash: Array<TrashItem & { mailbox: FakeMailbox }>;
  deletes: string[];
  f2b: FakeFail2ban;
}

/** fail2ban's thresholds as the fake keeps them (docker-mailserver's jail.local). */
export interface FakeFail2ban {
  /** What the image sets. */
  image: Fail2banThresholds;
  /** The three keys in the user configuration; null: none set. */
  configured: Fail2banThresholds | null;
  /** Every jail with the keys it sets in its own section. */
  jails: Array<{ jail: string; own: Partial<Fail2banThresholds> }>;
  /** What each jail applies right now. */
  applied: Record<string, Fail2banThresholds>;
  /** Jails that refuse new values at run time (their `inSync` goes false). */
  stuck: string[];
}

/** The image's values: maxretry 6, findtime 1w, bantime 1w; `custom` keeps bantime 180d. */
export function seedFail2ban(): FakeFail2ban {
  const image = { maxRetry: 6, findTimeSeconds: 604_800, banTimeSeconds: 604_800 };
  const jails = [
    { jail: 'custom', own: { banTimeSeconds: 15_552_000 } },
    { jail: 'dovecot', own: {} },
    { jail: 'postfix', own: {} },
    { jail: 'postfix-sasl', own: {} },
  ];
  return { image, configured: null, jails, applied: Object.fromEntries(jails.map((j) => [j.jail, { ...image, ...j.own }])), stuck: [] };
}

const THRESHOLD_FIELDS: Record<keyof Fail2banThresholds, ThresholdKey> = { maxRetry: 'maxRetry', findTimeSeconds: 'findTime', banTimeSeconds: 'banTime' };

/** What `status.get` reports about signing unless a test sets something else. */
export const SIGNING_OK: SigningStatus = { possible: true, signer: 'mail.host.test', validUntil: '2027-02-25T12:00:00.000Z', reason: null };

/**
 * The fake's "signature", shaped like the real one where the portal looks: a DER SEQUENCE
 * header (0x30 0x80, indefinite length), a marker, the profile byte for byte, the two end
 * bytes. Tests take the profile back out with `unwrapFakeSignature`.
 */
export const FAKE_SIGNATURE_PREFIX = 'FAKE-CMS-SIGNED-DATA:';
const FAKE_DER_HEAD = Buffer.from([0x30, 0x80]);
const FAKE_DER_END = Buffer.from([0x00, 0x00]);

export function fakeSignature(profile: string): Buffer {
  return Buffer.concat([FAKE_DER_HEAD, Buffer.from(FAKE_SIGNATURE_PREFIX, 'latin1'), Buffer.from(profile, 'utf8'), FAKE_DER_END]);
}

/** The profile inside a fake signature, or null when the bytes are none. */
export function unwrapFakeSignature(bytes: Buffer): string | null {
  const head = Buffer.concat([FAKE_DER_HEAD, Buffer.from(FAKE_SIGNATURE_PREFIX, 'latin1')]);
  if (bytes.length < head.length + 2 || !bytes.subarray(0, head.length).equals(head) || !bytes.subarray(-2).equals(FAKE_DER_END)) return null;
  return bytes.subarray(head.length, -2).toString('utf8');
}

export interface FakeCall {
  task: TaskName;
  actor: Actor;
  params: Record<string, unknown>;
  reqId: string;
  /** The caller's own timeout, when it set one. */
  timeoutMs?: number;
}

export interface FakeOptions {
  readOnly?: boolean;
  maxDeletesPerHour?: number;
  trashRetentionDays?: number;
  clock?: () => Date;
  /** Delay of every call, so concurrent requests really overlap. */
  latencyMs?: number;
  /** Start without the seeded data. */
  empty?: boolean;
  /** What `status.get` says about signing; default SIGNING_OK. */
  signing?: SigningStatus;
  /** What the mailserver does about quotas (contract 1.3.0); default QUOTA_ON. */
  quota?: MailserverQuota;
  /**
   * A worker older than contract 1.3.0: no quota fields in any answer, no
   * `status.mailserver.quota`, and `mailbox.setQuota` is an unknown task.
   */
  legacy?: boolean;
}

/** Quotas on, no default limit. */
export const QUOTA_ON: MailserverQuota = { enabled: true, defaultBytes: null };

const QUOTA_TASKS_SINCE_1_3: readonly TaskName[] = ['mailbox.setQuota'];

export function hashPassword(password: string): string {
  return createHash('sha256').update(password).digest('hex');
}

/** The starting password of every seeded mailbox. */
export function seedPassword(address: string): string {
  return `Seed-Password-${address.split('@')[0]}`;
}

export function fakeKey(domain: string, selector: string, createdAt: string, seed = ''): DkimKey {
  const body = createHash('sha512').update(`${domain}/${selector}/${seed}`).digest('base64').replace(/[^A-Za-z0-9]/g, '');
  const publicKey = ('MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA' + body.repeat(6)).slice(0, 392);
  return {
    selector,
    bits: 2048,
    createdAt,
    dnsName: `${selector}._domainkey.${domain}`,
    dnsValue: `v=DKIM1; h=sha256; k=rsa; p=${publicKey}`,
    publicKey,
  };
}

function mb(address: string, used: number | null = 1_048_576, status: 'active' | 'deactivated' = 'active'): FakeMailbox {
  return { address, status, passwordHash: hashPassword(seedPassword(address)), usedBytes: used, messages: used === null ? null : Math.round(used / 50_000), quotaBytes: null };
}

/** The shape of a real server's files, with .test names. */
export function seedState(): FakeState {
  const created = '2025-03-01T08:00:00.000Z';
  const mailboxes: FakeMailbox[] = [
    // a domain with nine mailboxes, a catch-all on one of them and further aliases
    ...['info', 'anna', 'boss', 'carl', 'dora', 'emil', 'finn', 'greta', 'hugo'].map((l, i) => mb(`${l}@alpha.test`, 5_000_000 * (i + 1))),
    // four domains with two mailboxes, the catch-all on one of them
    mb('office@beta.test'), mb('mia@beta.test'),
    mb('karl@gamma.test'), mb('lena@gamma.test'),
    mb('post@delta.test'), mb('nora@delta.test', null),
    mb('team@eta.test'), mb('otto@eta.test'),
    // one mailbox, the catch-all on itself
    mb('post@epsilon.test'),
    // one mailbox, the catch-all to another domain
    mb('kontakt@zeta.test'),
    // no catch-all at all; one deactivated mailbox
    mb('paul@theta.test'), mb('rita@theta.test'), mb('old@theta.test', 2_000_000, 'deactivated'),
    // the operator's own domain
    mb('root@ops.test'),
    // docs/dms-notes.md F11: frida's account line comes first and contains "ida@iota.test"
    mb('frida@iota.test'), mb('ida@iota.test'),
  ];
  const aliases = [
    { alias: '@alpha.test', targets: ['info@alpha.test'] },
    { alias: 'sales@alpha.test', targets: ['carl@alpha.test', 'dora@alpha.test'] },
    { alias: 'info@alpha.test', targets: ['info@alpha.test'] },
    { alias: 'hugo@alpha.test', targets: ['emil@alpha.test'] },
    { alias: 'office@alpha.test', targets: ['greta@alpha.test'] },
    { alias: 'team@alpha.test', targets: ['finn@alpha.test', 'ghost@alpha.test'] },
    { alias: 'ext@alpha.test', targets: ['someone@example.org'] },
    { alias: '@beta.test', targets: ['office@beta.test'] },
    { alias: '@gamma.test', targets: ['karl@gamma.test'] },
    { alias: '@delta.test', targets: ['post@delta.test'] },
    { alias: '@eta.test', targets: ['team@eta.test'] },
    { alias: '@epsilon.test', targets: ['post@epsilon.test'] },
    { alias: '@zeta.test', targets: ['info@alpha.test'] },
    // five domains without any mailbox: the whole domain forwards elsewhere
    { alias: '@fwd1.test', targets: ['info@alpha.test'] },
    { alias: 'chef@fwd1.test', targets: ['carl@alpha.test'] },
    { alias: '@fwd2.test', targets: ['info@alpha.test'] },
    { alias: '@fwd3.test', targets: ['dora@alpha.test'] },
    { alias: '@fwd4.test', targets: ['info@alpha.test'] },
    { alias: '@fwd5.test', targets: ['karl@gamma.test'] },
    // logs in with frida's password into ida's mailbox (F11)
    { alias: 'info@iota.test', targets: ['ida@iota.test'] },
  ];
  const dkim: FakeState['dkim'] = {};
  for (const d of ['alpha.test', 'beta.test', 'gamma.test', 'eta.test', 'epsilon.test', 'zeta.test', 'theta.test', 'ops.test', 'fwd1.test', 'fwd2.test', 'fwd3.test', 'fwd4.test', 'host.test']) {
    dkim[d] = { active: fakeKey(d, 'mail', created), pending: null, retired: [] };
  }
  // delta.test and fwd5.test have no key (mail is not signed)
  const bans: FakeState['bans'] = [
    {
      ip: '203.0.113.5',
      jails: [{ jail: 'dovecot', bannedAt: '2026-11-24T10:00:00.000Z', expiresAt: '2026-12-01T10:00:00.000Z' }],
      failures: 6,
      logins: ['carl@alpha.test'],
      matches: ['Nov 24 09:59:58 mx1 dovecot: imap-login: Disconnected: Auth failed (auth failed, 1 attempts in 2 secs): user=<carl@alpha.test>, rip=203.0.113.5'],
      newestAt: '2026-11-24T10:00:00.000Z',
    },
    {
      ip: '198.51.100.7',
      jails: [{ jail: 'postfix', bannedAt: '2026-11-23T08:00:00.000Z', expiresAt: '2026-11-30T08:00:00.000Z' }],
      failures: 12,
      logins: ['info@beta.test', 'admin'],
      matches: ['Nov 23 07:59:00 mx1 postfix/smtpd[123]: warning: unknown[198.51.100.7]: SASL LOGIN authentication failed: sasl_username=info@beta.test'],
      newestAt: '2026-11-23T08:00:00.000Z',
    },
    {
      ip: '203.0.113.66',
      jails: [
        { jail: 'dovecot', bannedAt: '2026-11-22T12:00:00.000Z', expiresAt: '2026-11-29T12:00:00.000Z' },
        { jail: 'postfix', bannedAt: '2026-11-22T12:05:00.000Z', expiresAt: '2026-11-29T12:05:00.000Z' },
      ],
      failures: 7,
      logins: ['dora@alpha.test'],
      matches: ['Nov 22 11:59:00 mx1 dovecot: auth failed user=<dora@alpha.test>'],
      newestAt: '2026-11-22T12:05:00.000Z',
    },
    {
      ip: '2001:db8::5',
      jails: [{ jail: 'custom', bannedAt: '2026-10-01T00:00:00.000Z', expiresAt: null }],
      failures: 0,
      logins: [],
      matches: [],
      newestAt: '2026-10-01T00:00:00.000Z',
    },
  ];
  return {
    mailboxes,
    aliases,
    dkim,
    bans,
    ignores: { runtime: [{ ip: '192.0.2.10', jails: ['dovecot', 'postfix'] }], permanent: [] },
    trash: [],
    deletes: [],
    f2b: seedFail2ban(),
  };
}

function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): never {
  throw new WorkerCallError(code, message, details);
}

function invalid(field: string): never {
  fail('INVALID_INPUT', `invalid ${field}`, { field });
}

type P = Record<string, unknown>;

function str(p: P, field: string): string {
  const v = p[field];
  if (typeof v !== 'string') invalid(field);
  return v;
}

function address(p: P, field = 'address'): string {
  const v = str(p, field);
  if (!isSafeAddress(v)) invalid(field);
  return v;
}

function optDomain(p: P): string | undefined {
  if (p.domain === undefined) return undefined;
  const d = str(p, 'domain');
  if (!isValidDomain(d)) invalid('domain');
  return d;
}

function domain(p: P): string {
  const d = str(p, 'domain');
  if (!isValidDomain(d)) invalid('domain');
  return d;
}

function newPassword(p: P): string {
  const v = str(p, 'password');
  if (!isValidPasswordShape(v)) invalid('password');
  return v;
}

export class FakeWorker implements Worker {
  state: FakeState;
  readonly calls: FakeCall[] = [];
  readOnly: boolean;
  unreachable = false;
  maxDeletesPerHour: number;
  trashRetentionDays: number;
  /** What `status.get` reports under `mailserver.signing`; `profile.sign` follows it. */
  signing: SigningStatus;
  /** When set, `profile.sign` answers `{ signed: signAnswer(profile) }`, whatever that is (a broken worker). */
  signAnswer: ((profile: string) => unknown) | null = null;
  latencyMs: number;
  /** Delay of single tasks, instead of latencyMs; a caller's timeout below it ends the call as unreachable. */
  taskLatencyMs: Partial<Record<TaskName, number>> = {};
  clock: () => Date;
  /** What `status.get` reports under `mailserver.quota`; the quota tasks follow it. */
  quota: MailserverQuota;
  /** An older worker (see FakeOptions.legacy). */
  legacy: boolean;
  /** Called inside a quota task just before it checks the usage: a mailbox that fills up meanwhile. */
  beforeQuotaCheck: ((m: FakeMailbox) => void) | null = null;
  private failures = new Map<TaskName, Array<WorkerError | 'unreachable'>>();
  private trashSeq = 0;

  constructor(opts: FakeOptions = {}) {
    this.state = opts.empty
      ? { mailboxes: [], aliases: [], dkim: {}, bans: [], ignores: { runtime: [], permanent: [] }, trash: [], deletes: [], f2b: seedFail2ban() }
      : seedState();
    this.quota = structuredClone(opts.quota ?? QUOTA_ON);
    this.legacy = opts.legacy ?? false;
    this.signing = structuredClone(opts.signing ?? SIGNING_OK);
    this.readOnly = opts.readOnly ?? false;
    this.maxDeletesPerHour = opts.maxDeletesPerHour ?? 10;
    this.trashRetentionDays = opts.trashRetentionDays ?? 14;
    this.latencyMs = opts.latencyMs ?? 0;
    this.clock = opts.clock ?? (() => new Date());
  }

  /** A deep copy of the whole state, for "nothing changed" comparisons. */
  snapshot(): FakeState {
    return structuredClone(this.state);
  }

  /** The next call of `task` fails with this error (or as unreachable). */
  failNext(task: TaskName, error: WorkerError | 'unreachable'): void {
    const list = this.failures.get(task) ?? [];
    list.push(error);
    this.failures.set(task, list);
  }

  callsOf(task: TaskName): FakeCall[] {
    return this.calls.filter((c) => c.task === task);
  }

  writeCalls(): FakeCall[] {
    return this.calls.filter((c) => TASKS[c.task].write);
  }

  mailbox(address: string): FakeMailbox | undefined {
    return this.state.mailboxes.find((m) => m.address === address);
  }

  passwordOf(address: string, password: string): boolean {
    return this.mailbox(address)?.passwordHash === hashPassword(password);
  }

  async call<T extends TaskName>(task: T, actor: Actor, params: TaskParams<T>, reqId: string, opts?: CallOptions): Promise<TaskResult<T>> {
    this.calls.push({ task, actor: structuredClone(actor), params: structuredClone(params) as P, reqId, ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) });
    const delay = this.taskLatencyMs[task] ?? this.latencyMs;
    if (delay > 0) {
      const limit = opts?.timeoutMs;
      await new Promise((r) => setTimeout(r, limit !== undefined ? Math.min(delay, limit) : delay));
      if (limit !== undefined && delay > limit) throw new WorkerCallError('WORKER_UNREACHABLE', 'the worker did not answer in time', { applied: 'unknown' });
    }
    if (this.unreachable) fail('WORKER_UNREACHABLE' as ErrorCode, 'unreachable', { applied: 'no' });
    const injected = this.failures.get(task)?.shift();
    if (injected === 'unreachable') throw new WorkerCallError('WORKER_UNREACHABLE', 'unreachable', { applied: 'no' });
    if (injected) throw new WorkerCallError(injected.code, injected.message, injected.details);
    if (!(task in TASKS) || (this.legacy && QUOTA_TASKS_SINCE_1_3.includes(task))) fail('UNKNOWN_TASK', task);
    const p = (params ?? {}) as P;
    const meta = TASKS[task];
    if (!meta.actors.includes(actor.kind)) fail('FORBIDDEN_SCOPE', 'actor kind not allowed', { reason: 'kind' });
    const target = this.targetOf(task, p, actor);
    const scope = checkScope(task, actor, target);
    if (!scope.ok) fail('FORBIDDEN_SCOPE', `scope: ${scope.reason}`, { reason: scope.reason });
    if (meta.write && this.readOnly) fail('READ_ONLY', 'the worker is read-only');
    return structuredClone(this.run(task, actor, p)) as TaskResult<T>;
  }

  /** Validates the parameters and names what the task acts on. */
  private targetOf(task: TaskName, p: P, actor: Actor): ScopeTarget {
    switch (task) {
      case 'mailbox.setQuota': {
        const a = address(p);
        if (p.quotaBytes !== null && !isValidQuotaBytes(p.quotaBytes)) invalid('quotaBytes');
        this.budgetField(p, actor);
        return { address: a };
      }
      case 'status.get':
      case 'domains.list':
      case 'fail2ban.ignores.list':
      case 'fail2ban.settings.get':
      case 'fail2ban.settings.reset':
        return {};
      case 'fail2ban.settings.set':
        if (!isValidThresholds(p)) invalid('thresholds');
        return {};
      case 'profile.sign':
        if (!isSignableProfile(p.profile)) invalid('profile');
        return {};
      case 'mailboxes.list':
      case 'trash.list':
      case 'aliases.list': {
        const d = optDomain(p);
        return d === undefined ? {} : { domain: d };
      }
      case 'mailbox.get':
      case 'mailbox.deactivate':
      case 'mailbox.reactivate':
      case 'mailbox.delete':
      case 'aliases.pointingTo':
        return { address: address(p) };
      case 'mailbox.verifyPassword': {
        const a = address(p);
        const pw = str(p, 'password');
        if (pw.length > LIMITS.PASSWORD_MAX * 8) invalid('password');
        return { address: a };
      }
      case 'mailbox.create': {
        const a = str(p, 'address');
        if (!isNewAddress(a)) invalid('address');
        newPassword(p);
        if (this.legacy) return { address: a };
        if (p.quotaBytes !== undefined && !isValidQuotaBytes(p.quotaBytes)) invalid('quotaBytes');
        this.budgetField(p, actor);
        return { address: a };
      }
      case 'mailbox.setPassword':
        newPassword(p);
        return { address: address(p) };
      case 'mailbox.restore': {
        const id = str(p, 'trashId');
        if (!isValidTrashId(id)) invalid('trashId');
        newPassword(p);
        const item = this.state.trash.find((t) => t.id === id);
        return item ? { address: item.address } : {};
      }
      case 'alias.addTarget':
      case 'alias.removeTarget': {
        const alias = str(p, 'alias');
        if (!isAliasSource(alias)) invalid('alias');
        if (!isSafeAddress(str(p, 'target'))) invalid('target');
        return { alias };
      }
      case 'dkim.get':
      case 'dkim.createPending':
      case 'dkim.discardPending':
      case 'dkim.activatePending':
        return { domain: domain(p) };
      case 'fail2ban.bans.list': {
        const f = (p.filter ?? {}) as P;
        if (typeof f !== 'object' || f === null) invalid('filter');
        if (f.ip !== undefined && !isValidIpPrefix(String(f.ip))) invalid('filter.ip');
        if (f.login !== undefined && !isValidLoginFilter(String(f.login))) invalid('filter.login');
        if (f.domain !== undefined && !isValidDomain(String(f.domain))) invalid('filter.domain');
        if (f.jail !== undefined && !isValidJailName(String(f.jail))) invalid('filter.jail');
        if (p.page !== undefined && !isValidPage(p.page)) invalid('page');
        if (p.pageSize !== undefined && !isValidPageSize(p.pageSize)) invalid('pageSize');
        return {};
      }
      case 'fail2ban.unban': {
        const ip = str(p, 'ip');
        const mode = str(p, 'mode');
        if (!['once', 'until_restart', 'permanent'].includes(mode)) invalid('mode');
        if (mode === 'permanent' ? !isValidIpOrCidr(ip) : !isValidIp(ip)) invalid('ip');
        return {};
      }
      case 'fail2ban.ignore.remove': {
        const ip = str(p, 'ip');
        const scope = str(p, 'scope');
        if (scope !== 'runtime' && scope !== 'permanent') invalid('scope');
        if (!isValidIp(ip) && !isValidIpOrCidr(ip)) invalid('ip');
        return {};
      }
    }
  }

  private knownDomains(): string[] {
    const set = new Set<string>();
    for (const m of this.state.mailboxes) set.add(domainOf(m.address));
    for (const a of this.state.aliases) set.add(domainOf(a.alias));
    for (const d of Object.keys(this.state.dkim)) set.add(d);
    return [...set].sort();
  }

  private info(m: FakeMailbox): MailboxInfo {
    if (this.legacy) {
      return {
        address: m.address,
        domain: domainOf(m.address),
        status: m.status,
        usedBytes: m.usedBytes,
        messages: m.messages,
        quotaBytes: m.status === 'active' ? m.quotaBytes : null,
        redirectedTo: this.redirectedTo(m.address),
      };
    }
    return {
      address: m.address,
      domain: domainOf(m.address),
      status: m.status,
      usedBytes: m.usedBytes,
      messages: m.messages,
      quotaBytes: this.limitOf(m),
      quotaSource: this.quota.enabled === false ? 'off' : m.quotaBytes !== null ? 'own' : 'default',
      redirectedTo: this.redirectedTo(m.address),
    };
  }

  /** The limit the mailserver applies to a mailbox (its own, else the default); null: none. */
  private limitOf(m: FakeMailbox): number | null {
    if (this.quota.enabled === false) return null;
    return m.quotaBytes ?? this.quota.defaultBytes;
  }

  /** Rule 2: a domain admin's request carries `budgetBytes`, any other actor's does not. */
  private budgetField(p: P, actor: Actor): void {
    const carries = Object.prototype.hasOwnProperty.call(p, 'budgetBytes');
    if (actor.kind === 'domain_admin' ? !carries || !isValidBudgetBytes(p.budgetBytes) : carries) invalid('budgetBytes');
  }

  /** Sum of the limits of a domain's mailboxes (active and deactivated), leaving one out. */
  private assignedIn(domain: string, except?: FakeMailbox): number {
    return this.state.mailboxes
      .filter((m) => m !== except && domainOf(m.address) === domain)
      .map((m) => this.limitOf(m))
      .reduce<number>((sum, q) => sum + (q ?? 0), 0);
  }

  /** Rule 2's budget check for a mailbox that is to end with `quotaBytes`. */
  private checkBudget(domain: string, budget: unknown, quotaBytes: number | null | undefined, m?: FakeMailbox): void {
    if (typeof budget !== 'number') return;
    if (quotaBytes === null || quotaBytes === undefined) fail('CONFLICT', 'a quota is required in a domain with a budget', { conflict: 'quota_required' });
    const present = m ? this.limitOf(m) : null;
    if (m && present !== null && quotaBytes <= present) return;
    const others = this.assignedIn(domain, m);
    if (others + quotaBytes > budget) fail('CONFLICT', 'over the budget', { conflict: 'budget', budgetBytes: budget, assignedBytes: others });
  }

  /** `MailboxInfo.redirectedTo` as its doc comment defines it (docs/dms-notes.md F5). */
  private redirectedTo(address: string): string[] | null {
    const own = this.state.aliases.find((a) => a.alias === address);
    if (own) return own.targets.includes(address) ? null : [...own.targets];
    const catchAll = this.state.aliases.find((a) => a.alias === `@${domainOf(address)}`);
    if (catchAll && !catchAll.targets.includes(address)) return [...catchAll.targets];
    return null;
  }

  /**
   * `AliasInfo.loginPasswordOf` (docs/dms-notes.md F11), as the contract comment defines it:
   * the target that counts is the first target of the line, in written order, that the
   * accounts file contains anywhere (an external or unknown first target is skipped); the
   * password is that of the first account line, in file order, containing that target as
   * a substring; null when that is the target itself. Null while the alias address is
   * itself an active mailbox (its own entry wins), never set for a catch-all. The
   * accounts file holds the active mailboxes in file order.
   */
  private loginPasswordOf(a: { alias: string; targets: string[] }): string | null {
    if (isCatchAll(a.alias)) return null;
    const accounts = this.state.mailboxes.filter((m) => m.status === 'active');
    if (accounts.some((m) => m.address === a.alias)) return null;
    const target = a.targets.find((t) => accounts.some((m) => m.address.includes(t)));
    if (target === undefined) return null;
    const hit = accounts.find((m) => m.address.includes(target))!;
    return hit.address !== target ? hit.address : null;
  }

  private aliasInfo(a: { alias: string; targets: string[] }): AliasInfo {
    const isMailbox = !isCatchAll(a.alias) && this.mailbox(a.alias) !== undefined;
    const kind = isCatchAll(a.alias) ? 'catch_all' : isMailbox ? 'mailbox_forward' : 'alias';
    const local = new Set(this.knownDomains());
    const dangling = a.targets.filter((t) => {
      if (!local.has(domainOf(t))) return false;
      const m = this.mailbox(t);
      if (m && m.status === 'active') return false;
      return !this.state.aliases.some((x) => x.alias === t);
    });
    return {
      alias: a.alias,
      domain: domainOf(a.alias),
      kind,
      targets: [...a.targets],
      danglingTargets: dangling,
      keepsLocalCopy: kind === 'mailbox_forward' ? a.targets.includes(a.alias) : null,
      loginPasswordOf: this.loginPasswordOf(a),
    };
  }

  private dkimState(d: string): DkimState {
    const s = this.state.dkim[d];
    return { domain: d, active: s?.active ?? null, pending: s?.pending ?? null, retired: s?.retired ?? [] };
  }

  private run(task: TaskName, actor: Actor, p: P): unknown {
    const now = this.clock();
    switch (task) {
      case 'status.get':
        return {
          worker: { version: 'fake-1.0.0', readOnly: this.readOnly, maxDeletesPerHour: this.maxDeletesPerHour, trashRetentionDays: this.trashRetentionDays },
          mailserver: {
            container: 'mailserver-test-1',
            reachable: true,
            running: true,
            version: 'v16.0.1',
            signing: this.signing,
            ...(this.legacy ? {} : { quota: { ...this.quota } }),
          },
        };
      case 'domains.list':
        return this.knownDomains()
          .filter((d) => domainVisibleTo(actor, d))
          .map((d): DomainInfo => {
            const boxes = this.state.mailboxes.filter((m) => domainOf(m.address) === d);
            const sizes = boxes.map((m) => m.usedBytes).filter((v): v is number => v !== null);
            const catchAll = this.state.aliases.find((a) => a.alias === `@${d}`);
            const k = this.state.dkim[d];
            return {
              name: d,
              mailboxes: boxes.filter((m) => m.status === 'active').length,
              deactivated: boxes.filter((m) => m.status === 'deactivated').length,
              aliases: this.state.aliases.filter((a) => domainOf(a.alias) === d).length,
              catchAllTargets: catchAll ? [...catchAll.targets] : null,
              usedBytes: sizes.length ? sizes.reduce((x, y) => x + y, 0) : null,
              ...(this.legacy
                ? {}
                : { quotaAssignedBytes: this.assignedIn(d), unlimitedMailboxes: boxes.filter((m) => this.limitOf(m) === null).length }),
              dkimActiveSelector: k?.active?.selector ?? null,
              dkimHasPending: Boolean(k?.pending),
            };
          });
      case 'mailboxes.list': {
        const d = p.domain as string | undefined;
        return this.state.mailboxes
          .filter((m) => (d === undefined ? domainVisibleTo(actor, domainOf(m.address)) : domainOf(m.address) === d))
          .map((m) => this.info(m));
      }
      case 'mailbox.get': {
        const m = this.mailbox(p.address as string);
        if (!m) fail('NOT_FOUND', 'no such mailbox');
        return this.info(m);
      }
      case 'mailbox.verifyPassword': {
        const m = this.mailbox(p.address as string);
        return { valid: Boolean(m && m.status === 'active' && m.passwordHash === hashPassword(p.password as string)) };
      }
      case 'mailbox.create': {
        const a = p.address as string;
        if (this.mailbox(a) || this.state.aliases.some((x) => x.alias === a)) fail('CONFLICT', 'address exists');
        const quotaBytes = p.quotaBytes as number | undefined;
        if (this.quota.enabled === false && (quotaBytes !== undefined || typeof p.budgetBytes === 'number')) {
          fail('CONFLICT', 'the mailserver runs without quotas', { conflict: 'quota_off' });
        }
        this.checkBudget(domainOf(a), p.budgetBytes, quotaBytes);
        const created: FakeMailbox = { address: a, status: 'active', passwordHash: hashPassword(p.password as string), usedBytes: 0, messages: 0, quotaBytes: quotaBytes ?? null };
        this.state.mailboxes.push(created);
        return this.info(created);
      }
      case 'mailbox.setQuota': {
        if (this.quota.enabled === false) fail('CONFLICT', 'the mailserver runs without quotas', { conflict: 'quota_off' });
        const m = this.mailbox(p.address as string);
        if (!m) fail('NOT_FOUND', 'no such mailbox');
        if (m.status === 'deactivated') fail('CONFLICT', 'mailbox is deactivated', { conflict: 'deactivated' });
        const quotaBytes = p.quotaBytes as number | null;
        this.beforeQuotaCheck?.(m);
        if (quotaBytes !== null) {
          if (m.usedBytes === null) fail('COMMAND_FAILED', 'the usage could not be read', { applied: 'no' });
          if (quotaBytes < m.usedBytes) fail('CONFLICT', 'below what the mailbox holds', { conflict: 'usage', usedBytes: m.usedBytes });
        }
        this.checkBudget(domainOf(m.address), p.budgetBytes, quotaBytes, m);
        m.quotaBytes = quotaBytes;
        return this.info(m);
      }
      case 'mailbox.setPassword': {
        const m = this.mailbox(p.address as string);
        if (!m) fail('NOT_FOUND', 'no such mailbox');
        if (m.status === 'deactivated') fail('CONFLICT', 'mailbox is deactivated');
        m.passwordHash = hashPassword(p.password as string);
        return {};
      }
      case 'mailbox.deactivate': {
        const m = this.mailbox(p.address as string);
        if (!m) fail('NOT_FOUND', 'no such mailbox');
        if (m.status === 'deactivated') fail('CONFLICT', 'already deactivated');
        m.status = 'deactivated';
        return this.info(m);
      }
      case 'mailbox.reactivate': {
        const m = this.mailbox(p.address as string);
        if (!m) fail('NOT_FOUND', 'no such mailbox');
        if (m.status !== 'deactivated') fail('CONFLICT', 'not deactivated');
        m.status = 'active';
        return this.info(m);
      }
      case 'mailbox.delete': {
        const m = this.mailbox(p.address as string);
        if (!m) fail('NOT_FOUND', 'no such mailbox');
        const hourAgo = now.getTime() - 3600_000;
        this.state.deletes = this.state.deletes.filter((t) => Date.parse(t) > hourAgo);
        if (this.state.deletes.length >= this.maxDeletesPerHour) fail('LIMIT_EXCEEDED', 'delete breaker');
        this.state.deletes.push(now.toISOString());
        this.state.mailboxes = this.state.mailboxes.filter((x) => x !== m);
        this.trashSeq += 1;
        const item = {
          id: `trash-${String(this.trashSeq).padStart(4, '0')}-${randomBytes(3).toString('hex')}`,
          address: m.address,
          domain: domainOf(m.address),
          deletedAt: now.toISOString(),
          purgeAt: new Date(now.getTime() + this.trashRetentionDays * 86400_000).toISOString(),
          sizeBytes: m.usedBytes,
          ...(this.legacy ? {} : { quotaBytes: m.quotaBytes }),
          mailbox: m,
        };
        this.state.trash.push(item);
        const { mailbox: _m, ...out } = item;
        return out;
      }
      case 'mailbox.restore': {
        const item = this.state.trash.find((t) => t.id === p.trashId);
        if (!item) fail('NOT_FOUND', 'no such trash item');
        if (this.mailbox(item.address) || this.state.aliases.some((x) => x.alias === item.address)) fail('CONFLICT', 'address exists again');
        this.state.trash = this.state.trash.filter((t) => t !== item);
        const restored: FakeMailbox = { ...item.mailbox, status: 'active', passwordHash: hashPassword(p.password as string) };
        this.state.mailboxes.push(restored);
        return this.info(restored);
      }
      case 'trash.list': {
        const d = p.domain as string | undefined;
        return this.state.trash
          .filter((t) => (d === undefined ? domainVisibleTo(actor, t.domain) : t.domain === d))
          .map(({ mailbox: _m, ...t }) => t);
      }
      case 'aliases.list': {
        const d = p.domain as string | undefined;
        return this.state.aliases
          .filter((a) => (d === undefined ? domainVisibleTo(actor, domainOf(a.alias)) : domainOf(a.alias) === d))
          .map((a) => this.aliasInfo(a));
      }
      case 'aliases.pointingTo': {
        const a = p.address as string;
        const pointing = this.state.aliases.filter((x) => x.targets.includes(a));
        const inScope = pointing.filter((x) => domainVisibleTo(actor, domainOf(x.alias)));
        return { aliases: inScope.map((x) => x.alias), outOfScopeCount: pointing.length - inScope.length };
      }
      case 'alias.addTarget': {
        const alias = p.alias as string;
        const target = p.target as string;
        let line = this.state.aliases.find((a) => a.alias === alias);
        if (!line) {
          if (!isCatchAll(alias) && !this.mailbox(alias) && !isNewAddress(alias)) invalid('alias');
          line = { alias, targets: [] };
          this.state.aliases.push(line);
        }
        if (line.targets.includes(target)) fail('CONFLICT', 'target already listed');
        line.targets.push(target);
        return this.aliasInfo(line);
      }
      case 'alias.removeTarget': {
        const alias = p.alias as string;
        const line = this.state.aliases.find((a) => a.alias === alias);
        if (!line || !line.targets.includes(p.target as string)) fail('NOT_FOUND', 'no such alias target');
        line.targets = line.targets.filter((t) => t !== p.target);
        if (line.targets.length === 0) {
          this.state.aliases = this.state.aliases.filter((a) => a !== line);
          return { alias: null };
        }
        return { alias: this.aliasInfo(line) };
      }
      case 'dkim.get':
        return this.dkimState(p.domain as string);
      case 'dkim.createPending': {
        const d = p.domain as string;
        const s = (this.state.dkim[d] ??= { active: null, pending: null, retired: [] });
        if (s.pending) fail('CONFLICT', 'a pending key exists');
        const base = `mail${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
        const used = new Set([s.active?.selector, ...s.retired.map((r) => r.selector)]);
        let selector = base;
        for (let i = 0; used.has(selector); i++) selector = base + String.fromCharCode(97 + i);
        s.pending = fakeKey(d, selector, now.toISOString(), randomBytes(4).toString('hex'));
        return this.dkimState(d);
      }
      case 'dkim.discardPending': {
        const s = this.state.dkim[p.domain as string];
        if (!s?.pending) fail('NOT_FOUND', 'no pending key');
        s.pending = null;
        return this.dkimState(p.domain as string);
      }
      case 'dkim.activatePending': {
        const d = p.domain as string;
        const s = this.state.dkim[d];
        if (!s?.pending) fail('NOT_FOUND', 'no pending key');
        if (s.active) s.retired.unshift({ ...s.active, retiredAt: now.toISOString() });
        s.active = s.pending;
        s.pending = null;
        return this.dkimState(d);
      }
      case 'fail2ban.bans.list': {
        const f = (p.filter ?? {}) as { ip?: string; login?: string; domain?: string; jail?: string };
        const page = (p.page as number | undefined) ?? 1;
        const pageSize = (p.pageSize as number | undefined) ?? LIMITS.PAGE_SIZE_DEFAULT;
        const all = [...this.state.bans]
          .filter((b) => (f.ip ? b.ip.startsWith(f.ip) : true))
          .filter((b) => (f.login ? b.logins.includes(f.login) : true))
          .filter((b) => (f.domain ? b.logins.some((l) => domainOf(l) === f.domain) : true))
          .filter((b) => (f.jail ? b.jails.some((j) => j.jail === f.jail) : true))
          .sort((a, b) => b.newestAt.localeCompare(a.newestAt));
        const items = all.slice((page - 1) * pageSize, page * pageSize).map(({ newestAt: _n, ...b }) => b);
        return { total: all.length, page, pageSize, items };
      }
      case 'fail2ban.ignores.list':
        return structuredClone(this.state.ignores);
      case 'fail2ban.unban': {
        const ip = p.ip as string;
        const mode = p.mode as string;
        const ban = this.state.bans.find((b) => b.ip === ip);
        const unbannedFrom = ban ? ban.jails.map((j) => j.jail) : [];
        this.state.bans = this.state.bans.filter((b) => b.ip !== ip);
        if (mode !== 'once' && !this.state.ignores.runtime.some((r) => r.ip === ip)) {
          this.state.ignores.runtime.push({ ip, jails: ['dovecot', 'postfix', 'custom'] });
        }
        if (mode === 'permanent' && !this.state.ignores.permanent.includes(ip)) this.state.ignores.permanent.push(ip);
        return { unbannedFrom };
      }
      case 'fail2ban.ignore.remove': {
        const ip = p.ip as string;
        if (p.scope === 'runtime') {
          if (!this.state.ignores.runtime.some((r) => r.ip === ip)) fail('NOT_FOUND', 'no such runtime ignore');
          this.state.ignores.runtime = this.state.ignores.runtime.filter((r) => r.ip !== ip);
        } else {
          if (!this.state.ignores.permanent.includes(ip)) fail('NOT_FOUND', 'no such permanent ignore');
          this.state.ignores.permanent = this.state.ignores.permanent.filter((x) => x !== ip);
        }
        return {};
      }
      case 'fail2ban.settings.get':
        return this.f2bSettings();
      case 'fail2ban.settings.set':
      case 'fail2ban.settings.reset': {
        const f = this.state.f2b;
        f.configured = task === 'fail2ban.settings.set' ? { maxRetry: p.maxRetry as number, findTimeSeconds: p.findTimeSeconds as number, banTimeSeconds: p.banTimeSeconds as number } : null;
        const common = f.configured ?? f.image;
        for (const j of f.jails) if (!f.stuck.includes(j.jail)) f.applied[j.jail] = { ...common, ...j.own };
        return this.f2bSettings();
      }
      case 'profile.sign': {
        if (!this.signing.possible) fail('CONFLICT', 'signing is not possible', { reason: this.signing.reason ?? 'unavailable' });
        if (this.signAnswer) return { signed: this.signAnswer(p.profile as string) as string };
        return { signed: fakeSignature(p.profile as string).toString('base64') };
      }
    }
  }

  /** `Fail2banSettings` from the fake's state, jails sorted by name. */
  private f2bSettings(): Fail2banSettings {
    const f = this.state.f2b;
    const common = f.configured ?? f.image;
    const jails = [...f.jails]
      .sort((a, b) => a.jail.localeCompare(b.jail))
      .map((j) => {
        const wanted = { ...common, ...j.own };
        const applied = f.applied[j.jail] ?? wanted;
        const own = (Object.keys(j.own) as Array<keyof Fail2banThresholds>).map((k) => THRESHOLD_FIELDS[k]);
        const inSync = applied.maxRetry === wanted.maxRetry && applied.findTimeSeconds === wanted.findTimeSeconds && applied.banTimeSeconds === wanted.banTimeSeconds;
        return { jail: j.jail, ...applied, own, inSync };
      });
    return { common: { ...common }, image: { ...f.image }, customized: f.configured !== null, jails };
  }
}
