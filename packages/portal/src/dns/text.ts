import { t, type Lang } from '../i18n/index.js';
import { formatList } from '../i18n/format.js';
import type { DnsProblem } from './check.js';

/** Reasons that mean "there is no such record" (rather than a wrong one). */
const MISSING = new Set(['mx_none', 'spf_none', 'dkim_none', 'dkim_no_key', 'dmarc_none']);

/**
 * The failed checks in plain words, for the badge of a domain: "DKIM fehlt",
 * "SPF und DMARC fehlen", "MX: keine Antwort", "SPF prüfen"; groups joined with " · ",
 * the worst first. '' when nothing failed.
 */
export function problemText(lang: Lang, problems: DnsProblem[]): string {
  const red = problems.filter((p) => p.level === 'red');
  const groups: Array<{ list: DnsProblem[]; key: string }> = [
    { list: red.filter((p) => MISSING.has(p.reason)), key: 'dns.problem.missing' },
    { list: red.filter((p) => !MISSING.has(p.reason) && p.reason !== 'no_answer'), key: 'dns.problem.wrong' },
    { list: red.filter((p) => p.reason === 'no_answer'), key: 'dns.problem.noanswer' },
    { list: problems.filter((p) => p.level === 'yellow'), key: 'dns.problem.check' },
  ];
  return groups
    .filter((g) => g.list.length > 0)
    .map((g) => t(lang, g.key, { checks: formatList(lang, g.list.map((p) => t(lang, `dns.check.${p.check}`))), n: g.list.length }))
    .join(' · ');
}
