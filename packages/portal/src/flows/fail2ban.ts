/**
 * Fail2ban: the ban list with its filters, unbanning in three modes, and
 * the exceptions. Every input is checked here before the worker sees it.
 */
import { isIP } from 'node:net';
import {
  isValidDomain,
  isValidIp,
  isValidIpOrCidr,
  isValidIpPrefix,
  isValidJailName,
  isValidLoginFilter,
  isValidThresholds,
  LIMITS,
  normalize,
  type BanFilter,
  type BanPage,
  type Fail2banSettings,
  type Fail2banThresholds,
  type IgnoreList,
  type UnbanMode,
} from '@mailadmin/contract';
import { ignoreNotes, removeIgnoreNote, setIgnoreNote, type IgnoreNote } from '../db/fail2ban-notes.js';
import { audited, FlowError, type AdminWho, type FlowDeps } from './common.js';
import type { AuditAction } from '../db/audit.js';

export const BAN_PAGE_SIZE = 50;
export const NOTE_MAX = 500;

export interface BanQuery extends BanFilter {
  page: number;
}

const FILTERS: Array<{ key: keyof BanFilter; valid: (v: string) => boolean }> = [
  { key: 'ip', valid: isValidIpPrefix },
  { key: 'login', valid: isValidLoginFilter },
  { key: 'domain', valid: isValidDomain },
  { key: 'jail', valid: isValidJailName },
];

/** The filters of the query string, normalized; `errors` names the ones that are not valid. */
export function parseBanQuery(raw: Record<string, string | undefined>): { query: BanQuery; errors: Array<keyof BanFilter> } {
  const query: BanQuery = { page: 1 };
  const errors: Array<keyof BanFilter> = [];
  for (const { key, valid } of FILTERS) {
    const v = normalize(raw[key] ?? '');
    if (v === '') continue;
    if (valid(v)) query[key] = v;
    else errors.push(key);
  }
  const page = raw.page ?? '';
  if (/^\d{1,6}$/.test(page) && Number(page) >= 1) query.page = Number(page);
  return { query, errors };
}

/** `?ip=…&login=…&domain=…&jail=…&page=n` with the filters that are set; page only above 1. */
export function banQueryString(q: BanFilter, page?: number): string {
  const p = new URLSearchParams();
  for (const { key } of FILTERS) if (q[key]) p.set(key, q[key]!);
  if (page !== undefined && page > 1) p.set('page', String(page));
  const s = p.toString();
  return s ? `?${s}` : '';
}

export async function listBans(d: FlowDeps, who: AdminWho, q: BanQuery): Promise<BanPage> {
  const filter: BanFilter = {};
  for (const { key } of FILTERS) if (q[key]) filter[key] = q[key];
  return d.worker.call('fail2ban.bans.list', who.actor, { filter, page: q.page, pageSize: BAN_PAGE_SIZE }, who.reqId);
}

function cleanNote(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

/** The widest networks a permanent exception may be. */
function tooWide(value: string): boolean {
  const [ip, prefix] = value.split('/');
  if (prefix === undefined || !/^\d{1,3}$/.test(prefix) || !isValidIp(ip ?? '')) return false;
  const min = isIP(ip!) === 4 ? LIMITS.CIDR_MIN_PREFIX_V4 : LIMITS.CIDR_MIN_PREFIX_V6;
  return Number(prefix) < min;
}

function checkTarget(value: string, mode: UnbanMode): void {
  if (mode === 'permanent') {
    if (tooWide(value)) throw new FlowError(400, 'too_wide', 'ip');
    if (!isValidIpOrCidr(value)) throw new FlowError(400, 'ip', 'ip');
  } else if (!isValidIp(value)) throw new FlowError(400, 'ip', 'ip');
}

export async function unban(d: FlowDeps, who: AdminWho, rawIp: string, mode: UnbanMode, rawNote: string): Promise<{ unbannedFrom: string[] }> {
  return unbanAs(d, who, 'fail2ban.unban', rawIp, mode, rawNote);
}

async function unbanAs(d: FlowDeps, who: AdminWho, action: Extract<AuditAction, 'fail2ban.unban' | 'fail2ban.ignore_add'>, rawIp: string, mode: UnbanMode, rawNote: string): Promise<{ unbannedFrom: string[] }> {
  const ip = normalize(rawIp);
  const note = cleanNote(rawNote);
  return audited(
    d,
    who,
    action,
    ip,
    async () => {
      if (!['once', 'until_restart', 'permanent'].includes(mode)) throw new FlowError(400, 'mode', 'mode');
      checkTarget(ip, mode);
      if (mode === 'permanent' && note === '') throw new FlowError(400, 'note', 'note');
      if (note.length > NOTE_MAX) throw new FlowError(400, 'note_long', 'note');
      const r = await d.worker.call('fail2ban.unban', who.actor, { ip, mode }, who.reqId);
      if (mode === 'permanent') setIgnoreNote(d.db, ip, note, who.email, who.now);
      return r;
    },
    { detail: (r) => `${mode}:${r.unbannedFrom.join(',') || '-'}` },
  );
}

/** A permanent exception entered by hand: an IP or a network, with a note. */
export async function addPermanentIgnore(d: FlowDeps, who: AdminWho, rawIp: string, note: string): Promise<void> {
  await unbanAs(d, who, 'fail2ban.ignore_add', rawIp, 'permanent', note);
}

export async function removeIgnore(d: FlowDeps, who: AdminWho, rawIp: string, scope: 'runtime' | 'permanent'): Promise<void> {
  const ip = normalize(rawIp);
  await audited(
    d,
    who,
    'fail2ban.ignore_remove',
    ip,
    async () => {
      if (scope !== 'runtime' && scope !== 'permanent') throw new FlowError(400, 'scope', 'scope');
      if (!isValidIpOrCidr(ip) && !tooWide(ip)) throw new FlowError(400, 'ip', 'ip');
      await d.worker.call('fail2ban.ignore.remove', who.actor, { ip, scope }, who.reqId);
      if (scope === 'permanent') removeIgnoreNote(d.db, ip);
    },
    { detail: () => scope },
  );
}

export interface IgnoresView {
  runtime: IgnoreList['runtime'];
  permanent: Array<{ ip: string; note: IgnoreNote | null }>;
}

export async function ignoresView(d: FlowDeps, who: AdminWho): Promise<IgnoresView> {
  const list = await d.worker.call('fail2ban.ignores.list', who.actor, {}, who.reqId);
  const notes = ignoreNotes(d.db);
  return { runtime: list.runtime, permanent: list.permanent.map((ip) => ({ ip, note: notes.get(ip) ?? null })) };
}

/* ------------------------------------------------------------------ thresholds */

export type DurationUnit = 'minutes' | 'hours' | 'days';
export const DURATION_UNITS: readonly DurationUnit[] = ['minutes', 'hours', 'days'];
const UNIT_SECONDS: Record<DurationUnit, number> = { minutes: 60, hours: 3600, days: 86_400 };

/** A duration in the largest unit that divides it evenly; a part minute rounds up. */
export function durationParts(seconds: number): { amount: number; unit: DurationUnit } {
  for (const unit of ['days', 'hours'] as const) {
    if (seconds > 0 && seconds % UNIT_SECONDS[unit] === 0) return { amount: seconds / UNIT_SECONDS[unit], unit };
  }
  return { amount: Math.ceil(seconds / 60), unit: 'minutes' };
}

export type ThresholdField = 'maxRetry' | 'findTime' | 'banTime';
export interface ThresholdForm {
  maxRetry: string;
  findTime: string;
  findUnit: string;
  banTime: string;
  banUnit: string;
}

function isUnit(v: string): v is DurationUnit {
  return (DURATION_UNITS as readonly string[]).includes(v);
}

function seconds(amount: string, unit: string): number | null {
  const a = amount.trim();
  if (!/^\d{1,7}$/.test(a) || !isUnit(unit)) return null;
  return Number(a) * UNIT_SECONDS[unit];
}

const within = (v: number | null, min: number, max: number): v is number => v !== null && v >= min && v <= max;

/** The form's values as thresholds within the contract's limits, or the fields that are not. */
export function parseThresholds(f: ThresholdForm): { ok: true; value: Fail2banThresholds } | { ok: false; fields: ThresholdField[] } {
  const maxRetry = /^\d{1,3}$/.test(f.maxRetry.trim()) ? Number(f.maxRetry.trim()) : null;
  const findTimeSeconds = seconds(f.findTime, f.findUnit);
  const banTimeSeconds = seconds(f.banTime, f.banUnit);
  const fields: ThresholdField[] = [];
  if (!within(maxRetry, LIMITS.F2B_MAXRETRY_MIN, LIMITS.F2B_MAXRETRY_MAX)) fields.push('maxRetry');
  if (!within(findTimeSeconds, LIMITS.F2B_FINDTIME_MIN_S, LIMITS.F2B_FINDTIME_MAX_S)) fields.push('findTime');
  if (!within(banTimeSeconds, LIMITS.F2B_BANTIME_MIN_S, LIMITS.F2B_BANTIME_MAX_S)) fields.push('banTime');
  if (fields.length) return { ok: false, fields };
  const value = { maxRetry: maxRetry!, findTimeSeconds: findTimeSeconds!, banTimeSeconds: banTimeSeconds! };
  return isValidThresholds(value) ? { ok: true, value } : { ok: false, fields: ['maxRetry', 'findTime', 'banTime'] };
}

const triple = (v: Fail2banThresholds) => `${v.maxRetry}/${v.findTimeSeconds}/${v.banTimeSeconds}`;

/** What the audit log records for a change: `old>new`, each `maxRetry/findTime/banTime` in seconds. */
export function thresholdsDetail(before: Fail2banThresholds, after: Fail2banThresholds): string {
  return `${triple(before)}>${triple(after)}`;
}

/**
 * What the audit log records for a save that failed in the worker: the code, the
 * values in force before when they were read (`-` when not), and the requested ones:
 * `CODE:old>requested`. On WORKER_UNREACHABLE or COMMAND_FAILED the change may have been
 * written, so the entry must say what it would have been. Null without requested values.
 */
export function thresholdsFailureDetail(code: string, before: Fail2banThresholds | null, requested: Fail2banThresholds | null): string | null {
  if (requested === null) return null;
  return `${code}:${before ? triple(before) : '-'}>${triple(requested)}`;
}

export async function getThresholds(d: FlowDeps, who: AdminWho): Promise<Fail2banSettings> {
  return d.worker.call('fail2ban.settings.get', who.actor, {}, who.reqId);
}

/**
 * Set the common thresholds. The values in force before come from the worker, so the
 * audit entry names both. Bad input is refused before the worker sees anything; the
 * FlowError's `field` lists the fields, comma-separated.
 */
export async function saveThresholds(d: FlowDeps, who: AdminWho, form: ThresholdForm): Promise<Fail2banSettings> {
  const known: { before: Fail2banThresholds | null; requested: Fail2banThresholds | null } = { before: null, requested: null };
  const r = await audited(
    d,
    who,
    'fail2ban.thresholds_set',
    'fail2ban',
    async () => {
      const parsed = parseThresholds(form);
      if (!parsed.ok) throw new FlowError(400, 'thresholds', parsed.fields.join(','));
      known.requested = parsed.value;
      const before = await getThresholds(d, who);
      known.before = before.common;
      const after = await d.worker.call('fail2ban.settings.set', who.actor, parsed.value, who.reqId);
      return { before, after };
    },
    {
      detail: (x) => thresholdsDetail(x.before.common, x.after.common),
      failureDetail: (code) => thresholdsFailureDetail(code, known.before, known.requested),
    },
  );
  return r.after;
}

/** Back to the image's values. */
export async function resetThresholds(d: FlowDeps, who: AdminWho): Promise<Fail2banSettings> {
  const known: { before: Fail2banThresholds | null; requested: Fail2banThresholds | null } = { before: null, requested: null };
  const r = await audited(
    d,
    who,
    'fail2ban.thresholds_reset',
    'fail2ban',
    async () => {
      const before = await getThresholds(d, who);
      // a reset asks for the image's values
      known.before = before.common;
      known.requested = before.image;
      const after = await d.worker.call('fail2ban.settings.reset', who.actor, {}, who.reqId);
      return { before, after };
    },
    {
      detail: (x) => thresholdsDetail(x.before.common, x.after.common),
      failureDetail: (code) => thresholdsFailureDetail(code, known.before, known.requested),
    },
  );
  return r.after;
}
