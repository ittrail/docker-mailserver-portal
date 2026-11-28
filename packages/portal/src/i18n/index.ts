import type { Request } from 'express';
import { de, type MessageKey } from './de.js';
import { en } from './en.js';

export type Lang = 'de' | 'en';
export const LANGS: readonly Lang[] = ['de', 'en'];
export type { MessageKey };

const DICTS: Record<Lang, Record<string, string>> = { de, en };

export function isLang(value: unknown): value is Lang {
  return value === 'de' || value === 'en';
}

export function hasKey(key: string): key is MessageKey {
  return Object.prototype.hasOwnProperty.call(de, key);
}

export function dictionaryKeys(lang: Lang): string[] {
  return Object.keys(DICTS[lang]);
}

const PLURAL_RULES: Record<Lang, Intl.PluralRules> = { de: new Intl.PluralRules('de'), en: new Intl.PluralRules('en') };

/**
 * The count a value stands for: a number as it is; a string (a number already formatted
 * for the page, such as "1.234") by its digits; NaN when it has none (a dash for unknown).
 */
function countOf(value: string | number): number {
  if (typeof value === 'number') return value;
  const digits = value.replace(/\D/g, '');
  return digits === '' ? Number.NaN : Number(digits);
}

/** `one` or `other` for `count` in `lang`. German and English need only these two. */
export function plural(lang: Lang, count: string | number, one: string, other: string): string {
  const n = countOf(count);
  return Number.isFinite(n) && PLURAL_RULES[lang].select(n) === 'one' ? one : other;
}

/**
 * The text for `key` in `lang`, with `{name}` placeholders filled from `vars`.
 * `{name|one|other}` is the form for the count in `vars[name]` (one: "1 Postfach",
 * other: "0 Postfächer", "2 Postfächer"); `#` in a form is that count as given.
 * A missing key is a bug: it throws, except in production, where the key itself
 * is shown rather than failing the page.
 */
export function t(lang: Lang, key: string, vars?: Record<string, string | number>): string {
  const text = DICTS[lang][key];
  if (text === undefined) {
    if (process.env.NODE_ENV === 'production') return key;
    throw new Error(`i18n: no text for key ${JSON.stringify(key)} in ${lang}`);
  }
  if (!vars) return text;
  return text
    .replace(/\{(\w+)\|([^{}|]*)\|([^{}|]*)\}/g, (whole, name: string, one: string, other: string) =>
      name in vars ? plural(lang, vars[name]!, one, other).replace(/#/g, String(vars[name])) : whole,
    )
    .replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole));
}

/** The names an instance sets for its texts (OPERATOR_NAME, SIGNIN_NAME). */
export interface InstanceNames {
  operatorName: string;
  signinName: string | null;
}

/**
 * The placeholders every text may use: `{operator}` (only in keys ending in `.operator`,
 * which are used only when an operator is set) and `{signin}` (SIGNIN_NAME, else the
 * language's default).
 */
export function instanceVars(lang: Lang, names: InstanceNames): { operator: string; signin: string } {
  return { operator: names.operatorName, signin: names.signinName ?? t(lang, 'signin.default_name') };
}

/** `key.operator` with the operator's name when one is set, else `key`. */
export function withOperator(lang: Lang, names: InstanceNames, key: string, vars: Record<string, string | number> = {}): string {
  return t(lang, names.operatorName ? `${key}.operator` : key, { ...instanceVars(lang, names), ...vars });
}

/** „Example Hosting Mail-Verwaltung“, or „Mail-Verwaltung“ without an operator. */
export function appTitle(lang: Lang, names: InstanceNames): string {
  return withOperator(lang, names, 'app.title');
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name && !(name in out)) {
      try {
        out[name] = decodeURIComponent(value);
      } catch {
        out[name] = value;
      }
    }
  }
  return out;
}

/** Cookie `lang`, else the first supported language of `Accept-Language` by weight, else German. */
export function pickLanguage(req: Pick<Request, 'headers'>): Lang {
  const cookie = parseCookies(req.headers.cookie).lang;
  if (isLang(cookie)) return cookie;
  const header = req.headers['accept-language'];
  if (typeof header === 'string' && header) {
    const ranked = header
      .split(',')
      .map((part, index) => {
        const [tag = '', ...params] = part.trim().split(';');
        const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
        const weight = q ? Number(q.slice(2)) : 1;
        return { tag: tag.trim().toLowerCase(), weight: Number.isFinite(weight) ? weight : 0, index };
      })
      .filter((e) => e.weight > 0)
      .sort((a, b) => b.weight - a.weight || a.index - b.index);
    for (const entry of ranked) {
      const primary = entry.tag.split('-')[0];
      if (isLang(primary)) return primary;
    }
  }
  return 'de';
}
