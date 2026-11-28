/**
 * dovecot-quotas.cf: `address:value`, one per line, read by the image at every account
 * regeneration (helpers/accounts.sh `_add_attribute_dovecot_quota`).
 *
 * Image finding F16 (docs/dms-notes.md): the image finds an account's line with
 * `grep -i "<account>:"` and takes the FIRST line that matches. The pattern is not
 * anchored, a dot in the address matches any character, case is ignored, and comment lines
 * are searched too. The value is the second field of that line split at ':' by bash `read`;
 * a line that does not split into exactly two fields gives no limit attribute at all.
 * So `ida@x` without a line of its own takes the limit of `frida@x`. planQuotaFile orders the
 * lines and adds a protective line where a mailbox would otherwise take over another's.
 *
 * Parsing keeps every line verbatim: serializeQuotaFile(parseQuotaFile(t)) === t.
 */
import { normalize } from '@mailadmin/contract';
import { TaskError } from '../http/errors.js';
import { isIgnorable, joinLines } from './accounts.js';

/**
 * One `address:value` line: exactly one ':', not blank, not a comment, and the image's lookup
 * for the address can hit it (parseQuotaLine).
 */
export interface QuotaLine {
  kind: 'quota';
  /** Lower case, without a BOM or blanks in front; the spelling as written stays in `raw`. */
  address: string;
  /** As written, without a trailing CR. */
  value: string;
  /** The line exactly as in the file (without '\n', with a '\r' if it had one). */
  raw: string;
}

/** Any other line: blank, comment, or not of the `address:value` shape. Kept as it is. */
export interface OtherQuotaLine {
  kind: 'other';
  raw: string;
}

export type QuotaFileLine = QuotaLine | OtherQuotaLine;

export interface QuotaFile {
  /** In file order, unknown lines included. */
  lines: QuotaFileLine[];
  endsWithNewline: boolean;
}

const MIB = 1024 * 1024;
const UNIT: Record<string, number> = { B: 1, k: 1024, M: MIB, G: 1024 * MIB, T: 1024 * 1024 * MIB };

export function isQuotaLine(line: QuotaFileLine): line is QuotaLine {
  return line.kind === 'quota';
}

function stripCr(raw: string): string {
  return raw.endsWith('\r') ? raw.slice(0, -1) : raw;
}

/** A UTF-8 BOM as the worker reads it (latin1: three characters) or decoded. */
const BOM = /^(?:\xef\xbb\xbf|\ufeff)/;

/**
 * The rule: a line is the quota line of address A only when the image's lookup for A
 * (`grep -i "A:"`, unanchored, F16) can hit it. The pattern ends in `A:`, so the name before
 * the colon must be A exactly, up to case: a blank (or anything else) between A and the
 * colon makes the line another line (`ida@x : 5G`, `ida@x :5G`). The pattern is not
 * anchored, so what stands in front of A does not stop the hit: blanks and a UTF-8 BOM there
 * are not part of the address (the raw line keeps them). A name with a blank inside is no
 * address. Every other line stays in the file as it is, and planQuotaFile still counts it
 * where a lookup can hit it.
 */
export function parseQuotaLine(raw: string): QuotaFileLine {
  const content = stripCr(raw).replace(BOM, '');
  if (isIgnorable(content)) return { kind: 'other', raw };
  const m = /^([^:]+):([^:]*)$/.exec(content);
  if (!m) return { kind: 'other', raw };
  const name = m[1]!.replace(/^\s+/, '');
  if (name === '' || /\s/.test(name)) return { kind: 'other', raw };
  return { kind: 'quota', address: normalize(name), value: m[2]!, raw };
}

export function parseQuotaFile(text: string): QuotaFile {
  if (text === '') return { lines: [], endsWithNewline: false };
  const endsWithNewline = text.endsWith('\n');
  const body = endsWithNewline ? text.slice(0, -1) : text;
  return { lines: body.split('\n').map(parseQuotaLine), endsWithNewline };
}

export function serializeQuotaFile(file: QuotaFile): string {
  return joinLines(file.lines, file.endsWithNewline);
}

/**
 * The forms the image's `setup quota set` accepts (`^([0-9]+(B|k|M|G|T)|0)$`, binary
 * units): '5120M' → 5368709120, '5G' → 5368709120, '10240k' → 10485760, '512B' → 512;
 * '0' (and any zero) → null, which Dovecot reads as "no limit"; anything else → undefined.
 */
export function quotaValueToBytes(value: string): number | null | undefined {
  if (value === '0') return null;
  const m = /^(\d+)([BkMGT])$/.exec(value);
  if (!m) return undefined;
  const bytes = Number(m[1]) * UNIT[m[2]!]!;
  if (!Number.isSafeInteger(bytes)) return undefined;
  return bytes === 0 ? null : bytes;
}

/**
 * What the worker writes: whole `M` (the image adds a tenth of the number as written as
 * grace, so `5G` would get none). null and 0 → '0' (no limit). A value that is not whole
 * MiB, which only a server default can be, is written exactly in `k` or `B`.
 */
export function bytesToQuotaValue(bytes: number | null): string {
  if (bytes === null || bytes === 0) return '0';
  if (bytes % MIB === 0) return `${bytes / MIB}M`;
  if (bytes % 1024 === 0) return `${bytes / 1024}k`;
  return `${bytes}B`;
}

/* ------------------------------------------------------------------ the image's lookup */

const patterns = new Map<string, RegExp>();

/**
 * `grep -i "<address>:"` as a regular expression: a dot is any character, everything else
 * is literal. That is exact for every address of the contract's shapes (letters, digits and
 * `._%+-`, where only the dot is special to grep); an address with other characters can only
 * come from a hand-edited accounts file, and the read-back after every write covers it.
 */
function patternFor(address: string): RegExp {
  let re = patterns.get(address);
  if (!re) {
    const source = [...address].map((c) => (c === '.' ? '.' : c.replace(/[\\^$*+?()[\]{}|/-]/g, '\\$&'))).join('') + ':';
    re = new RegExp(source, 'is');
    if (patterns.size > 50_000) patterns.clear();
    patterns.set(address, re);
  }
  return re;
}

function matches(address: string, line: QuotaFileLine): boolean {
  return patternFor(address).test(stripCr(line.raw));
}

/**
 * The line the image takes for an account (F16): the first line, in file order, that the
 * pattern `<address>:` matches anywhere, ignoring case, with every `.` of the address
 * standing for any character. Comment lines and lines of any other shape count too.
 */
export function imageQuotaLineFor(file: QuotaFile, address: string): QuotaFileLine | undefined {
  return file.lines.find((l) => matches(address, l));
}

/** bash `IFS=':' read -r -a`: split at every ':', a trailing ':' adds no empty field. */
function bashFields(content: string): string[] {
  const fields = content.split(':');
  if (fields.length > 1 && fields[fields.length - 1] === '') fields.pop();
  return fields;
}

/**
 * What the image writes as `userdb_quota_storage_size` for the account: the second field of
 * the line imageQuotaLineFor finds, when that line has exactly two fields; otherwise nothing
 * (the server's default then applies).
 */
export function imageQuotaValueFor(file: QuotaFile, address: string): string | undefined {
  const hit = imageQuotaLineFor(file, address);
  if (hit === undefined) return undefined;
  const fields = bashFields(stripCr(hit.raw));
  return fields.length === 2 ? fields[1] : undefined;
}

/* ------------------------------------------------------------------ the plan */

export interface QuotaPlanInput {
  current: QuotaFile;
  /** Every active mailbox (normalized). */
  active: readonly string[];
  /**
   * The quotas of their own that should hold after the change: address → bytes. Active and
   * deactivated mailboxes. For an address the call does not change (see `changed`), a line
   * already in the file stays as written; `own` is only used to write a line that is missing.
   */
  own: ReadonlyMap<string, number>;
  /** The server's default: bytes, or null for no limit. */
  defaultBytes: number | null;
  /**
   * Addresses whose first line in the file the worker wrote only for protection (from its
   * state file, and only while that line still holds the value the worker wrote).
   */
  protective: ReadonlySet<string>;
  /**
   * Addresses whose quota this call sets or removes. Their line follows `own` exactly: the
   * first line is rewritten in place in whole `M`, every further line of the address goes;
   * without an entry in `own` all its lines go. A line of any other address that is not
   * protective (written by hand, or by an earlier call) is that address's own quota and is
   * kept with its value untouched.
   */
  changed?: ReadonlySet<string>;
}

export interface QuotaPlan {
  file: QuotaFile;
  /** The protective lines the new file holds (their addresses). */
  protective: Set<string>;
}

interface Slot {
  line: QuotaFileLine;
  /** The active mailbox whose intended line this is (own or protective); null for any other line. */
  owner: string | null;
}

function lineOf(address: string, value: string): QuotaLine {
  return { kind: 'quota', address, value, raw: `${address}:${value}` };
}

/**
 * Sort key that is a linear extension of "the pattern of a matches the line of b": a's line
 * must come first. That is only possible when a is shorter than b, or as long and with more
 * dots (a dot of a stands where b has another character).
 */
function byKey(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  const da = a.split('.').length;
  const db = b.split('.').length;
  if (da !== db) return db - da;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Max-heap of slot indices (the latest available line first). */
class MaxHeap {
  private items: number[] = [];
  get size(): number {
    return this.items.length;
  }
  push(v: number): void {
    const a = this.items;
    a.push(v);
    for (let i = a.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if (a[p]! >= a[i]!) break;
      [a[p], a[i]] = [a[i]!, a[p]!];
      i = p;
    }
  }
  pop(): number {
    const a = this.items;
    const top = a[0]!;
    const last = a.pop()!;
    if (a.length > 0) {
      a[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l]! > a[m]!) m = l;
        if (r < a.length && a[r]! > a[m]!) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i]!, a[m]!];
        i = m;
      }
    }
    return top;
  }
}

/**
 * The quota file after the change, such that for every address in `active` the image's
 * lookup (imageQuotaLineFor) finds
 * - the address's own line, when it has a quota of its own (with exactly the value of `own`
 *   when the call changes it, else the value as written), or
 * - nothing, or a protective line of that very address carrying bytesToQuotaValue(defaultBytes).
 *
 * Lines stay where they are unless that needs them moved: a line an active mailbox depends
 * on moves up to just before the first line its pattern would otherwise hit; nothing else
 * moves. New lines go to the end, shortest first. A protective line is written only where
 * some other line matches the mailbox's pattern, and dropped when that is no longer so.
 * Planning again on the result changes nothing.
 */
export function planQuotaFile(input: QuotaPlanInput): QuotaPlan {
  const { current, own, defaultBytes, protective } = input;
  const changed = input.changed ?? new Set<string>();
  const active = new Set(input.active);
  const protValue = bytesToQuotaValue(defaultBytes);

  // 1. The lines of the file as they stay (or are rewritten in place).
  const firstOf = new Map<string, number>();
  current.lines.forEach((l, i) => {
    if (isQuotaLine(l) && !firstOf.has(l.address)) firstOf.set(l.address, i);
  });
  /** Position in `current` → what becomes of it. */
  const kept: Array<{ index: number; slot: Slot }> = [];
  const hasOwnLine = new Set<string>();
  const protCandidates = new Map<string, number>();
  current.lines.forEach((l, i) => {
    if (!isQuotaLine(l)) {
      kept.push({ index: i, slot: { line: l, owner: null } });
      return;
    }
    const a = l.address;
    const first = firstOf.get(a) === i;
    if (changed.has(a)) {
      if (first && own.has(a)) {
        kept.push({ index: i, slot: { line: lineOf(a, bytesToQuotaValue(own.get(a)!)), owner: active.has(a) ? a : null } });
        hasOwnLine.add(a);
      }
      return; // every other line of a changed address goes
    }
    if (!first) {
      kept.push({ index: i, slot: { line: l, owner: null } }); // a duplicate the image never takes for a
      return;
    }
    if (protective.has(a) && !own.has(a)) {
      protCandidates.set(a, i); // decided below
      return;
    }
    kept.push({ index: i, slot: { line: l, owner: active.has(a) ? a : null } });
    hasOwnLine.add(a);
  });

  // 2. Own quotas without a line yet.
  const fresh: Slot[] = [];
  for (const a of [...own.keys()].sort(byKey)) {
    if (!hasOwnLine.has(a)) {
      fresh.push({ line: lineOf(a, bytesToQuotaValue(own.get(a)!)), owner: active.has(a) ? a : null });
      hasOwnLine.add(a);
    }
  }

  // 3. Which active mailboxes without a quota of their own need a protective line: those
  //    whose pattern matches some line that stays. Protective lines of others need not be
  //    looked at: if a's pattern matches p's line, it matches the end of p (a quota line has
  //    its only ':' right after the address), so it matches every line p's pattern matches,
  //    and a is in the set already when p is.
  const base = [...kept.map((k) => k.slot.line), ...fresh.map((f) => f.line)];
  const needed = new Set([...active].filter((a) => !hasOwnLine.has(a) && base.some((l) => matches(a, l))));
  for (const [a, i] of protCandidates) {
    if (needed.has(a)) kept.push({ index: i, slot: { line: lineOf(a, protValue), owner: a } });
  }
  kept.sort((x, y) => x.index - y.index);
  for (const a of [...needed].sort(byKey)) {
    if (!protCandidates.has(a)) fresh.push({ line: lineOf(a, protValue), owner: a });
  }
  fresh.sort((x, y) => byKey((x.line as QuotaLine).address, (y.line as QuotaLine).address));

  // 4. Order: the intended line of every active mailbox before every other line its pattern
  //    matches. A stable topological sort taken from the end, so a line that has to go
  //    earlier moves up to just before the first line it must precede, and the relative
  //    order of everything else stays.
  const slots: Slot[] = [...kept.map((k) => k.slot), ...fresh];
  const before: number[][] = slots.map(() => []); // before[x]: slots that must precede x
  const after = slots.map(() => 0); //              how many slots x must precede that are not placed yet
  slots.forEach((s, i) => {
    if (s.owner === null) return;
    slots.forEach((t, j) => {
      if (j !== i && matches(s.owner!, t.line)) {
        before[j]!.push(i);
        after[i]!++;
      }
    });
  });
  const heap = new MaxHeap();
  slots.forEach((_, i) => {
    if (after[i] === 0) heap.push(i);
  });
  const order: number[] = [];
  while (heap.size > 0) {
    const x = heap.pop();
    order.push(x);
    for (const p of before[x]!) {
      if (--after[p]! === 0) heap.push(p);
    }
  }
  // byKey's argument assumes every line starts with its address. A hand line with something
  // in front of it (` x@d:1G`, a BOM) can be hit by a pattern that byKey ranks after it, and
  // then two lines may each need to come first: no order exists.
  if (order.length !== slots.length) {
    throw new TaskError(
      'COMMAND_FAILED',
      `The quota file cannot be ordered so that every mailbox gets its intended limit (${slots.length - order.length} lines involved); nothing was changed`,
      { applied: 'no' },
    );
  }
  const lines = order.reverse().map((i) => slots[i]!.line);

  const unchanged = lines.length === current.lines.length && lines.every((l, i) => l.raw === current.lines[i]!.raw);
  return {
    file: unchanged ? current : { lines, endsWithNewline: lines.length > 0 },
    protective: needed,
  };
}
