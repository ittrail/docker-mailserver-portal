import { t, type Lang } from './index.js';

/* Times are shown in the zone of TIME_ZONE (config.timeZone), with the zone named. */

const locale = (lang: Lang): string => (lang === 'de' ? 'de-AT' : 'en-GB');

export function formatDateTime(lang: Lang, d: Date | string, timeZone: string): string {
  const date = typeof d === 'string' ? new Date(d) : d;
  return new Intl.DateTimeFormat(locale(lang), {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(date);
}

/** ["SPF", "DMARC"] → "SPF und DMARC" / "SPF and DMARC". */
export function formatList(lang: Lang, items: string[]): string {
  return new Intl.ListFormat(locale(lang), { style: 'long', type: 'conjunction' }).format(items);
}

export function formatDate(lang: Lang, d: Date | string, timeZone: string): string {
  const date = typeof d === 'string' ? new Date(d) : d;
  return new Intl.DateTimeFormat(locale(lang), { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** 1234567 → "1,2 MB" / "1.2 MB" (powers of 1024, labelled as people expect). */
export function formatBytes(lang: Lang, bytes: number | null): string {
  if (bytes === null) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  const n = new Intl.NumberFormat(locale(lang), { maximumFractionDigits: u === 0 ? 0 : 1 }).format(v);
  return `${n} ${units[u]}`;
}

export function formatNumber(lang: Lang, n: number): string {
  return new Intl.NumberFormat(locale(lang)).format(n);
}

/** 604800 → "7 Tage" / "7 days": the largest unit that divides evenly (a part minute rounds up). */
export function formatDuration(lang: Lang, seconds: number): string {
  for (const [unit, size] of [['days', 86_400], ['hours', 3600]] as const) {
    if (seconds > 0 && seconds % size === 0) return t(lang, `f2b.duration.${unit}`, { n: formatNumber(lang, seconds / size) });
  }
  return t(lang, 'f2b.duration.minutes', { n: formatNumber(lang, Math.ceil(seconds / 60)) });
}

/** fail2ban thresholds in one line: "6 Treffer, Zeitraum 7 Tage, Sperrdauer 7 Tage". */
export function formatThresholds(lang: Lang, v: { maxRetry: number; findTimeSeconds: number; banTimeSeconds: number }): string {
  return t(lang, 'f2b.triple', {
    hits: t(lang, 'f2b.hits', { n: formatNumber(lang, v.maxRetry) }),
    find: formatDuration(lang, v.findTimeSeconds),
    ban: formatDuration(lang, v.banTimeSeconds),
  });
}

/** Whether `yyyy-mm-dd` names a real calendar day. */
export function isCalendarDay(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.toISOString().slice(0, 10) === value;
}

/** The instant a calendar day (`yyyy-mm-dd`) begins in `timeZone`. */
export function startOfDayInZone(day: string, timeZone: string): Date {
  const [y, m, d] = day.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const offset = (t: number): number => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - t;
  };
  let t = wall - offset(wall);
  t = wall - offset(t);
  return new Date(t);
}
