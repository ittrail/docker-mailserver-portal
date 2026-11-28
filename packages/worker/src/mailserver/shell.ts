/**
 * The one seam between the task handlers and Docker. Handlers only ever see this
 * interface; unit tests pass test/fake-shell.ts, production passes createDockerShell().
 */
import type { Config } from '../config.js';
import type { Logger } from '../log.js';
import { TaskError } from '../http/errors.js';
import { DockerHttpError, DockerUnreachable, createDockerClient, type DockerClient } from '../docker/client.js';

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  /** Written to the process's stdin, then stdin is closed. The only way a secret travels. */
  stdin?: string;
  /** Default 30000. On expiry the call rejects with COMMAND_FAILED, details.applied = 'unknown'. */
  timeoutMs?: number;
  /**
   * How stdin is encoded and stdout/stderr are decoded. 'latin1' maps bytes 1:1 to
   * characters, so a file read and written back keeps every byte (used for config files).
   * Default 'utf8'.
   */
  encoding?: 'utf8' | 'latin1';
}

export interface ShellStatus {
  /** The Docker daemon answered. */
  reachable: boolean;
  /** The container exists and is running. */
  running: boolean;
  /** docker-mailserver's release (DMS_RELEASE of the container), when it could be read. */
  version?: string | null;
}

export interface MailserverShell {
  /** Runs argv as root in the mailserver container. A non-zero exit code is returned, not thrown. */
  exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult>;
  status(): Promise<ShellStatus>;
}

export const DEFAULT_EXEC_TIMEOUT_MS = 30_000;

const unavailable = (message: string, applied: 'no' | 'unknown') => new TaskError('MAILSERVER_UNAVAILABLE', message, { applied });

/**
 * MailserverShell on the Engine API. The container is named on every call (never a
 * cached id), so a stopped, restarted or recreated container is simply "unavailable"
 * until it is back, and then works again without restarting the worker.
 */
export function createDockerShell(config: Config, log: Logger, client: DockerClient = createDockerClient(config.dockerSocket)): MailserverShell {
  const container = config.container;

  async function status(): Promise<ShellStatus> {
    try {
      const info = await client.inspect(container);
      if (!info) return { reachable: true, running: false, version: null };
      return { reachable: true, running: info.running, version: info.release };
    } catch (err) {
      if (!(err instanceof DockerUnreachable)) log.warn('docker inspect failed', { err });
      return { reachable: false, running: false, version: null };
    }
  }

  async function exec(argv: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    if (argv.length === 0 || argv.some((a) => typeof a !== 'string' || a.includes('\u0000'))) {
      throw new TaskError('INTERNAL', 'Refusing to run an invalid command');
    }
    const encoding = options.encoding ?? 'utf8';
    const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const started = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    // Once the exec exists the command may have run: from then on "applied" is unknown.
    let created = false;
    try {
      let execId: string;
      try {
        execId = await client.execCreate(container, { Cmd: argv, attachStdin: options.stdin !== undefined });
        created = true;
      } catch (err) {
        if (err instanceof DockerUnreachable) throw unavailable('Docker daemon not reachable', 'no');
        if (err instanceof DockerHttpError && err.status === 404) throw unavailable('The mailserver container does not exist', 'no');
        if (err instanceof DockerHttpError && err.status === 409) throw unavailable('The mailserver container is not running', 'no');
        throw err;
      }
      if (timedOut) throw new Error('aborted');
      const stdin = options.stdin === undefined ? null : Buffer.from(options.stdin, encoding);
      const out = await client.execStart(execId, stdin, controller.signal);
      // The stream ended; the exit code may need a moment to be recorded.
      let info = await client.execInspect(execId);
      for (let i = 0; i < 40 && info !== null && (info.running || info.exitCode === null); i++) {
        if (timedOut) throw new Error('aborted');
        await new Promise((r) => setTimeout(r, 50));
        info = await client.execInspect(execId);
      }
      if (info === null || info.exitCode === null) {
        const st = await status();
        if (!st.running) throw unavailable('The mailserver container stopped during the command', 'unknown');
        throw new TaskError('COMMAND_FAILED', 'The command did not report an exit code', { applied: 'unknown' });
      }
      const result = { exitCode: info.exitCode, stdout: out.stdout.toString(encoding), stderr: out.stderr.toString(encoding) };
      log.debug('exec', { cmd: argv[0], argc: argv.length, exitCode: result.exitCode, ms: Date.now() - started });
      return result;
    } catch (err) {
      if (err instanceof TaskError) throw err;
      if (timedOut) {
        log.warn('exec timed out', { cmd: argv[0], ms: Date.now() - started });
        throw new TaskError('COMMAND_FAILED', `The command did not finish within ${timeoutMs} ms`, { applied: 'unknown' });
      }
      if (err instanceof DockerUnreachable) throw unavailable('Docker daemon not reachable', created ? 'unknown' : 'no');
      const st = await status();
      if (!st.running) throw unavailable('The mailserver container is not available', created ? 'unknown' : 'no');
      log.warn('exec failed', { cmd: argv[0], err });
      throw new TaskError('COMMAND_FAILED', 'Running the command in the mailserver container failed', { applied: created ? 'unknown' : 'no' });
    } finally {
      clearTimeout(timer);
    }
  }

  return { exec, status };
}
