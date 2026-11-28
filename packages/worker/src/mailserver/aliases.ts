/**
 * postfix-virtual.cf: `alias target[,target…]`. Parsed verbatim like the accounts file;
 * a change rewrites only the alias line it concerns and keeps its separators.
 */
import { domainOf, isCatchAll, normalize, type AliasInfo } from '@mailadmin/contract';
import { contentOf, isIgnorable, joinLines, type AccountsFile } from './accounts.js';

export interface AliasLine {
  /** Normalized alias source: `local@domain`, `@domain`, or (rarely) a bare local part. */
  alias: string;
  /** Normalized targets, in file order. */
  targets: string[];
  raw: string;
}

export type VLine = AliasLine | { raw: string };

export interface VirtualFile {
  lines: VLine[];
  endsWithNewline: boolean;
}

export function isAliasLine(line: VLine): line is AliasLine {
  return 'alias' in line;
}

interface Parts {
  /** The alias token as written plus the whitespace after it. */
  head: string;
  alias: string;
  /** The targets part as written (without CR). */
  tail: string;
  cr: string;
}

function split(raw: string): Parts | null {
  const cr = raw.endsWith('\r') ? '\r' : '';
  const content = cr ? raw.slice(0, -1) : raw;
  if (isIgnorable(content)) return null;
  const m = /^(\s*(\S+)\s+)(.*)$/.exec(content);
  if (!m) return null;
  return { head: m[1]!, alias: m[2]!, tail: m[3]!, cr };
}

function targetTokens(tail: string): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = [];
  for (const m of tail.matchAll(/[^,\s]+/g)) out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  return out;
}

export function parseVirtualLine(raw: string): VLine {
  const parts = split(raw);
  if (!parts) return { raw };
  const targets = targetTokens(parts.tail).map((t) => normalize(t.text));
  if (targets.length === 0) return { raw };
  return { alias: normalize(parts.alias), targets, raw };
}

export function parseVirtual(text: string): VirtualFile {
  if (text === '') return { lines: [], endsWithNewline: false };
  const endsWithNewline = text.endsWith('\n');
  const body = endsWithNewline ? text.slice(0, -1) : text;
  return { lines: body.split('\n').map(parseVirtualLine), endsWithNewline };
}

export function serializeVirtual(file: VirtualFile): string {
  return joinLines(file.lines, file.endsWithNewline);
}

export function aliasLines(file: VirtualFile): AliasLine[] {
  return file.lines.filter(isAliasLine);
}

export function findAlias(file: VirtualFile, alias: string): AliasLine | undefined {
  return aliasLines(file).find((a) => a.alias === alias);
}

/** Appends `,target` to an existing alias line; nothing else on it changes. */
export function lineWithTargetAdded(line: AliasLine, target: string): AliasLine {
  const cr = line.raw.endsWith('\r') ? '\r' : '';
  const content = cr ? line.raw.slice(0, -1) : line.raw;
  return parseVirtualLine(`${content.replace(/\s+$/, '')},${target}${cr}`) as AliasLine;
}

/** Removes one target with one adjacent separator; null when it was the last target. */
export function lineWithTargetRemoved(line: AliasLine, target: string): AliasLine | null {
  const parts = split(line.raw)!;
  const tokens = targetTokens(parts.tail);
  const index = tokens.findIndex((t) => normalize(t.text) === target);
  if (index < 0) throw new Error('lineWithTargetRemoved: no such target');
  if (tokens.length === 1) return null;
  let tail: string;
  if (index < tokens.length - 1) {
    tail = parts.tail.slice(0, tokens[index]!.start) + parts.tail.slice(tokens[index + 1]!.start);
  } else {
    tail = parts.tail.slice(0, tokens[index - 1]!.end) + parts.tail.slice(tokens[index]!.end);
  }
  return parseVirtualLine(`${parts.head}${tail}${parts.cr}`) as AliasLine;
}

/** Replaces (or, with null, removes) the first line for `alias`; every other line stays as it is. */
export function withAliasLine(file: VirtualFile, alias: string, line: AliasLine | null): VirtualFile {
  const index = file.lines.findIndex((l) => isAliasLine(l) && l.alias === alias);
  if (index < 0) throw new Error('withAliasLine: no such alias');
  const lines = line === null ? file.lines.filter((_, i) => i !== index) : file.lines.map((l, i) => (i === index ? line : l));
  return { lines, endsWithNewline: lines.length > 0 };
}

/** Appends `alias target` as a new line in the file's line-ending style; the result ends with a newline. */
export function withNewAlias(file: VirtualFile, alias: string, target: string): VirtualFile {
  const line = parseVirtualLine(`${alias} ${target}${virtualEol(file)}`);
  return { lines: [...file.lines, line], endsWithNewline: true };
}

/** The line ending style of the file: '\r' for CRLF, else ''. */
export function virtualEol(file: VirtualFile): '' | '\r' {
  return file.lines.some((l) => l.raw.endsWith('\r')) ? '\r' : '';
}

/**
 * Contract MailboxInfo.redirectedTo, first hop only (docs/dms-notes.md F5): the mailbox's own
 * line when it leaves the mailbox out; with no own line, the domain's catch-all when it
 * does not list the mailbox; else null.
 */
export function redirectedTo(address: string, virtual: VirtualFile): string[] | null {
  const own = findAlias(virtual, address);
  if (own) return own.targets.includes(address) ? null : [...own.targets];
  const catchAll = findAlias(virtual, '@' + domainOf(address));
  if (catchAll && !catchAll.targets.includes(address)) return [...catchAll.targets];
  return null;
}

/** A target as `grep` (basic regex) sees it: '.' is any character, everything else literal. */
function grepPattern(target: string): RegExp {
  return new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === '.' ? '.' : '\\' + c)));
}

/**
 * Contract AliasInfo.loginPasswordOf (docs/dms-notes.md F11), computed the way the image's
 * `_create_dovecot_alias_dummy_accounts` (helpers/accounts.sh) does it: skip anything but
 * `x@y` sources; take the first target (as written) that `grep` finds anywhere in the
 * accounts file; the password is that of the FIRST line it matches, in file order. Set
 * only when that line belongs to a different address than the target.
 *
 * An alias line on an ACTIVE mailbox gives null: Dovecot's userdb lists the account line
 * first and the first entry wins, so that login keeps the mailbox's own password.
 */
export function loginPasswordOf(line: AliasLine, accountsFile: AccountsFile, active: Set<string>): string | null {
  const parts = split(line.raw);
  if (!parts || !/.+@.+/.test(parts.alias) || active.has(line.alias)) return null;
  const raws = accountsFile.lines.map(contentOf);
  for (const token of targetTokens(parts.tail)) {
    const pattern = grepPattern(token.text);
    const hit = raws.find((r) => pattern.test(r));
    if (hit === undefined) continue;
    const bar = hit.indexOf('|');
    if (bar < 0 || isIgnorable(hit)) return null; // the image refuses such a file at start-up
    const owner = normalize(hit.slice(0, bar));
    return owner === normalize(token.text) ? null : owner;
  }
  return null;
}

/**
 * Classification for the portal (contract AliasInfo):
 * - catch_all for `@domain`; mailbox_forward when the alias is a mailbox (active or
 *   deactivated) — then keepsLocalCopy says whether the mailbox is among its targets;
 * - danglingTargets: targets in a domain this server knows (mailboxes or aliases) that
 *   are neither an active mailbox nor an alias (the contract, literally). A
 *   deactivated mailbox counts as dangling. In a domain with a catch-all, Postfix still
 *   delivers mail for such a target to the catch-all target (docs/dms-notes.md F5); saying so
 *   is the portal's part.
 */
export function classifyAliases(virtual: VirtualFile, active: Set<string>, deactivated: Set<string>, accountsFile: AccountsFile): AliasInfo[] {
  const lines = aliasLines(virtual);
  const sources = new Set(lines.map((l) => l.alias));
  const known = new Set<string>();
  for (const a of [...active, ...deactivated]) known.add(domainOf(a));
  for (const s of sources) known.add(domainOf(s));
  known.delete('');

  return lines.map((line) => {
    const domain = domainOf(line.alias);
    const isMailbox = active.has(line.alias) || deactivated.has(line.alias);
    const kind = isCatchAll(line.alias) ? 'catch_all' : isMailbox ? 'mailbox_forward' : 'alias';
    const danglingTargets = line.targets.filter((t) => {
      const d = domainOf(t);
      return d !== '' && known.has(d) && !active.has(t) && !sources.has(t);
    });
    return {
      alias: line.alias,
      domain,
      kind,
      targets: [...line.targets],
      danglingTargets,
      keepsLocalCopy: kind === 'mailbox_forward' ? line.targets.includes(line.alias) : null,
      loginPasswordOf: kind === 'catch_all' ? null : loginPasswordOf(line, accountsFile, active),
    };
  });
}
