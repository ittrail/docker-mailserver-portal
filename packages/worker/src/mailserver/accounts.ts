/**
 * postfix-accounts.cf (and the worker's own deactivated.cf, same format):
 * `address|hash[|extra fields]`, one per line. Parsing keeps every line verbatim, so
 * serialize(parse(text)) === text for any input; changes touch only the intended line.
 * A changed file always ends with a newline (docs/dms-notes.md F2/F9), so a
 * file read without one gets it on the worker's first change.
 */
import { normalize } from '@mailadmin/contract';

export interface AccountLine {
  /** Normalized (trimmed, lower case). The raw spelling stays in `raw`. */
  address: string;
  /** Everything after the first '|', without a trailing CR. */
  rest: string;
  /** The line exactly as in the file (without the '\n', with a '\r' if it had one). */
  raw: string;
}

export type Line = AccountLine | { raw: string };

export interface AccountsFile {
  lines: Line[];
  endsWithNewline: boolean;
}

export function isAccount(line: Line): line is AccountLine {
  return 'address' in line;
}

function splitLines(text: string): { lines: string[]; endsWithNewline: boolean } {
  if (text === '') return { lines: [], endsWithNewline: false };
  const endsWithNewline = text.endsWith('\n');
  const body = endsWithNewline ? text.slice(0, -1) : text;
  return { lines: body.split('\n'), endsWithNewline };
}

export function joinLines(lines: readonly { raw: string }[], endsWithNewline: boolean): string {
  if (lines.length === 0) return '';
  return lines.map((l) => l.raw).join('\n') + (endsWithNewline ? '\n' : '');
}

function stripCr(raw: string): string {
  return raw.endsWith('\r') ? raw.slice(0, -1) : raw;
}

/** The image skips blank lines and lines starting with '#' (helpers/utils.sh). */
export function isIgnorable(content: string): boolean {
  const t = content.trim();
  return t === '' || t.startsWith('#');
}

export function parseAccountLine(raw: string): Line {
  const content = stripCr(raw);
  if (isIgnorable(content)) return { raw };
  const bar = content.indexOf('|');
  if (bar < 0) return { raw };
  return { address: normalize(content.slice(0, bar)), rest: content.slice(bar + 1), raw };
}

export function parseAccounts(text: string): AccountsFile {
  const { lines, endsWithNewline } = splitLines(text);
  return { lines: lines.map(parseAccountLine), endsWithNewline };
}

export function serializeAccounts(file: AccountsFile): string {
  return joinLines(file.lines, file.endsWithNewline);
}

export function accounts(file: AccountsFile): AccountLine[] {
  return file.lines.filter(isAccount);
}

export function findAccount(file: AccountsFile, address: string): AccountLine | undefined {
  return accounts(file).find((a) => a.address === address);
}

/** The stored hash: the second field. Never leaves the worker. */
export function hashOf(line: AccountLine): string {
  const bar = line.rest.indexOf('|');
  return bar < 0 ? line.rest : line.rest.slice(0, bar);
}

/** '\r' when the file uses CRLF line endings, else ''. */
export function eolOf(file: { lines: readonly { raw: string }[] }): '' | '\r' {
  return file.lines.some((l) => l.raw.endsWith('\r')) ? '\r' : '';
}

/** Replaces only the hash of that one line; the raw address spelling, extra fields and CR stay. */
export function withHash(file: AccountsFile, address: string, hash: string): AccountsFile {
  let found = false;
  const lines = file.lines.map((line) => {
    if (found || !isAccount(line) || line.address !== address) return line;
    found = true;
    const cr = line.raw.endsWith('\r') ? '\r' : '';
    const content = stripCr(line.raw);
    const rawAddress = content.slice(0, content.indexOf('|'));
    const bar = line.rest.indexOf('|');
    const extra = bar < 0 ? '' : line.rest.slice(bar);
    return parseAccountLine(`${rawAddress}|${hash}${extra}${cr}`);
  });
  if (!found) throw new Error('withHash: no such account');
  return { lines, endsWithNewline: true };
}

/** Appends one line (given without line ending), in the file's line-ending style. */
export function withAppended(file: AccountsFile, content: string): AccountsFile {
  const raw = content + eolOf(file);
  return { lines: [...file.lines, parseAccountLine(raw)], endsWithNewline: true };
}

/** Removes the account's line (the first one with that address) and returns it verbatim. */
export function without(file: AccountsFile, address: string): { file: AccountsFile; removed: AccountLine } {
  const index = file.lines.findIndex((l) => isAccount(l) && l.address === address);
  if (index < 0) throw new Error('without: no such account');
  const removed = file.lines[index] as AccountLine;
  const lines = file.lines.filter((_, i) => i !== index);
  return { file: { lines, endsWithNewline: lines.length > 0 }, removed };
}

/** The line content without its CR, for moving a line verbatim to another file. */
export function contentOf(line: { raw: string }): string {
  return stripCr(line.raw);
}
