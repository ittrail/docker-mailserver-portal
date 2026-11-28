/**
 * Reading and writing the mailserver's files through the shell. Content travels as
 * latin1 strings (one character per byte), so whatever bytes a file holds come back
 * unchanged when the worker writes it again.
 *
 * A write is: backup of the current file → temp file next to it (owner and mode copied)
 * → temp file read back and compared → swap: with compare-and-swap, ONE exec of
 * SWAP_SCRIPT checks the live target's SHA-512 and renames only when it is unchanged;
 * without, a plain `mv` → backup rotation.
 *
 * Every file the worker writes ends with a newline (or is empty): a file without one lets the
 * image's own `setup email add` glue two accounts together (docs/dms-notes.md F2/F9).
 */
import { createHash, randomBytes } from 'node:crypto';
import { TaskError } from '../http/errors.js';
import type { Logger } from '../log.js';
import { PATHS, basename, dirname } from './paths.js';
import type { MailserverShell } from './shell.js';

/**
 * The constant script that writes stdin to a temp file. `$1` = temp path, `$2` = the file
 * it will replace (owner and mode are copied from it when it exists). Values only ever
 * arrive as positional arguments; nothing is spliced into the script text.
 */
export const WRITE_SCRIPT =
  'umask 077 && cat > "$1" && { chown --reference="$2" -- "$1" 2>/dev/null; chmod --reference="$2" -- "$1" 2>/dev/null; true; }';

/** Exit code of SWAP_SCRIPT when the target is not what the worker read: nothing was renamed. */
export const SWAP_STALE_EXIT = 75;

/** The expected-hash argument for "the target must not exist". */
export const ABSENT = 'absent';

/**
 * The compare-and-swap, in one exec. `$1` = temp file, `$2` = target, `$3` = SHA-512 (hex)
 * of the target as the worker read it, or `absent`. The live target is hashed right before
 * the rename; when it differs (or vanished, or appeared) the script exits 75 and renames
 * nothing. Values arrive only as positional arguments and are only ever compared.
 */
export const SWAP_SCRIPT =
  'if [ "$3" = absent ]; then if [ -e "$2" ]; then exit 75; fi; ' +
  'else h=$(sha512sum < "$2") || exit 75; [ "${h%% *}" = "$3" ] || exit 75; fi; ' +
  'mv -f -- "$1" "$2"';

const L1 = { encoding: 'latin1' as const };

function missing(stderr: string): boolean {
  return /No such file or directory/i.test(stderr);
}

/** The file's content, or null when it does not exist. */
export async function readFile(shell: MailserverShell, path: string): Promise<string | null> {
  const r = await shell.exec(['cat', path], L1);
  if (r.exitCode === 0) return r.stdout;
  if (missing(r.stderr)) return null;
  throw new TaskError('COMMAND_FAILED', `Could not read ${path}`, { applied: 'no' });
}

export async function pathExists(shell: MailserverShell, path: string): Promise<boolean> {
  const r = await shell.exec(['test', '-e', path]);
  return r.exitCode === 0;
}

export async function isDirectory(shell: MailserverShell, path: string): Promise<boolean> {
  const r = await shell.exec(['test', '-d', path]);
  return r.exitCode === 0;
}

export function sha512hex(content: string): string {
  return createHash('sha512').update(Buffer.from(content, 'latin1')).digest('hex');
}

/** Thrown when the target changed between the caller's read and the swap; the caller re-reads and retries. */
export class StaleFile extends Error {
  constructor(readonly path: string) {
    super(`${path} changed while it was being rewritten`);
  }
}

export interface WriteOptions {
  backupKeep: number;
  now: Date;
  /**
   * Compare-and-swap: the content the change is based on (null = the file did not exist).
   * Right before the swap the target is read again; when it differs, StaleFile is thrown
   * and the target is left as it is.
   */
  expect?: string | null;
  /** Default true. Runtime copies (/etc/…) are not backed up. */
  backup?: boolean;
  log?: Logger;
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const failed = (message: string, applied: 'no' | 'unknown' = 'no') => new TaskError('COMMAND_FAILED', message, { applied });

/** `mkdir -p` with mode 0700 for the worker's own directories. */
export async function ensurePrivateDir(shell: MailserverShell, path: string): Promise<void> {
  const r = await shell.exec(['mkdir', '-p', '-m', '700', '--', path]);
  if (r.exitCode !== 0) throw failed(`Could not create ${path}`);
}

async function backup(shell: MailserverShell, path: string, opts: WriteOptions): Promise<void> {
  // Both levels 0700: `mkdir -p -m` sets the mode of the last directory only.
  await ensurePrivateDir(shell, PATHS.stateDir);
  await ensurePrivateDir(shell, PATHS.backups);
  const base = `${PATHS.backups}/${basename(path)}.${stamp(opts.now)}`;
  let target = base;
  for (let n = 1; await pathExists(shell, target); n++) {
    if (n > 99) throw failed(`Too many backups of ${basename(path)} in one second`);
    target = `${base}-${n}`;
  }
  const r = await shell.exec(['cp', '-p', '--', path, target]);
  if (r.exitCode !== 0) throw failed(`Could not back up ${path}; nothing was changed`);
}

async function rotate(shell: MailserverShell, path: string, opts: WriteOptions): Promise<void> {
  const r = await shell.exec(['ls', '-1', '--', PATHS.backups]);
  if (r.exitCode !== 0) throw new Error('ls failed');
  const pattern = new RegExp(`^${escapeRe(basename(path))}\\.\\d{8}T\\d{6}Z(-\\d{1,2})?$`);
  const key = (name: string): [string, number] => {
    const m = /\.(\d{8}T\d{6}Z)(?:-(\d{1,2}))?$/.exec(name)!;
    return [m[1]!, Number(m[2] ?? 0)];
  };
  const ours = r.stdout.split('\n').filter((n) => pattern.test(n)).sort((a, b) => {
    const [ta, na] = key(a);
    const [tb, nb] = key(b);
    return ta < tb ? -1 : ta > tb ? 1 : na - nb;
  });
  const old = ours.slice(0, Math.max(0, ours.length - opts.backupKeep));
  if (old.length === 0) return;
  const rm = await shell.exec(['rm', '-f', '--', ...old.map((n) => `${PATHS.backups}/${n}`)]);
  if (rm.exitCode !== 0) throw new Error('rm failed');
}

/** The text with a final newline added when it has none; '' stays ''. Every other byte stays. */
export function terminated(text: string): string {
  return text === '' || text.endsWith('\n') ? text : text + '\n';
}

/** Replaces `path` with `content`. On any failure before the swap the target is untouched. */
export async function writeFileAtomic(shell: MailserverShell, path: string, content: string, opts: WriteOptions): Promise<void> {
  if (content !== terminated(content)) {
    // A programming error, caught before anything is touched.
    throw new TaskError('INTERNAL', `Refusing to write ${basename(path)} without a final newline`, { applied: 'no' });
  }
  const exists = await pathExists(shell, path);
  if (opts.backup !== false && exists) await backup(shell, path, opts);

  const tmp = `${dirname(path)}/.${basename(path)}.mailadmin-${randomBytes(6).toString('hex')}.tmp`;
  const cleanup = async () => {
    try {
      await shell.exec(['rm', '-f', '--', tmp]);
    } catch {
      /* the mailserver went away; a stray temp file is harmless */
    }
  };
  try {
    const w = await shell.exec(['sh', '-c', WRITE_SCRIPT, 'sh', tmp, path], { stdin: content, encoding: 'latin1' });
    if (w.exitCode !== 0) throw failed(`Could not write a temporary file next to ${path}`);
    const back = await readFile(shell, tmp);
    if (back !== content) throw failed(`The temporary file for ${path} did not hold what was written`);
    if (opts.expect !== undefined) {
      const expected = opts.expect === null ? ABSENT : sha512hex(opts.expect);
      const swap = await shell.exec(['sh', '-c', SWAP_SCRIPT, 'sh', tmp, path, expected]);
      if (swap.exitCode === SWAP_STALE_EXIT) throw new StaleFile(path);
      if (swap.exitCode !== 0) throw failed(`Could not replace ${path}`);
    } else {
      const mv = await shell.exec(['mv', '-f', '--', tmp, path]);
      if (mv.exitCode !== 0) throw failed(`Could not replace ${path}`);
    }
  } catch (err) {
    await cleanup();
    throw err;
  }

  if (opts.backup !== false && exists) {
    try {
      await rotate(shell, path, opts);
    } catch (err) {
      opts.log?.warn('backup rotation failed', { path, err });
    }
  }
}

/**
 * Runs `attempt` again when it ran into a concurrent change (StaleFile), at most `times`
 * times. Every attempt re-reads what it bases its change on.
 */
export async function withRetry<T>(attempt: () => Promise<T>, times = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (!(err instanceof StaleFile)) throw err;
      if (i >= times) throw failed(`${err.path} kept changing while the worker tried to update it; nothing was changed`);
    }
  }
}
