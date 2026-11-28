/**
 * A scripted MailserverShell with an in-memory file system. Out of the box it answers
 * `cat`, `test -e/-d/-f`, the constant write script, `mv`, `cp`, `rm`, `mkdir -p` and
 * `ls` and the compare-and-swap script, so file-level handlers need no scripting. Everything else is answered by
 * handlers registered with on(); the newest matching handler wins.
 */
import { TaskError } from '../src/http/errors.js';
import { ABSENT, SWAP_SCRIPT, SWAP_STALE_EXIT, WRITE_SCRIPT, sha512hex } from '../src/mailserver/files.js';
import { HAS_MAIL_SCRIPT } from '../src/mailserver/trash.js';
import { PATHS, RUNTIME } from '../src/mailserver/paths.js';
import type { ExecOptions, ExecResult, MailserverShell, ShellStatus } from '../src/mailserver/shell.js';

export type Reply = (argv: readonly string[], stdin?: string) => ExecResult | Promise<ExecResult>;

export const ok = (stdout = ''): ExecResult => ({ exitCode: 0, stdout, stderr: '' });
export const fail = (stderr = 'failed', exitCode = 1): ExecResult => ({ exitCode, stdout: '', stderr });

export class FakeShell implements MailserverShell {
  files = new Map<string, string>();
  dirs = new Set<string>();
  calls: Array<{ argv: readonly string[]; stdin?: string }> = [];
  running = true;
  reachable = true;
  version: string | null = 'v16.0.1';
  /** File modification times (seconds) for `stat -c %Y`. */
  mtimes = new Map<string, number>();
  /**
   * Simulates the image's change detector: reading its checksum file returns the hashes of
   * the monitored files as they are now (the change is applied at once). 'off' = never applied.
   */
  detector: 'auto' | 'off' = 'auto';
  private handlers: Array<{ match: (argv: readonly string[]) => boolean; reply: Reply }> = [];

  on(match: (argv: readonly string[]) => boolean, reply: Reply): void {
    this.handlers.unshift({ match, reply });
  }

  /** Convenience: match on the leading arguments. */
  onPrefix(prefix: readonly string[], reply: Reply): void {
    this.on((argv) => prefix.every((p, i) => argv[i] === p), reply);
  }

  async status(): Promise<ShellStatus> {
    return { reachable: this.reachable, running: this.reachable && this.running, version: this.running ? this.version : null };
  }

  async exec(argv: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    const call: { argv: readonly string[]; stdin?: string } = { argv: [...argv] };
    if (options.stdin !== undefined) call.stdin = options.stdin;
    this.calls.push(call);
    if (!this.reachable || !this.running) {
      throw new TaskError('MAILSERVER_UNAVAILABLE', 'The mailserver container is not running', { applied: 'no' });
    }
    for (const h of this.handlers) {
      if (h.match(argv)) return h.reply(argv, options.stdin);
    }
    return this.fallback(argv, options.stdin);
  }

  /** The built-in file system commands; handlers may call it to delegate. */
  fallback(argv: readonly string[], stdin?: string): ExecResult {
    const [cmd, ...args] = argv;
    switch (cmd) {
      case 'cat': {
        const path = args[args.length - 1]!;
        if (path === RUNTIME.changeChecksums && this.detector === 'auto') return ok(this.checksums());
        const content = this.files.get(path);
        return content === undefined ? fail(`cat: ${path}: No such file or directory`) : ok(content);
      }
      case 'test': {
        const [flag, path] = args as [string, string];
        const isFile = this.files.has(path);
        const isDir = this.isDir(path);
        const yes = flag === '-f' ? isFile : flag === '-d' ? isDir : isFile || isDir;
        return yes ? ok() : fail('', 1);
      }
      case 'sh': {
        if (args[0] === '-c' && args[1] === HAS_MAIL_SCRIPT) {
          const dir = args[3]!;
          const hit = [...this.files.keys()].find((f) => f.startsWith(dir + '/') && /\/(cur|new)\//.test(f.slice(dir.length)));
          return ok(hit ? hit + '\n' : '');
        }
        if (args[0] === '-c' && args[1] === WRITE_SCRIPT) {
          const tmp = args[3]!;
          if (!this.isDir(parent(tmp))) return fail(`sh: can't create ${tmp}: No such file or directory`, 2);
          this.files.set(tmp, stdin ?? '');
          return ok();
        }
        if (args[0] === '-c' && args[1] === SWAP_SCRIPT) {
          // Like the real script: hash the live target, rename only when it is what the worker read.
          const [tmp, target, expected] = [args[3]!, args[4]!, args[5]!];
          const live = this.files.get(target);
          const same = expected === ABSENT ? live === undefined && !this.isDir(target) : live !== undefined && sha512hex(live) === expected;
          if (!same) return fail('', SWAP_STALE_EXIT);
          return this.fallback(['mv', '-f', '--', tmp, target]);
        }
        return fail(`fake: no handler for sh -c ${String(args[1]).slice(0, 40)}`, 127);
      }
      case 'mkdir': {
        const paths = args.filter((a, i) => !a.startsWith('-') && args[i - 1] !== '-m');
        for (const p of paths) this.mkdirp(p);
        return ok();
      }
      case 'mv': {
        const [src, dst] = args.filter((a) => !a.startsWith('-')) as [string, string];
        if (this.files.has(src)) {
          if (!this.isDir(parent(dst))) return fail(`mv: cannot move '${src}' to '${dst}': No such file or directory`);
          this.files.set(dst, this.files.get(src)!);
          this.files.delete(src);
          return ok();
        }
        if (this.isDir(src)) {
          if (this.isDir(dst) || this.files.has(dst)) return fail(`mv: cannot overwrite '${dst}'`);
          if (!this.isDir(parent(dst))) return fail(`mv: cannot move '${src}' to '${dst}': No such file or directory`);
          for (const [p, c] of [...this.files]) {
            if (p.startsWith(src + '/')) {
              this.files.delete(p);
              this.files.set(dst + p.slice(src.length), c);
            }
          }
          for (const d of [...this.dirs]) {
            if (d === src || d.startsWith(src + '/')) {
              this.dirs.delete(d);
              this.dirs.add(dst + d.slice(src.length));
            }
          }
          return ok();
        }
        return fail(`mv: cannot stat '${src}': No such file or directory`);
      }
      case 'cp': {
        const [src, dst] = args.filter((a) => !a.startsWith('-')) as [string, string];
        const content = this.files.get(src);
        if (content === undefined) return fail(`cp: cannot stat '${src}': No such file or directory`);
        if (!this.isDir(parent(dst))) return fail(`cp: cannot create regular file '${dst}': No such file or directory`);
        this.files.set(dst, content);
        return ok();
      }
      case 'rm': {
        const recursive = args.some((a) => /^-[a-z]*r/.test(a));
        for (const p of args.filter((a) => !a.startsWith('-'))) {
          this.files.delete(p);
          if (recursive) {
            for (const f of [...this.files.keys()]) if (f.startsWith(p + '/')) this.files.delete(f);
            for (const d of [...this.dirs]) if (d === p || d.startsWith(p + '/')) this.dirs.delete(d);
          }
        }
        return ok();
      }
      case 'du': {
        const dir = args.filter((a) => !a.startsWith('-'))[0]!;
        if (!this.isDir(dir)) return fail(`du: cannot access '${dir}': No such file or directory`);
        let size = 0;
        for (const [f, c] of this.files) if (f.startsWith(dir + '/')) size += Buffer.byteLength(c, 'latin1');
        return ok(`${size}\t${dir}\n`);
      }
      case 'chown':
        return ok();
      case 'doveadm':
        if (args[0] === 'kick') return ok('0 connections kicked\n');
        return fail('fake: doveadm ' + args[0], 127);
      case 'ls': {
        const dir = args.filter((a) => !a.startsWith('-'))[0]!;
        if (!this.isDir(dir)) return fail(`ls: cannot access '${dir}': No such file or directory`, 2);
        const names = new Set<string>();
        for (const p of [...this.files.keys(), ...this.dirs]) {
          if (p.startsWith(dir + '/')) names.add(p.slice(dir.length + 1).split('/')[0]!);
        }
        return ok([...names].sort().map((n) => n + '\n').join(''));
      }
      default:
        return fail(`fake: no handler for ${argv.join(' ').slice(0, 80)}`, 127);
    }
  }

  /** sha512sum lines of the monitored files that exist, like the image's record. */
  checksums(): string {
    return [PATHS.accounts, PATHS.virtual, PATHS.quotas]
      .filter((f) => this.files.has(f))
      .map((f) => `${sha512hex(this.files.get(f)!)}  ${f}\n`)
      .join('');
  }

  isDir(path: string): boolean {
    if (path === '/' || this.dirs.has(path)) return true;
    for (const p of this.files.keys()) if (p.startsWith(path + '/')) return true;
    for (const d of this.dirs) if (d.startsWith(path + '/')) return true;
    return false;
  }

  mkdirp(path: string): void {
    let p = path;
    while (p && p !== '/') {
      this.dirs.add(p);
      p = parent(p);
    }
  }

  /** The recorded calls whose argv starts with the given words. */
  callsTo(...prefix: string[]): Array<{ argv: readonly string[]; stdin?: string }> {
    return this.calls.filter((c) => prefix.every((p, i) => c.argv[i] === p));
  }
}

export function parent(path: string): string {
  const i = path.lastIndexOf('/');
  return i <= 0 ? '/' : path.slice(0, i);
}
