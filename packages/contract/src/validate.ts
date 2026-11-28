import { isIP } from 'node:net';
import type { Fail2banThresholds } from './tasks.js';

/**
 * Input rules both sides apply. The portal validates to give a good error message; the
 * worker validates because nothing reaches a command line unchecked.
 */
export const LIMITS = {
  PASSWORD_MIN: 12,
  PASSWORD_MAX: 128,
  LOCAL_PART_MAX: 64,
  DOMAIN_MAX: 253,
  ADDRESS_MAX: 254,
  PAGE_SIZE_DEFAULT: 50,
  PAGE_SIZE_MAX: 200,
  /** A permanent fail2ban exception may not be wider than this. */
  CIDR_MIN_PREFIX_V4: 16,
  CIDR_MIN_PREFIX_V6: 32,
  SELECTOR_MAX: 32,
  /** fail2ban thresholds an admin may set (since 1.2.0). Durations in seconds. */
  F2B_MAXRETRY_MIN: 2,
  F2B_MAXRETRY_MAX: 100,
  F2B_FINDTIME_MIN_S: 600,
  F2B_FINDTIME_MAX_S: 2_592_000,
  F2B_BANTIME_MIN_S: 600,
  F2B_BANTIME_MAX_S: 31_536_000,
  /** An Apple profile handed in for signing, in UTF-8 bytes (since 1.2.0). */
  PROFILE_MAX_BYTES: 32_768,
  /** Quota of a mailbox (since 1.3.0): whole MiB, from 10 MiB to 1 TiB. */
  QUOTA_STEP_BYTES: 1_048_576,
  QUOTA_MIN_BYTES: 10_485_760,
  QUOTA_MAX_BYTES: 1_099_511_627_776,
  /** Storage budget of a domain (since 1.3.0): whole MiB, from 10 MiB to 1024 TiB. */
  BUDGET_MIN_BYTES: 10_485_760,
  BUDGET_MAX_BYTES: 1_125_899_906_842_624,
} as const;

const DOMAIN_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Local part of an address that already exists or is only a forwarding target. */
const SAFE_LOCAL = /^[a-z0-9._%+-]{1,64}$/;
/** Local part the portal lets people create: starts and ends with a letter or digit. */
const NEW_LOCAL = /^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?$/;
const SELECTOR = /^[a-z0-9]{1,32}$/;
const TRASH_ID = /^[a-z0-9][a-z0-9-]{7,63}$/;

/** Trim and lower-case. Addresses and domains are compared in this form everywhere. */
export function normalize(value: string): string {
  return value.trim().toLowerCase();
}

/** A lower-case DNS name with at least two labels (`example.com`, `test.local`, `a.b.example.at`). */
export function isValidDomain(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > LIMITS.DOMAIN_MAX) return false;
  const labels = value.split('.');
  if (labels.length < 2) return false;
  return labels.every((label) => DOMAIN_LABEL.test(label));
}

function splitAddress(value: string): { local: string; domain: string } | null {
  if (typeof value !== 'string' || value.length > LIMITS.ADDRESS_MAX) return null;
  const at = value.indexOf('@');
  if (at < 0 || at !== value.lastIndexOf('@')) return null;
  return { local: value.slice(0, at), domain: value.slice(at + 1) };
}

/**
 * A lower-case address that is safe to pass on: used for existing mailboxes, existing
 * aliases and forwarding targets (which may be external).
 */
export function isSafeAddress(value: string): boolean {
  const parts = splitAddress(value);
  if (!parts) return false;
  if (!SAFE_LOCAL.test(parts.local)) return false;
  if (parts.local.startsWith('.') || parts.local.endsWith('.') || parts.local.includes('..')) return false;
  return isValidDomain(parts.domain);
}

/** The stricter rule for a mailbox or alias address somebody creates through the portal. */
export function isNewAddress(value: string): boolean {
  const parts = splitAddress(value);
  if (!parts) return false;
  if (!NEW_LOCAL.test(parts.local) || parts.local.includes('..')) return false;
  return isValidDomain(parts.domain);
}

/** `@domain` */
export function isCatchAll(value: string): boolean {
  return typeof value === 'string' && value.startsWith('@') && isValidDomain(value.slice(1));
}

/** What may stand on the left of an alias: an address or a catch-all. */
export function isAliasSource(value: string): boolean {
  return isCatchAll(value) || isSafeAddress(value);
}

/** The domain of an address or a catch-all. Empty string when there is none. */
export function domainOf(value: string): string {
  if (typeof value !== 'string') return '';
  const at = value.lastIndexOf('@');
  return at < 0 ? '' : value.slice(at + 1);
}

/**
 * The shape every mailbox password has: 12 to 128 printable ASCII characters, no space
 * at either end. The portal adds its own policy on top (not the address, not a common
 * password); the worker enforces only this.
 */
export function isValidPasswordShape(value: string): boolean {
  if (typeof value !== 'string') return false;
  if (value.length < LIMITS.PASSWORD_MIN || value.length > LIMITS.PASSWORD_MAX) return false;
  if (!/^[\x20-\x7e]+$/.test(value)) return false;
  return !value.startsWith(' ') && !value.endsWith(' ');
}

export function isValidSelector(value: string): boolean {
  return typeof value === 'string' && SELECTOR.test(value);
}

export function isValidTrashId(value: string): boolean {
  return typeof value === 'string' && TRASH_ID.test(value);
}

/** A single IPv4 or IPv6 address in plain notation (no zone id, no brackets). */
export function isValidIp(value: string): boolean {
  return typeof value === 'string' && value.length <= 45 && !value.includes('%') && isIP(value) !== 0;
}

/**
 * A single address, or a network that is no wider than /16 (IPv4) or /32 (IPv6).
 * Used for permanent fail2ban exceptions.
 */
export function isValidIpOrCidr(value: string): boolean {
  if (typeof value !== 'string') return false;
  const slash = value.indexOf('/');
  if (slash < 0) return isValidIp(value);
  const ip = value.slice(0, slash);
  const prefixText = value.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText) || !isValidIp(ip)) return false;
  const prefix = Number(prefixText);
  if (isIP(ip) === 4) return prefix >= LIMITS.CIDR_MIN_PREFIX_V4 && prefix <= 32;
  return prefix >= LIMITS.CIDR_MIN_PREFIX_V6 && prefix <= 128;
}

/** The leading part of an IP for the ban filter: digits, hex digits, dots and colons. */
export function isValidIpPrefix(value: string): boolean {
  return typeof value === 'string' && value.length >= 1 && value.length <= 45 && /^[0-9a-f.:]+$/i.test(value);
}

/** A login name somebody tried, as the ban filter accepts it. */
export function isValidLoginFilter(value: string): boolean {
  return typeof value === 'string' && value.length >= 1 && value.length <= LIMITS.ADDRESS_MAX && /^[a-z0-9._%+@-]+$/.test(value);
}

export function isValidJailName(value: string): boolean {
  return typeof value === 'string' && /^[a-z0-9_-]{1,32}$/.test(value);
}

export function isValidPage(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100000;
}

export function isValidPageSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= LIMITS.PAGE_SIZE_MAX;
}

function isIntBetween(value: unknown, min: number, max: number): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** The three fail2ban thresholds as whole numbers inside the limits. Further keys are ignored. */
export function isValidThresholds(value: unknown): value is Fail2banThresholds {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    isIntBetween(v.maxRetry, LIMITS.F2B_MAXRETRY_MIN, LIMITS.F2B_MAXRETRY_MAX) &&
    isIntBetween(v.findTimeSeconds, LIMITS.F2B_FINDTIME_MIN_S, LIMITS.F2B_FINDTIME_MAX_S) &&
    isIntBetween(v.banTimeSeconds, LIMITS.F2B_BANTIME_MIN_S, LIMITS.F2B_BANTIME_MAX_S)
  );
}

function isWholeMiBBetween(value: unknown, min: number, max: number): value is number {
  return isIntBetween(value, min, max) && (value as number) % LIMITS.QUOTA_STEP_BYTES === 0;
}

/** A mailbox quota in bytes: a whole number of MiB inside the limits (since 1.3.0). */
export function isValidQuotaBytes(value: unknown): value is number {
  return isWholeMiBBetween(value, LIMITS.QUOTA_MIN_BYTES, LIMITS.QUOTA_MAX_BYTES);
}

/** A domain's storage budget in bytes, or null for "no budget" (since 1.3.0). */
export function isValidBudgetBytes(value: unknown): value is number | null {
  return value === null || isWholeMiBBetween(value, LIMITS.BUDGET_MIN_BYTES, LIMITS.BUDGET_MAX_BYTES);
}

/**
 * What the worker signs as an Apple configuration profile: XML text of at most
 * PROFILE_MAX_BYTES (UTF-8) that begins with the XML declaration, holds a property list
 * with a `PayloadType` key and contains no NUL character. A shape check, not a parser:
 * it keeps the task from signing arbitrary data.
 */
export function isSignableProfile(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (Buffer.byteLength(value, 'utf8') > LIMITS.PROFILE_MAX_BYTES) return false;
  if (!value.startsWith('<?xml') || value.includes('\u0000')) return false;
  return value.includes('<plist') && value.includes('<key>PayloadType</key>');
}
