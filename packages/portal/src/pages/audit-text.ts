/**
 * The Protokoll in plain words: a readable name for each action code,
 * and the recorded detail as labelled parts ("Grund: gibt es schon"). The codes in the
 * database stay as they are. What this cannot read it does not guess: it answers null,
 * and the page shows the raw text instead.
 */
import { hasKey, instanceVars, t, type InstanceNames, type Lang } from '../i18n/index.js';
import { formatBytes, formatNumber, formatThresholds } from '../i18n/format.js';
import { isAuditAction, type AuditAction } from '../db/audit.js';
import { MAIL_KINDS } from '../mail/outbox.js';
import type { MailErrorClass } from '../mail/mailer.js';

export interface AuditPart {
  label: string;
  value: string;
  /** An address, selector or other code-like value: shown in the monospace font. */
  mono: boolean;
}

/** The readable name of an action, or null for a code this portal does not write. */
export function auditActionName(lang: Lang, code: string): string | null {
  return isAuditAction(code) ? t(lang, `audit.action.${code}`) : null;
}

type Label =
  | 'reason'
  | 'invite'
  | 'forwards_to'
  | 'selector'
  | 'result'
  | 'dns'
  | 'limit'
  | 'mode'
  | 'jails'
  | 'ignore'
  | 'first_password'
  | 'link'
  | 'recovery'
  | 'trash_id'
  | 'mailbox'
  | 'incoming'
  | 'mail'
  | 'to'
  | 'attempts'
  | 'error'
  | 'queue'
  | 'before'
  | 'after'
  | 'requested'
  | 'way'
  | 'password'
  | 'links_revoked'
  | 'sessions_ended'
  | 'recovery_removed';

const part = (lang: Lang, label: Label, value: string, mono = false): AuditPart => ({ label: t(lang, `audit.detail.${label}`), value, mono });

/** A value shown as recorded: an address, a masked address, a selector, a trash id. */
const TOKEN = /^[^\s{}<>"'`\u0000-\u001f]{1,254}$/u;

type Describe = (lang: Lang, detail: string) => AuditPart[] | null;

/** A value from a closed set, named by `${prefix}.${value}`. */
const oneOf =
  (label: Label, prefix: string, values: readonly string[]): Describe =>
  (lang, detail) =>
    values.includes(detail) ? [part(lang, label, t(lang, `${prefix}.${detail}`))] : null;

/** A value shown as it is. */
const asIs =
  (label: Label): Describe =>
  (lang, detail) =>
    TOKEN.test(detail) ? [part(lang, label, detail, true)] : null;

/** A comma-separated list of values shown as they are. */
const listOf =
  (label: Label): Describe =>
  (lang, detail) => {
    const items = detail.split(',');
    return items.every((i) => TOKEN.test(i)) ? [part(lang, label, items.join(', '), true)] : null;
  };

const UNBAN = /^(once|until_restart|permanent):(-|[A-Za-z0-9_.-]{1,64}(?:,[A-Za-z0-9_.-]{1,64}){0,31})$/;

/** fail2ban: `mode:jail,jail` or `mode:-` when it was not banned anywhere. */
const unban: Describe = (lang, detail) => {
  const m = UNBAN.exec(detail);
  if (!m) return null;
  const jails = m[2] === '-' ? part(lang, 'jails', t(lang, 'audit.value.jails.none')) : part(lang, 'jails', m[2]!.split(',').join(', '), true);
  return [part(lang, 'mode', t(lang, `audit.value.unban.${m[1]}`)), jails];
};

const THRESHOLDS = /^(\d{1,3})\/(\d{1,8})\/(\d{1,8})>(\d{1,3})\/(\d{1,8})\/(\d{1,8})$/;

/** fail2ban thresholds: `old>new`, each `maxRetry/findTime/banTime` in seconds. */
const thresholds: Describe = (lang, detail) => {
  const m = THRESHOLDS.exec(detail);
  if (!m) return null;
  const v = (i: number) => ({ maxRetry: Number(m[i]), findTimeSeconds: Number(m[i + 1]), banTimeSeconds: Number(m[i + 2]) });
  return [part(lang, 'before', formatThresholds(lang, v(1))), part(lang, 'after', formatThresholds(lang, v(4)))];
};

const T = String.raw`(\d{1,3})\/(\d{1,8})\/(\d{1,8})`;
const THRESHOLDS_FAILED = new RegExp(`^([A-Z_]{1,64}):(?:-|${T})>${T}$`);

/**
 * fail2ban thresholds that the worker did not confirm: `CODE:old>requested`,
 * `old` being `-` when it was not read. The reason, the values before, the requested ones.
 */
const thresholdsFailed = (lang: Lang, action: AuditAction, detail: string, names: InstanceNames): AuditPart[] | null => {
  const m = THRESHOLDS_FAILED.exec(detail);
  if (!m) return null;
  const reason = reasonText(lang, action, m[1]!, names);
  if (reason === null) return null;
  const v = (i: number) => ({ maxRetry: Number(m[i]), findTimeSeconds: Number(m[i + 1]), banTimeSeconds: Number(m[i + 2]) });
  return [
    part(lang, 'reason', reason),
    ...(m[2] === undefined ? [] : [part(lang, 'before', formatThresholds(lang, v(2)))]),
    part(lang, 'requested', formatThresholds(lang, v(5))),
  ];
};

/** domain.limit: `none` or the number. */
const limit: Describe = (lang, detail) => {
  if (detail === 'none') return [part(lang, 'limit', t(lang, 'audit.value.limit.none'))];
  if (!/^\d{1,6}$/.test(detail)) return null;
  return [part(lang, 'limit', t(lang, 'audit.value.limit.n', { n: formatNumber(lang, Number(detail)) }))];
};

const LIMIT = String.raw`(none|\d{1,16})`;
const LIMITS_CHANGE = new RegExp(`^${LIMIT}>${LIMIT}$`);
const LIMITS_FAILED = new RegExp(`^([A-Z_]{1,64}):(?:-|${LIMIT})>${LIMIT}$`);

/** A limit as recorded: bytes, or `none` for no limit. */
const limitText = (lang: Lang, v: string, none = 'audit.value.quota.none'): string => (v === 'none' ? t(lang, none) : formatBytes(lang, Number(v)));

/**
 * mailbox.quota_set and quota_remove, domain.budget_set (since 0.3.0): `before>after`, each
 * bytes or `none`; `none` reads as `noneKey`.
 */
const limitsOf =
  (noneKey: string): Describe =>
  (lang, detail) => {
    const m = LIMITS_CHANGE.exec(detail);
    if (!m) return null;
    return [part(lang, 'before', limitText(lang, m[1]!, noneKey)), part(lang, 'after', limitText(lang, m[2]!, noneKey))];
  };
const limits = limitsOf('audit.value.quota.none');

/** A quota change that may have been written: `CODE:before>requested`, before `-` when not read. */
const limitsFailed = (lang: Lang, action: AuditAction, detail: string, names: InstanceNames): AuditPart[] | null => {
  const m = LIMITS_FAILED.exec(detail);
  if (!m) return null;
  const reason = reasonText(lang, action, m[1]!, names);
  if (reason === null) return null;
  return [part(lang, 'reason', reason), ...(m[2] === undefined ? [] : [part(lang, 'before', limitText(lang, m[2]))]), part(lang, 'requested', limitText(lang, m[3]!))];
};

/** admin.signin (since 0.3.0): the way it took, the service named by SIGNIN_NAME. */
function signinWay(lang: Lang, detail: string, names: InstanceNames): AuditPart[] | null {
  if (detail !== 'service' && detail !== 'mailbox') return null;
  return [part(lang, 'way', t(lang, `audit.value.way.${detail}`, instanceVars(lang, names)))];
}

/**
 * admin.signin refused or failed on the mailbox-password way (since 0.3.0):
 * `mailbox:<reason>`, the reason a code of the check or a worker code.
 */
function mailboxSigninFailed(lang: Lang, detail: string, names: InstanceNames): AuditPart[] | null {
  const m = /^mailbox:([A-Za-z0-9_]{1,64})$/.exec(detail);
  if (!m) return null;
  const reason = reasonText(lang, 'admin.signin', m[1]!, names);
  return reason === null ? null : [part(lang, 'way', t(lang, 'audit.value.way.mailbox')), part(lang, 'reason', reason)];
}

const CLEANUP = /^links=(\d{1,6}),sessions=(\d{1,6}),recovery=([01])$/;

/** admin.bootstrap_cleanup (since 0.3.0): what the start removed for one bootstrap address. */
const cleanup: Describe = (lang, detail) => {
  const m = CLEANUP.exec(detail);
  if (!m) return null;
  return [
    part(lang, 'links_revoked', formatNumber(lang, Number(m[1]))),
    part(lang, 'sessions_ended', formatNumber(lang, Number(m[2]))),
    part(lang, 'recovery_removed', t(lang, m[3] === '1' ? 'audit.value.yes' : 'audit.value.no')),
  ];
};

/** What a successful action recorded, by action. Not listed: it records nothing on success. */
const SUCCESS: Partial<Record<AuditAction, Describe>> = {
  'admin.server_add': oneOf('invite', 'audit.value', ['invited', 'not_invited']),
  'admin.domain_add': oneOf('invite', 'audit.value', ['invited', 'not_invited']),
  'admin.mailbox_signin_grant': oneOf('password', 'audit.value.grant', ['new_password', 'keep_password']),
  'admin.mailbox_signin_revoke': oneOf('reason', 'audit.reason.admin.mailbox_signin_revoke', ['manual', 'role_added', 'role_removed']),
  'admin.bootstrap_cleanup': cleanup,
  'alias.add_target': asIs('forwards_to'),
  'alias.remove_target': asIs('forwards_to'),
  'dkim.create_pending': asIs('selector'),
  'dkim.switch': oneOf('result', 'audit.value', ['switched']),
  'domain.add': asIs('selector'),
  'domain.limit': limit,
  'domain.budget_set': limitsOf('audit.value.budget.none'),
  'fail2ban.unban': unban,
  'fail2ban.ignore_add': unban,
  'fail2ban.ignore_remove': oneOf('ignore', 'audit.value.ignore', ['runtime', 'permanent']),
  'fail2ban.thresholds_set': thresholds,
  'fail2ban.thresholds_reset': thresholds,
  'mailbox.create': oneOf('first_password', 'audit.value.first_password', ['link', 'password']),
  'mailbox.link_create': oneOf('link', 'audit.value.link', ['sent', 'shown']),
  'mailbox.recovery_set': asIs('recovery'),
  'mailbox.delete': asIs('trash_id'),
  'mailbox.restore': asIs('mailbox'),
  'mailbox.make_sendonly': listOf('incoming'),
  'mailbox.quota_set': limits,
  'mailbox.quota_remove': limits,
  'mailbox.reset_request': oneOf('result', 'audit.value.reset', ['sent']),
  'mailbox.password_reset': oneOf('link', 'audit.value.link_kind', ['reset', 'admin_set']),
  'mailbox.recovery_propose': asIs('recovery'),
  'mailbox.recovery_confirm': asIs('recovery'),
};

const MAIL_ERRORS = ['timeout', 'connection', 'smtp-4xx', 'smtp-5xx'] as const satisfies readonly MailErrorClass[];
const MAIL_FAILED_DETAIL = /^kind=([a-z_]{1,32}) to=(\S{1,254}) attempts=(\d{1,4}) error=([a-z0-9-]{1,16})( queue=full)?$/;

/** mail.failed: `kind=… to=… attempts=… error=…[ queue=full]`. */
const mailFailed: Describe = (lang, detail) => {
  const m = MAIL_FAILED_DETAIL.exec(detail);
  if (!m || !(MAIL_KINDS as readonly string[]).includes(m[1]!) || !(MAIL_ERRORS as readonly string[]).includes(m[4]!) || !TOKEN.test(m[2]!)) return null;
  return [
    part(lang, 'mail', t(lang, `audit.value.mail.${m[1]}`)),
    part(lang, 'to', m[2]!, true),
    part(lang, 'attempts', formatNumber(lang, Number(m[3]))),
    part(lang, 'error', t(lang, `audit.value.mailerror.${m[4]}`)),
    ...(m[5] ? [part(lang, 'queue', t(lang, 'audit.value.queue.full'))] : []),
  ];
};

/** dkim.switch refused because the new key's record is not right: `dns_not_green:<reason>`. */
const dnsNotGreen: Describe = (lang, detail) => {
  const m = /^dns_not_green:([a-z_]{1,32})$/.exec(detail);
  if (!m || !hasKey(`dns.reason.${m[1]}`)) return null;
  return [part(lang, 'reason', t(lang, 'audit.reason.dkim.switch.dns_not_green')), part(lang, 'dns', t(lang, `dns.reason.${m[1]}`))];
};

/**
 * Why an action was refused or failed: the action's own text for the code if it has one
 * (domain.limit's `limit` is a bad value, mailbox.create's the limit reached), else the
 * code's text (worker codes, form checks), an HTTP status, or for a sign-in the sign-in
 * service's code.
 */
function reasonText(lang: Lang, action: AuditAction, code: string, names: InstanceNames): string | null {
  if (!/^[A-Za-z0-9_]{1,64}$/.test(code)) return null;
  const vars = instanceVars(lang, names);
  const own = `audit.reason.${action}.${code}`;
  if (hasKey(own)) return t(lang, own, vars);
  const generic = `audit.reason.${code}`;
  if (hasKey(generic)) return t(lang, generic, vars);
  if (/^\d{3}$/.test(code)) return t(lang, 'audit.reason_http', { status: code });
  if (action === 'admin.signin') return t(lang, 'audit.reason_signin', { ...vars, code });
  return null;
}

/**
 * The recorded detail of an entry as labelled parts; [] when nothing was recorded; null
 * when it cannot be read (an older code, an unexpected value): show the raw text then.
 * Never throws. `names` fills {signin} in the reasons of a failed sign-in.
 */
export function describeAudit(
  lang: Lang,
  row: { action: string; outcome: string; detail: string | null },
  names: InstanceNames = { operatorName: '', signinName: null },
): AuditPart[] | null {
  const detail = row.detail ?? '';
  if (detail === '') return [];
  if (!isAuditAction(row.action)) return null;
  const action = row.action;
  try {
    if (action === 'mail.failed') return mailFailed(lang, detail);
    if (action === 'dkim.switch' && detail.startsWith('dns_not_green:')) return dnsNotGreen(lang, detail);
    if (action === 'admin.signin' && row.outcome === 'ok') return signinWay(lang, detail, names);
    if (action === 'admin.signin' && detail.startsWith('mailbox:')) return mailboxSigninFailed(lang, detail, names);
    if (row.outcome === 'ok') return SUCCESS[action]?.(lang, detail) ?? null;
    if ((action === 'fail2ban.thresholds_set' || action === 'fail2ban.thresholds_reset') && detail.includes(':')) return thresholdsFailed(lang, action, detail, names);
    if ((action === 'mailbox.quota_set' || action === 'mailbox.quota_remove') && detail.includes(':')) return limitsFailed(lang, action, detail, names);
    const reason = reasonText(lang, action, detail, names);
    return reason === null ? null : [part(lang, 'reason', reason)];
  } catch {
    return null;
  }
}
