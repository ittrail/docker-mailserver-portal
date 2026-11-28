/**
 * The Docker Engine API over the socket, with node:http and nothing else. It offers
 * exactly two things for one named container: inspect, and exec (create, start with
 * the hijacked stream, inspect for the exit code). No other endpoint exists in this code.
 *
 * Paths carry no API version: the daemon then speaks its own current version, which
 * avoids the minimum-version refusals of newer engines (Docker 29 needs >= 1.44).
 */
import http from 'node:http';
import type net from 'node:net';
import { Demuxer } from './demux.js';

export class DockerUnreachable extends Error {
  constructor(readonly cause: unknown) {
    super('Docker daemon not reachable');
    this.name = 'DockerUnreachable';
  }
}

export class DockerHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'DockerHttpError';
  }
}

export interface ContainerInfo {
  id: string;
  running: boolean;
  /** DMS_RELEASE from the container's environment; the rest of the environment is dropped at once. */
  release: string | null;
}

export interface ExecCreate {
  Cmd: readonly string[];
  attachStdin: boolean;
}

export interface DockerClient {
  inspect(container: string): Promise<ContainerInfo | null>;
  execCreate(container: string, spec: ExecCreate): Promise<string>;
  /** Writes stdin (if any), half-closes, and collects the demultiplexed output. */
  execStart(execId: string, stdin: Buffer | null, signal: AbortSignal): Promise<{ stdout: Buffer; stderr: Buffer }>;
  execInspect(execId: string): Promise<{ exitCode: number | null; running: boolean } | null>;
}

type Target = { socketPath: string } | { host: string; port: number };

export function parseSocket(socket: string): Target {
  const m = /^tcp:\/\/([^:/]+):(\d+)$/.exec(socket);
  if (m) return { host: m[1]!, port: Number(m[2]) };
  return { socketPath: socket };
}

const MAX_JSON = 4 * 1024 * 1024;

export function createDockerClient(socket: string): DockerClient {
  const target = parseSocket(socket);

  function request(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 10_000): Promise<{ status: number; json: unknown }> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = http.request(
        {
          ...target,
          method,
          path,
          agent: false,
          headers: {
            host: 'docker',
            ...(payload !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > MAX_JSON) {
              req.destroy(new Error('Docker response too large'));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json: unknown = null;
            try {
              json = text.length > 0 ? JSON.parse(text) : null;
            } catch {
              json = { message: text.slice(0, 200) };
            }
            resolve({ status: res.statusCode ?? 0, json });
          });
          res.on('error', reject);
        },
      );
      req.setTimeout(timeoutMs, () => req.destroy(new DockerUnreachable(new Error('timeout'))));
      req.on('error', (err) => reject(err instanceof DockerUnreachable ? err : new DockerUnreachable(err)));
      req.end(payload);
    });
  }

  const message = (json: unknown): string => {
    const m = (json as { message?: unknown } | null)?.message;
    return typeof m === 'string' ? m.slice(0, 300) : 'unknown error';
  };

  return {
    async inspect(container) {
      const { status, json } = await request('GET', `/containers/${encodeURIComponent(container)}/json`);
      if (status === 404) return null;
      if (status !== 200) throw new DockerHttpError(status, message(json));
      const info = json as { Id?: unknown; State?: { Running?: unknown }; Config?: { Env?: unknown } };
      const env = Array.isArray(info.Config?.Env) ? (info.Config.Env as unknown[]) : [];
      const releaseEntry = env.find((e): e is string => typeof e === 'string' && e.startsWith('DMS_RELEASE='));
      const release = releaseEntry ? releaseEntry.slice('DMS_RELEASE='.length).slice(0, 64) : null;
      return { id: String(info.Id ?? ''), running: info.State?.Running === true, release: release && /^[\w.+-]+$/.test(release) ? release : null };
    },

    async execCreate(container, spec) {
      const { status, json } = await request('POST', `/containers/${encodeURIComponent(container)}/exec`, {
        AttachStdin: spec.attachStdin,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Privileged: false,
        User: 'root',
        // A fixed locale keeps the output of the image's tools parseable.
        Env: ['LC_ALL=C'],
        Cmd: spec.Cmd,
      });
      if (status !== 201) throw new DockerHttpError(status, message(json));
      const id = (json as { Id?: unknown }).Id;
      if (typeof id !== 'string' || !/^[A-Za-z0-9]+$/.test(id)) throw new DockerHttpError(500, 'exec create returned no id');
      return id;
    },

    execStart(execId, stdin, signal) {
      return new Promise((resolve, reject) => {
        const body = JSON.stringify({ Detach: false, Tty: false });
        const demux = new Demuxer();
        let settled = false;
        let sock: net.Socket | null = null;
        const done = (err: Error | null, value?: { stdout: Buffer; stderr: Buffer }) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          if (err) {
            sock?.destroy();
            reject(err);
          } else resolve(value!);
        };
        const onAbort = () => {
          req.destroy();
          done(new Error('aborted'));
        };
        signal.addEventListener('abort', onAbort);

        const req = http.request({
          ...target,
          method: 'POST',
          path: `/exec/${encodeURIComponent(execId)}/start`,
          agent: false,
          headers: {
            host: 'docker',
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            connection: 'Upgrade',
            upgrade: 'tcp',
          },
        });
        req.on('upgrade', (res, socket, head) => {
          sock = socket;
          if (res.statusCode !== 101) {
            done(new DockerHttpError(res.statusCode ?? 0, 'exec start was not upgraded'));
            return;
          }
          try {
            if (head.length > 0) demux.push(head);
          } catch (e) {
            done(e as Error);
            return;
          }
          socket.on('data', (c: Buffer) => {
            try {
              demux.push(c);
            } catch (e) {
              done(e as Error);
            }
          });
          socket.on('end', () => {
            try {
              done(null, demux.finish());
            } catch (e) {
              done(e as Error);
            }
          });
          socket.on('close', () => {
            try {
              done(null, demux.finish());
            } catch (e) {
              done(e as Error);
            }
          });
          socket.on('error', (e) => done(e));
          if (stdin !== null) {
            // Half-close after stdin: the process sees EOF, the output keeps flowing back.
            socket.end(stdin);
          }
        });
        // A daemon that answers without upgrading (old API) is treated as a failure.
        req.on('response', (res) => {
          res.resume();
          done(new DockerHttpError(res.statusCode ?? 0, `exec start answered ${res.statusCode ?? 0}`));
        });
        req.on('error', (err) => done(new DockerUnreachable(err)));
        req.end(body);
      });
    },

    async execInspect(execId) {
      const { status, json } = await request('GET', `/exec/${encodeURIComponent(execId)}/json`);
      if (status === 404) return null;
      if (status !== 200) throw new DockerHttpError(status, message(json));
      const info = json as { ExitCode?: unknown; Running?: unknown };
      return { exitCode: typeof info.ExitCode === 'number' ? info.ExitCode : null, running: info.Running === true };
    },
  };
}
