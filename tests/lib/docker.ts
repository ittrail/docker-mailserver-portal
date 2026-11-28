/**
 * A minimal Docker Engine API client over the unix socket, for the tests only.
 *
 * It refuses to touch any container whose name does not start with `mailadmin-test-`:
 * the development host runs other people's containers.
 */
import http from 'node:http';

const SOCKET = process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
const PREFIX = 'mailadmin-test-';

export interface ExecResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface ExecOptions {
  stdin?: string | Buffer;
  user?: string;
  timeoutMs?: number;
  env?: string[];
}

function guard(container: string): string {
  if (!container.startsWith(PREFIX)) {
    throw new Error(`refusing to touch container ${JSON.stringify(container)}: not part of the ${PREFIX}* project`);
  }
  return encodeURIComponent(container);
}

function request(
  method: string,
  path: string,
  body?: unknown,
  timeoutMs = 60_000,
): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        socketPath: SOCKET,
        method,
        path,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': String(payload.length) }
          : {},
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`docker ${method} ${path} timed out`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** Split Docker's multiplexed stdout/stderr stream (8-byte frame headers). */
export function demux(raw: Buffer): { stdout: Buffer; stderr: Buffer } {
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  let i = 0;
  while (i + 8 <= raw.length) {
    const stream = raw[i];
    const size = raw.readUInt32BE(i + 4);
    const frame = raw.subarray(i + 8, i + 8 + size);
    if (stream === 2) err.push(frame);
    else out.push(frame);
    i += 8 + size;
  }
  return { stdout: Buffer.concat(out), stderr: Buffer.concat(err) };
}

export async function inspect(container: string): Promise<any | null> {
  const res = await request('GET', `/containers/${guard(container)}/json`);
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`inspect ${container}: ${res.status} ${res.body.toString()}`);
  return JSON.parse(res.body.toString());
}

export async function stop(container: string, timeoutSec = 30): Promise<void> {
  const res = await request('POST', `/containers/${guard(container)}/stop?t=${timeoutSec}`, undefined, (timeoutSec + 30) * 1000);
  if (res.status !== 204 && res.status !== 304) throw new Error(`stop ${container}: ${res.status} ${res.body.toString()}`);
}

export async function start(container: string): Promise<void> {
  const res = await request('POST', `/containers/${guard(container)}/start`);
  if (res.status !== 204 && res.status !== 304) throw new Error(`start ${container}: ${res.status} ${res.body.toString()}`);
}

export async function restart(container: string, timeoutSec = 30): Promise<void> {
  const res = await request('POST', `/containers/${guard(container)}/restart?t=${timeoutSec}`, undefined, (timeoutSec + 60) * 1000);
  if (res.status !== 204) throw new Error(`restart ${container}: ${res.status} ${res.body.toString()}`);
}

/**
 * Re-create a container the way `docker compose up --force-recreate` does for one service:
 * stop it, remove it (its named volumes stay; the image declares no anonymous ones), and
 * create and start a new one from the old one's configuration, labels, mounts and network
 * endpoints (fixed addresses and aliases). Unlike a restart, the image's start-up runs on
 * a fresh container layer. Returns the new container's id.
 */
export async function recreate(container: string, stopTimeoutSec = 60): Promise<string> {
  const name = guard(container);
  const info = await inspect(container);
  if (!info) throw new Error(`recreate ${container}: no such container`);
  const anonymous = (info.Mounts ?? []).filter((m: { Type: string; Name?: string }) => m.Type === 'volume' && /^[0-9a-f]{64}$/.test(m.Name ?? ''));
  if (anonymous.length > 0) throw new Error(`recreate ${container}: it has anonymous volumes, which a re-create by hand would lose`);
  const endpoints: Record<string, unknown> = {};
  for (const [net, ep] of Object.entries((info.NetworkSettings?.Networks ?? {}) as Record<string, any>)) {
    endpoints[net] = { IPAMConfig: ep.IPAMConfig ?? undefined, Aliases: ep.Aliases ?? undefined, DriverOpts: ep.DriverOpts ?? undefined };
  }
  const body = { ...info.Config, HostConfig: info.HostConfig, NetworkingConfig: { EndpointsConfig: endpoints } };
  await stop(container, stopTimeoutSec);
  const del = await request('DELETE', `/containers/${name}`);
  if (del.status !== 204) throw new Error(`recreate ${container}: remove answered ${del.status} ${del.body.toString()}`);
  const created = await request('POST', `/containers/create?name=${name}`, body);
  if (created.status !== 201) {
    throw new Error(`recreate ${container}: REMOVED but not created again (${created.status} ${created.body.toString()}); run tests/run.sh again to rebuild the stack`);
  }
  await start(container);
  return (JSON.parse(created.body.toString()) as { Id: string }).Id;
}

/**
 * Create (not start) a one-off container `name` from another container's configuration, with
 * `mutateEnv` applied to its environment, no network (NetworkMode none) and labels that make it
 * an orphan of this compose project (so `down --remove-orphans` removes it if a test could not).
 */
export async function createLike(container: string, name: string, mutateEnv: (env: string[]) => string[]): Promise<void> {
  guard(name);
  const info = await inspect(container);
  if (!info) throw new Error(`createLike ${container}: no such container`);
  const config = {
    ...info.Config,
    Env: mutateEnv([...((info.Config?.Env ?? []) as string[])]),
    Hostname: undefined,
    Labels: { 'com.docker.compose.project': PREFIX.replace(/-$/, ''), 'com.docker.compose.service': `${name}-oneoff`, 'com.docker.compose.oneoff': 'True' },
  };
  const hostConfig = { ...info.HostConfig, NetworkMode: 'none', PortBindings: {}, Links: null, AutoRemove: false, RestartPolicy: { Name: 'no' } };
  const res = await request('POST', `/containers/create?name=${guard(name)}`, { ...config, HostConfig: hostConfig });
  if (res.status !== 201) throw new Error(`createLike ${name}: ${res.status} ${res.body.toString()}`);
}

/** Wait until a container has stopped; its exit code. */
export async function waitExit(container: string, timeoutMs = 60_000): Promise<number> {
  const res = await request('POST', `/containers/${guard(container)}/wait?condition=not-running`, undefined, timeoutMs);
  if (res.status !== 200) throw new Error(`wait ${container}: ${res.status} ${res.body.toString()}`);
  return (JSON.parse(res.body.toString()) as { StatusCode: number }).StatusCode;
}

/** Remove a container (stopped or not); no error when it is gone already. */
export async function remove(container: string): Promise<void> {
  const res = await request('DELETE', `/containers/${guard(container)}?force=true&v=true`);
  if (res.status !== 204 && res.status !== 404) throw new Error(`remove ${container}: ${res.status} ${res.body.toString()}`);
}

/** Container logs (stdout+stderr, demultiplexed, as text). */
export async function logs(container: string, opts: { since?: number } = {}): Promise<string> {
  const q = `stdout=1&stderr=1&timestamps=0${opts.since ? `&since=${opts.since}` : ''}`;
  const res = await request('GET', `/containers/${guard(container)}/logs?${q}`);
  if (res.status !== 200) throw new Error(`logs ${container}: ${res.status}`);
  const { stdout, stderr } = demux(res.body);
  return stdout.toString('utf8') + stderr.toString('utf8');
}

/** Containers of this compose project (by label), for log scans. */
export async function projectContainers(project = 'mailadmin-test'): Promise<string[]> {
  const filters = encodeURIComponent(JSON.stringify({ label: [`com.docker.compose.project=${project}`] }));
  const res = await request('GET', `/containers/json?all=1&filters=${filters}`);
  const list = JSON.parse(res.body.toString()) as Array<{ Names: string[] }>;
  return list.map((c) => (c.Names[0] ?? '').replace(/^\//, '')).filter((n) => n.startsWith(PREFIX));
}

/**
 * Run a command inside a container. Arguments are an array (no shell). Stdin, when
 * given, is written and closed. Never throws on a non-zero exit code.
 */
export async function exec(container: string, argv: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const create = await request('POST', `/containers/${guard(container)}/exec`, {
    AttachStdin: opts.stdin !== undefined,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    User: opts.user ?? 'root',
    Cmd: argv,
    Env: opts.env,
  });
  if (create.status === 404 || create.status === 409) {
    throw Object.assign(new Error(`exec in ${container}: container missing or not running (${create.status})`), { code: 'NOT_RUNNING' });
  }
  if (create.status !== 201) throw new Error(`exec create in ${container}: ${create.status} ${create.body.toString()}`);
  const id = (JSON.parse(create.body.toString()) as { Id: string }).Id;

  const raw = await new Promise<Buffer>((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({ Detach: false, Tty: false }));
    const req = http.request({
      socketPath: SOCKET,
      method: 'POST',
      path: `/exec/${id}/start`,
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.length),
        connection: 'Upgrade',
        upgrade: 'tcp',
      },
    });
    const timer = setTimeout(() => {
      req.destroy(new Error(`exec ${argv[0]} in ${container} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    const collect = (sock: NodeJS.ReadableStream & { end?: (data?: any) => void; write?: (d: any) => boolean }, head?: Buffer) => {
      const chunks: Buffer[] = head && head.length ? [head] : [];
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.on('end', () => {
        clearTimeout(timer);
        resolve(Buffer.concat(chunks));
      });
      sock.on('error', (e: Error) => {
        clearTimeout(timer);
        reject(e);
      });
    };
    req.on('upgrade', (_res, socket, head) => {
      collect(socket, head);
      if (opts.stdin !== undefined) socket.write(opts.stdin);
      socket.end();
    });
    req.on('response', (res) => {
      // Older engines answer without upgrading when there is no stdin.
      collect(res);
    });
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.end(body);
  });

  const { stdout, stderr } = demux(raw);
  let exitCode = -1;
  for (let i = 0; i < 50; i++) {
    const info = await request('GET', `/exec/${id}/json`);
    const parsed = JSON.parse(info.body.toString()) as { Running: boolean; ExitCode: number };
    if (!parsed.Running) {
      exitCode = parsed.ExitCode;
      break;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return { exitCode, stdout, stderr };
}

/* ------------------------------------------------------------------ v0.3 (security/84-db-way-back) */

/** The image ID of a local image (`sha256:…`), or null when it is not present. Reads only. */
export async function imageId(ref: string): Promise<string | null> {
  const res = await request('GET', `/images/${encodeURIComponent(ref)}/json`);
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`image ${ref}: ${res.status}`);
  return (JSON.parse(res.body.toString()) as { Id: string }).Id;
}

/**
 * Create (not start) a container `name` (project prefix required) from a full create body;
 * labelled as a one-off of this compose project, like createLike.
 */
export async function createContainer(name: string, body: Record<string, unknown>): Promise<void> {
  guard(name);
  const labels = { 'com.docker.compose.project': PREFIX.replace(/-$/, ''), 'com.docker.compose.service': `${name}-oneoff`, 'com.docker.compose.oneoff': 'True' };
  const res = await request('POST', `/containers/create?name=${guard(name)}`, { ...body, Labels: labels });
  if (res.status !== 201) throw new Error(`create ${name}: ${res.status} ${res.body.toString()}`);
}

/** A tar of `path` in a container (running or stopped; not for a tmpfs mount). */
export async function getArchive(container: string, path: string): Promise<Buffer> {
  const res = await request('GET', `/containers/${guard(container)}/archive?path=${encodeURIComponent(path)}`);
  if (res.status !== 200) throw new Error(`archive of ${container}:${path}: ${res.status} ${res.body.toString()}`);
  return res.body;
}

/** Unpack a tar into `dir` of a container (created or stopped). */
export async function putArchive(container: string, dir: string, tar: Buffer): Promise<void> {
  const res = await new Promise<{ status: number; body: Buffer }>((resolve, reject) => {
    const req = http.request(
      { socketPath: SOCKET, method: 'PUT', path: `/containers/${guard(container)}/archive?path=${encodeURIComponent(dir)}`, headers: { 'content-type': 'application/x-tar', 'content-length': String(tar.length) }, timeout: 60_000 },
      (r) => {
        const chunks: Buffer[] = [];
        r.on('data', (c: Buffer) => chunks.push(c));
        r.on('end', () => resolve({ status: r.statusCode ?? 0, body: Buffer.concat(chunks) }));
        r.on('error', reject);
      },
    );
    req.on('error', reject);
    req.end(tar);
  });
  if (res.status !== 200) throw new Error(`put archive into ${container}:${dir}: ${res.status} ${res.body.toString()}`);
}
