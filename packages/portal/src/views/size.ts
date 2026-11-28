/**
 * Sizes of quotas and budgets: typed as a number and a unit, counted
 * as the mailserver counts (1 GB = 1024 MB, whole MB), shown as the other sizes are.
 */
import { LIMITS } from '@mailadmin/contract';
import { t, type Lang } from '../i18n/index.js';
import { formatBytes } from '../i18n/format.js';
import { html, type SafeHtml } from './html.js';

const MiB = 1024 * 1024;
const MB_PER: Record<SizeUnit, bigint> = { MB: 1n, GB: 1024n };

export type SizeUnit = 'MB' | 'GB';
export const SIZE_UNITS: readonly SizeUnit[] = ['MB', 'GB'];

export function isSizeUnit(value: string): value is SizeUnit {
  return (SIZE_UNITS as readonly string[]).includes(value);
}

export type SizeReason = 'empty' | 'not_a_number' | 'ambiguous' | 'not_whole_mb' | 'too_small' | 'too_large';

/** Digits, then at most one decimal separator (a dot or a comma) with digits after it. No sign, no exponent, no grouping. */
const NUMBER = /^([0-9]+)(?:[.,]([0-9]+))?$/;

/**
 * '5' + 'GB' → 5368709120; '5,5' and '5.5' + 'GB' → 5905580032; '512' + 'MB' → 536870912.
 * The quota's limits unless others are given (a budget's). Exact: the number is taken apart
 * as text, so `0,1` GB is refused as not whole MB rather than rounded. `50.000` and `1,024`
 * are refused as ambiguous (a group of thousands or a fraction?).
 */
export function parseSize(
  text: string,
  unit: SizeUnit,
  limits: { minBytes: number; maxBytes: number } = { minBytes: LIMITS.QUOTA_MIN_BYTES, maxBytes: LIMITS.QUOTA_MAX_BYTES },
): { ok: true; bytes: number } | { ok: false; reason: SizeReason } {
  const s = text.trim();
  if (s === '') return { ok: false, reason: 'empty' };
  const m = NUMBER.exec(s);
  if (!m) return { ok: false, reason: 'not_a_number' };
  const whole = BigInt(m[1]!);
  const fraction = m[2] ?? '';
  // "50.000" is fifty thousand to many and fifty to others; a separator with
  // exactly three digits after it is refused, unless the whole part is 0 (0,125 groups nothing)
  if (fraction.length === 3 && whole !== 0n) return { ok: false, reason: 'ambiguous' };
  const scale = 10n ** BigInt(fraction.length);
  // MB = (whole + fraction / scale) * factor, exact when the numerator divides by scale
  const numerator = (whole * scale + BigInt(fraction === '' ? '0' : fraction)) * MB_PER[unit];
  if (numerator % scale !== 0n) return { ok: false, reason: 'not_whole_mb' };
  const mb = numerator / scale;
  if (mb * BigInt(MiB) < BigInt(limits.minBytes)) return { ok: false, reason: 'too_small' };
  if (mb * BigInt(MiB) > BigInt(limits.maxBytes)) return { ok: false, reason: 'too_large' };
  return { ok: true, bytes: Number(mb) * MiB };
}

/** The largest unit that shows the value without a fraction: 5368709120 → { text: '5', unit: 'GB' }; 536870912 → { text: '512', unit: 'MB' }. */
export function sizeForInput(bytes: number): { text: string; unit: SizeUnit } {
  if (bytes > 0 && bytes % (1024 * MiB) === 0) return { text: String(bytes / (1024 * MiB)), unit: 'GB' };
  return { text: String(Math.ceil(bytes / MiB)), unit: 'MB' };
}

/** "3,2 von 5 GB": the usage in the limit's unit when it shows in the same one, else "200 MB von 5 GB". */
export function usageText(lang: Lang, usedBytes: number | null, limitBytes: number): string {
  const limit = formatBytes(lang, limitBytes);
  const used = formatBytes(lang, usedBytes);
  const unit = limit.slice(limit.lastIndexOf(' '));
  const sameUnit = usedBytes !== null && used.endsWith(unit);
  return t(lang, 'quota.usage', { used: sameUnit ? used.slice(0, -unit.length) : used, limit });
}

export type UsageLevel = 'ok' | 'nearly_full' | 'full';

/** Nearly full from 90 % of the limit, full from 100 % (spec); null without a limit or a usage. */
export function usageLevel(usedBytes: number | null, limitBytes: number | null): UsageLevel | null {
  if (usedBytes === null || limitBytes === null || limitBytes <= 0) return null;
  if (usedBytes >= limitBytes) return 'full';
  return usedBytes * 10 >= limitBytes * 9 ? 'nearly_full' : 'ok';
}

/** The badge for a nearly full or full mailbox; nothing below 90 %. */
export function usageBadge(lang: Lang, level: UsageLevel | null, suffix: string): SafeHtml {
  if (level === 'full') return html`<span class="badge badge-red" data-testid="badge-full${suffix}">${t(lang, 'quota.full')}</span>`;
  if (level === 'nearly_full') return html`<span class="badge badge-yellow" data-testid="badge-nearly-full${suffix}">${t(lang, 'quota.nearly_full')}</span>`;
  return html``;
}

/** A bar for the usage of a limit: a native meter, so it needs no inline style. */
export function usageMeter(usedBytes: number, limitBytes: number, testid: string, label: string): SafeHtml {
  return html`<meter class="usage-meter" min="0" max="${limitBytes}" value="${Math.min(usedBytes, limitBytes)}" low="${Math.floor(limitBytes * 0.9)}" high="${Math.floor(limitBytes * 0.9)}" optimum="0" aria-label="${label}" data-testid="${testid}"></meter>`;
}

/**
 * A size field with its unit. `id` names the input (the select is `${id}-unit`); the form
 * fields are `size` and `unit`.
 */
export function sizeField(opts: {
  lang: Lang;
  id: string;
  testid: string;
  label: string;
  value: { text: string; unit: SizeUnit | string };
  required?: boolean;
  invalid?: 'size' | 'unit' | null;
  describedBy?: string;
}): SafeHtml {
  const unit = isSizeUnit(opts.value.unit) ? opts.value.unit : 'GB';
  return html`<div class="field">
  <label for="${opts.id}">${opts.label}</label>
  <div class="size-input">
    <input type="text" id="${opts.id}" name="size" inputmode="decimal" maxlength="24" autocomplete="off" spellcheck="false" value="${opts.value.text}" ${opts.required ? 'required' : ''} aria-invalid="${opts.invalid === 'size' ? 'true' : 'false'}" aria-describedby="${opts.describedBy ?? ''}" data-testid="${opts.testid}">
    <select id="${opts.id}-unit" name="unit" aria-label="${t(opts.lang, 'quota.unit')}" aria-invalid="${opts.invalid === 'unit' ? 'true' : 'false'}" data-testid="${opts.testid.replace(/-size$/, '-unit')}">
      ${SIZE_UNITS.map((u) => html`<option value="${u}" ${u === unit ? 'selected' : ''}>${u}</option>`)}
    </select>
  </div>
</div>`;
}
