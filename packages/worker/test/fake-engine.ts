/**
 * A small stand-in for the Docker Engine API on a local TCP port: container inspect,
 * exec create/start/inspect, with the hijacked raw stream that `exec start` uses.
 */
import http from 'node:http';
import type net from 'node:net';
import type { AddressInfo } from 'node:net';
import { frame } from '../src/docker/demux.js';

export interface ExecSpec {
  Cmd: string[];
  User?: string;
  Tty?: boolean;
  Privileged?: boolean;
  AttachStdin?: boolean;
  AttachStdout?: boolean;
  AttachStderr?: boolean;
  [k: string]: unknown;
}

export interface Behaviour {
  stdout?: string;
  /** Raw bytes for stdout, sent as they are. */
  stdoutRaw?: Buffer;
  stderr?: string;
  exitCode?: number;
  /** Do not answer and do not close (for timeouts). */
  hang?: boolean;
}

export class FakeEngine {
  server: http.Server;
  port = 0;
  /** name → container */
  containers = new Map<string, { id: string; running: boolean; env: string[] }>();
  execCreates: Array<{ container: string; spec: ExecSpec }> = [];
  stdinSeen: string[] = [];
  requests: string[] = [];
  behave: (spec: ExecSpec, stdin: string, raw: Buffer) => Behaviour = (spec) => ({ stdout: spec.Cmd.join(' ') });
  private execs = new Map<string, { spec: ExecSpec; exitCode: number | null; running: boolean }>();
  private counter = 0;
  private sockets = new Set<net.Socket>();

  constructor() {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    this.server.on('upgrade', (req, socket) => this.upgrade(req, socket as net.Socket));
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as AddressInfo).port;
    return `tcp://127.0.0.1:${this.port}`;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  addContainer(name: string, running = true, env: string[] = ['PATH=/usr/bin', 'DMS_RELEASE=v16.0.1', 'RELAY_PASSWORD=dummy-secret']): void {
    this.containers.set(name, { id: `id${++this.counter}`.padEnd(64, '0'), running, env });
  }

  /** Recreate: same name, new id (what a redeploy does). */
  recreate(name: string): void {
    const old = this.containers.get(name);
    this.addContainer(name, true, old?.env);
  }

  private json(res: http.ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  }

  private async body(req: http.IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = req.url ?? '';
    this.requests.push(`${req.method} ${url}`);
    let m = /^\/containers\/([^/]+)\/json$/.exec(url);
    if (req.method === 'GET' && m) {
      const name = decodeURIComponent(m[1]!);
      const c = this.containers.get(name);
      if (!c) return this.json(res, 404, { message: `No such container: ${name}` });
      return this.json(res, 200, { Id: c.id, Name: `/${name}`, State: { Running: c.running, Status: c.running ? 'running' : 'exited' }, Config: { Env: c.env } });
    }
    m = /^\/containers\/([^/]+)\/exec$/.exec(url);
    if (req.method === 'POST' && m) {
      const name = decodeURIComponent(m[1]!);
      const spec = JSON.parse(await this.body(req)) as ExecSpec;
      const c = this.containers.get(name);
      if (!c) return this.json(res, 404, { message: `No such container: ${name}` });
      if (!c.running) return this.json(res, 409, { message: `container ${c.id} is not running` });
      this.execCreates.push({ container: name, spec });
      const id = `exec${++this.counter}`;
      this.execs.set(id, { spec, exitCode: null, running: false });
      return this.json(res, 201, { Id: id });
    }
    m = /^\/exec\/([^/]+)\/json$/.exec(url);
    if (req.method === 'GET' && m) {
      const e = this.execs.get(m[1]!);
      if (!e) return this.json(res, 404, { message: 'No such exec instance' });
      return this.json(res, 200, { ExitCode: e.exitCode, Running: e.running });
    }
    return this.json(res, 404, { message: 'page not found' });
  }

  private upgrade(req: http.IncomingMessage, socket: net.Socket): void {
    const m = /^\/exec\/([^/]+)\/start$/.exec(req.url ?? '');
    this.requests.push(`${req.method} ${req.url} (upgrade)`);
    const e = m ? this.execs.get(m[1]!) : undefined;
    if (!e) {
      socket.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n');
      return;
    }
    e.running = true;
    socket.write('HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
    const stdin: Buffer[] = [];
    const finish = () => {
      const rawIn = Buffer.concat(stdin);
      const input = rawIn.toString('utf8');
      this.stdinSeen.push(input);
      const b = this.behave(e.spec, input, rawIn);
      if (b.hang) return;
      if (b.stdout) socket.write(frame(1, b.stdout));
      if (b.stdoutRaw) socket.write(frame(1, b.stdoutRaw));
      if (b.stderr) socket.write(frame(2, b.stderr));
      e.exitCode = b.exitCode ?? 0;
      e.running = false;
      socket.end();
    };
    // The request body ({"Detach":false,...}) was consumed by the HTTP parser; what
    // follows on the socket is stdin, ended by the client's half-close.
    if (e.spec.AttachStdin) {
      socket.on('data', (c: Buffer) => stdin.push(c));
      socket.on('end', finish);
    } else {
      setImmediate(finish);
    }
  }
}
