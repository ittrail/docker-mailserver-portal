/**
 * Per-task parameter validation and normalization. Nothing reaches a handler (and so a
 * command line) that did not pass one of the narrow rules below. Strings are normalized
 * (trim + lower case) before the scope check; passwords are never touched or echoed.
 */
import {
  ACTOR_KINDS,
  isAliasSource,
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
  isValidBudgetBytes,
  isValidQuotaBytes,
  isValidThresholds,
  isValidTrashId,
  isSignableProfile,
  LIMITS,
  normalize,
  type Actor,
  type ScopeTarget,
  type TaskName,
} from '@mailadmin/contract';
import { TaskError } from '../http/errors.js';

export interface ParsedRequest {
  actor: Actor;
  params: unknown;
  target: ScopeTarget;
  /** What the worker's trail names as the target: address, alias, domain, IP or trash id. */
  trailTarget: string | null;
  /** Extra trail context that is not secret: the forwarding target of an alias change, the unban mode. */
  trailDetail: string | null;
}

type Obj = Record<string, unknown>;

function bad(field: string, message: string): never {
  throw new TaskError('INVALID_INPUT', message, { field });
}

function isPlainObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

function onlyKeys(obj: Obj, allowed: readonly string[], prefix = ''): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) bad(prefix + key, `Unknown field '${prefix}${key.slice(0, 64)}'`);
  }
}

/**
 * A string value without control characters anywhere — checked before `normalize` trims,
 * so `x@alpha.test\n` is refused rather than quietly repaired.
 */
function str(obj: Obj, key: string, field = key): string {
  const value = obj[key];
  if (typeof value !== 'string') bad(field, `'${field}' must be a string`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) bad(field, `'${field}' contains control characters`);
  if (value.length > 1024) bad(field, `'${field}' is too long`);
  return value;
}

/** IPv6 in its compressed lower-case form (what fail2ban prints); IPv4 unchanged. */
export function canonicalIp(ip: string): string {
  if (!ip.includes(':')) return ip;
  try {
    return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return ip;
  }
}

function canonicalIpOrCidr(value: string): string {
  const slash = value.indexOf('/');
  return slash < 0 ? canonicalIp(value) : `${canonicalIp(value.slice(0, slash))}${value.slice(slash)}`;
}

/* ------------------------------------------------------------------ value rules */

type Rule = (obj: Obj, key: string, field: string) => unknown;

const domainRule: Rule = (o, k, f) => {
  const v = normalize(str(o, k, f));
  if (!isValidDomain(v)) bad(f, `'${f}' is not a valid domain`);
  return v;
};
const safeAddressRule: Rule = (o, k, f) => {
  const v = normalize(str(o, k, f));
  if (!isSafeAddress(v)) bad(f, `'${f}' is not a valid address`);
  return v;
};
const newAddressRule: Rule = (o, k, f) => {
  const v = normalize(str(o, k, f));
  if (!isNewAddress(v)) bad(f, `'${f}' is not allowed for a new address (lower case letters, digits, '.', '_', '-')`);
  return v;
};
const aliasSourceRule: Rule = (o, k, f) => {
  const v = normalize(str(o, k, f));
  if (!isAliasSource(v)) bad(f, `'${f}' is not a valid alias address or catch-all`);
  return v;
};
const newPasswordRule: Rule = (o, k, f) => {
  const v = o[k];
  if (typeof v !== 'string' || !isValidPasswordShape(v)) {
    bad(f, `'${f}' must be 12 to 128 printable ASCII characters without a space at either end`);
  }
  return v;
};
/** A password somebody already has: any length up to 1024, no control characters. */
const currentPasswordRule: Rule = (o, k, f) => {
  const v = o[k];
  // eslint-disable-next-line no-control-regex
  if (typeof v !== 'string' || v.length === 0 || v.length > 1024 || /[\u0000-\u001f\u007f]/.test(v)) {
    bad(f, `'${f}' must be 1 to 1024 characters without control characters`);
  }
  return v;
};
const trashIdRule: Rule = (o, k, f) => {
  const v = str(o, k, f).trim();
  if (!isValidTrashId(v)) bad(f, `'${f}' is not a valid trash id`);
  return v;
};
const ipOrCidrRule: Rule = (o, k, f) => {
  const v = normalize(str(o, k, f));
  if (!isValidIpOrCidr(v)) bad(f, `'${f}' must be an IP address or a network no wider than /16 (IPv4) or /32 (IPv6)`);
  return canonicalIpOrCidr(v);
};
function enumRule(values: readonly string[]): Rule {
  return (o, k, f) => {
    const v = o[k];
    if (typeof v !== 'string' || !values.includes(v)) bad(f, `'${f}' must be one of ${values.join(', ')}`);
    return v;
  };
}
const pageRule: Rule = (o, k, f) => {
  if (!isValidPage(o[k])) bad(f, `'${f}' must be a whole number from 1`);
  return o[k];
};
const pageSizeRule: Rule = (o, k, f) => {
  if (!isValidPageSize(o[k])) bad(f, `'${f}' must be a whole number from 1 to 200`);
  return o[k];
};
/** A whole number inside the contract's limits (fail2ban thresholds, since 1.2.0). */
function intRule(min: number, max: number, unit = ''): Rule {
  return (o, k, f) => {
    const v = o[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) bad(f, `'${f}' must be a whole number from ${min} to ${max}${unit}`);
    return v;
  };
}
/** Quota rule 1 (since 1.3.0): whole MiB, in bytes. */
const quotaRule: Rule = (o, k, f) => {
  const v = o[k];
  if (!isValidQuotaBytes(v)) {
    bad(f, `'${f}' must be a whole number of MiB in bytes, from ${LIMITS.QUOTA_MIN_BYTES} (10 MiB) to ${LIMITS.QUOTA_MAX_BYTES} (1 TiB)`);
  }
  return v;
};
/** null removes the mailbox's own quota. */
const quotaOrNullRule: Rule = (o, k, f) => (o[k] === null ? null : quotaRule(o, k, f));
/** Which actor must or must not send it is the handler's check (rule 2): it needs the actor. */
const budgetRule: Rule = (o, k, f) => {
  const v = o[k];
  if (!isValidBudgetBytes(v)) {
    bad(f, `'${f}' must be null or a whole number of MiB in bytes, from ${LIMITS.BUDGET_MIN_BYTES} (10 MiB) to ${LIMITS.BUDGET_MAX_BYTES} (1024 TiB)`);
  }
  return v;
};
const MIB = 1_048_576;
const quotaDetail = (v: unknown) => (v === null ? 'quota none' : `quota ${(v as number) / MIB} MiB`);

/**
 * The profile text exactly as given: no trimming, no normalizing (it is signed byte for
 * byte). Line ends and tabs are part of XML, so the control-character rule of `str` does
 * not apply; isSignableProfile is the whole rule.
 */
const profileRule: Rule = (o, k, f) => {
  const v = o[k];
  if (!isSignableProfile(v)) {
    bad(f, `'${f}' must be an Apple configuration profile: XML of at most ${LIMITS.PROFILE_MAX_BYTES} bytes with a plist and a PayloadType`);
  }
  return v;
};
const banFilterRule: Rule = (o, k) => {
  const v = o[k];
  if (!isPlainObject(v)) bad('filter', `'filter' must be an object`);
  onlyKeys(v, ['ip', 'login', 'domain', 'jail'], 'filter.');
  const out: Obj = {};
  if (v.ip !== undefined) {
    const ip = normalize(str(v, 'ip', 'filter.ip'));
    if (!isValidIpPrefix(ip)) bad('filter.ip', `'filter.ip' must be an IP address or its leading part`);
    out.ip = ip;
  }
  if (v.login !== undefined) {
    const login = normalize(str(v, 'login', 'filter.login'));
    if (!isValidLoginFilter(login)) bad('filter.login', `'filter.login' is not a valid login name`);
    out.login = login;
  }
  if (v.domain !== undefined) out.domain = domainRule(v, 'domain', 'filter.domain');
  if (v.jail !== undefined) {
    const jail = str(v, 'jail', 'filter.jail');
    if (!isValidJailName(jail)) bad('filter.jail', `'filter.jail' is not a valid jail name`);
    out.jail = jail;
  }
  return out;
};

/* ------------------------------------------------------------------ task specs */

interface Spec {
  required?: Record<string, Rule>;
  optional?: Record<string, Rule>;
  /** Cross-field checks after the single values passed. */
  refine?: (params: Obj) => void;
  target: (p: Obj) => ScopeTarget;
  trail: (p: Obj) => string | null;
  detail?: (p: Obj) => string;
}

const none = (): ScopeTarget => ({});
const s = (v: unknown): string => v as string;
const byAddress = { target: (p: Obj) => ({ address: s(p.address) }), trail: (p: Obj) => s(p.address) };
const byDomain = { target: (p: Obj) => ({ domain: s(p.domain) }), trail: (p: Obj) => s(p.domain) };
const byOptionalDomain = {
  target: (p: Obj) => (p.domain === undefined ? {} : { domain: s(p.domain) }),
  trail: (p: Obj) => (p.domain === undefined ? null : s(p.domain)),
};
const byAlias = { target: (p: Obj) => ({ alias: s(p.alias) }), trail: (p: Obj) => s(p.alias), detail: (p: Obj) => `target ${s(p.target)}` };
const noTarget = { target: none, trail: () => null };

const SPECS: Record<TaskName, Spec> = {
  'status.get': { ...noTarget },
  'domains.list': { ...noTarget },
  'mailboxes.list': { optional: { domain: domainRule }, ...byOptionalDomain },
  'mailbox.get': { required: { address: safeAddressRule }, ...byAddress },
  'mailbox.verifyPassword': { required: { address: safeAddressRule, password: currentPasswordRule }, ...byAddress },
  'mailbox.create': {
    required: { address: newAddressRule, password: newPasswordRule },
    optional: { quotaBytes: quotaRule, budgetBytes: budgetRule },
    ...byAddress,
    detail: (p) => (p.quotaBytes === undefined ? '' : quotaDetail(p.quotaBytes)),
  },
  'mailbox.setPassword': { required: { address: safeAddressRule, password: newPasswordRule }, ...byAddress },
  'mailbox.setQuota': {
    required: { address: safeAddressRule, quotaBytes: quotaOrNullRule },
    optional: { budgetBytes: budgetRule },
    ...byAddress,
    detail: (p) => quotaDetail(p.quotaBytes),
  },
  'mailbox.deactivate': { required: { address: safeAddressRule }, ...byAddress },
  'mailbox.reactivate': { required: { address: safeAddressRule }, ...byAddress },
  'mailbox.delete': { required: { address: safeAddressRule }, ...byAddress },
  'mailbox.restore': { required: { trashId: trashIdRule, password: newPasswordRule }, target: none, trail: (p) => s(p.trashId) },
  'trash.list': { optional: { domain: domainRule }, ...byOptionalDomain },
  'aliases.list': { optional: { domain: domainRule }, ...byOptionalDomain },
  'aliases.pointingTo': { required: { address: safeAddressRule }, ...byAddress },
  'alias.addTarget': { required: { alias: aliasSourceRule, target: safeAddressRule }, ...byAlias },
  'alias.removeTarget': { required: { alias: aliasSourceRule, target: safeAddressRule }, ...byAlias },
  'dkim.get': { required: { domain: domainRule }, ...byDomain },
  'dkim.createPending': { required: { domain: domainRule }, ...byDomain },
  'dkim.discardPending': { required: { domain: domainRule }, ...byDomain },
  'dkim.activatePending': { required: { domain: domainRule }, ...byDomain },
  'fail2ban.bans.list': { optional: { filter: banFilterRule, page: pageRule, pageSize: pageSizeRule }, ...noTarget },
  'fail2ban.ignores.list': { ...noTarget },
  'fail2ban.unban': {
    required: { mode: enumRule(['once', 'until_restart', 'permanent']), ip: ipOrCidrRule },
    refine: (p) => {
      if (p.mode !== 'permanent' && s(p.ip).includes('/')) bad('ip', `'ip' must be a single IP address for mode ${s(p.mode)}`);
    },
    target: none,
    trail: (p) => s(p.ip),
    detail: (p) => `mode ${s(p.mode)}`,
  },
  'fail2ban.ignore.remove': {
    required: { scope: enumRule(['runtime', 'permanent']), ip: ipOrCidrRule },
    target: none,
    trail: (p) => s(p.ip),
    detail: (p) => `scope ${s(p.scope)}`,
  },
  'fail2ban.settings.get': { ...noTarget },
  'fail2ban.settings.set': {
    required: {
      maxRetry: intRule(LIMITS.F2B_MAXRETRY_MIN, LIMITS.F2B_MAXRETRY_MAX),
      findTimeSeconds: intRule(LIMITS.F2B_FINDTIME_MIN_S, LIMITS.F2B_FINDTIME_MAX_S, ' seconds'),
      banTimeSeconds: intRule(LIMITS.F2B_BANTIME_MIN_S, LIMITS.F2B_BANTIME_MAX_S, ' seconds'),
    },
    // The contract's own rule decides; the single rules above only name the field.
    refine: (p) => {
      if (!isValidThresholds(p)) bad('params', `'params' must hold maxRetry, findTimeSeconds and banTimeSeconds inside the limits`);
    },
    ...noTarget,
    detail: (p) => `maxRetry ${String(p.maxRetry)}, findTime ${String(p.findTimeSeconds)} s, banTime ${String(p.banTimeSeconds)} s`,
  },
  'fail2ban.settings.reset': { ...noTarget },
  'profile.sign': { required: { profile: profileRule }, ...noTarget },
};

/* ------------------------------------------------------------------ actor */

const ACTOR_ID = /^[\x21-\x3f\x41-\x7e]{1,128}@[\x21-\x3f\x41-\x7e]{1,253}$/;

function optionalIp(a: Obj): string | undefined {
  if (a.ip === undefined) return undefined;
  const ip = normalize(str(a, 'ip', 'actor.ip'));
  if (!isValidIp(ip)) bad('actor.ip', `'actor.ip' must be an IP address`);
  return canonicalIp(ip);
}

function adminId(a: Obj): string {
  const id = normalize(str(a, 'id', 'actor.id'));
  if (!ACTOR_ID.test(id) || id.length > 254) bad('actor.id', `'actor.id' must be the admin's sign-in address`);
  return id;
}

export function parseActor(value: unknown): Actor {
  if (!isPlainObject(value)) bad('actor', `'actor' is required and must be an object`);
  const kind = value.kind;
  if (typeof kind !== 'string' || !(ACTOR_KINDS as readonly string[]).includes(kind)) bad('actor.kind', `'actor.kind' is not a known actor kind`);
  switch (kind) {
    case 'system': {
      onlyKeys(value, ['kind', 'id'], 'actor.');
      if (value.id !== 'portal') bad('actor.id', `'actor.id' of the system actor must be 'portal'`);
      return { kind: 'system', id: 'portal' };
    }
    case 'server_admin': {
      onlyKeys(value, ['kind', 'id', 'ip'], 'actor.');
      const ip = optionalIp(value);
      return ip === undefined ? { kind, id: adminId(value) } : { kind, id: adminId(value), ip };
    }
    case 'mailbox': {
      onlyKeys(value, ['kind', 'id', 'ip'], 'actor.');
      const id = normalize(str(value, 'id', 'actor.id'));
      if (!isSafeAddress(id)) bad('actor.id', `'actor.id' must be the mailbox address`);
      const ip = optionalIp(value);
      return ip === undefined ? { kind, id } : { kind, id, ip };
    }
    default: {
      onlyKeys(value, ['kind', 'id', 'domains', 'protectedAddresses', 'ip'], 'actor.');
      const id = adminId(value);
      const domains = value.domains;
      if (!Array.isArray(domains) || domains.length === 0 || domains.length > 10000) bad('actor.domains', `'actor.domains' must be a non-empty list of domains`);
      const normDomains = domains.map((d) => {
        const v = typeof d === 'string' ? normalize(d) : '';
        if (!isValidDomain(v)) bad('actor.domains', `'actor.domains' contains an invalid domain`);
        return v;
      });
      const prot = value.protectedAddresses;
      if (!Array.isArray(prot) || prot.length > 100000) bad('actor.protectedAddresses', `'actor.protectedAddresses' must be a list of addresses`);
      const normProt = prot.map((p) => {
        const v = typeof p === 'string' ? normalize(p) : '';
        if (!isSafeAddress(v)) bad('actor.protectedAddresses', `'actor.protectedAddresses' contains an invalid address`);
        return v;
      });
      const ip = optionalIp(value);
      const actor: Actor = { kind: 'domain_admin', id, domains: [...new Set(normDomains)], protectedAddresses: [...new Set(normProt)] };
      if (ip !== undefined) actor.ip = ip;
      return actor;
    }
  }
}

/* ------------------------------------------------------------------ request */

export function parseParams(name: TaskName, value: unknown): { params: Obj; target: ScopeTarget; trailTarget: string | null; trailDetail: string | null } {
  const spec = SPECS[name];
  const raw = value === undefined ? {} : value;
  if (!isPlainObject(raw)) bad('params', `'params' must be an object`);
  const required = spec.required ?? {};
  const optional = spec.optional ?? {};
  onlyKeys(raw, [...Object.keys(required), ...Object.keys(optional)]);
  const params: Obj = {};
  for (const [key, rule] of Object.entries(required)) {
    if (raw[key] === undefined) bad(key, `'${key}' is required`);
    params[key] = rule(raw, key, key);
  }
  for (const [key, rule] of Object.entries(optional)) {
    if (raw[key] !== undefined) params[key] = rule(raw, key, key);
  }
  spec.refine?.(params);
  const detail = spec.detail ? spec.detail(params) : '';
  return { params, target: spec.target(params), trailTarget: spec.trail(params), trailDetail: detail === '' ? null : detail };
}

export function parseRequest(name: TaskName, body: unknown): ParsedRequest {
  if (!isPlainObject(body)) bad('body', 'The request body must be a JSON object with actor and params');
  onlyKeys(body, ['actor', 'params']);
  const actor = parseActor(body.actor);
  return { actor, ...parseParams(name, body.params) };
}
