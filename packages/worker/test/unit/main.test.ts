import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { start } from '../../src/main.js';
import { FakeShell } from '../fake-shell.js';
import { TOKEN } from '../helpers.js';

const MAIN = path.resolve(__dirname, '..', '..', 'src', 'main.js');

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function run(env: Record<string, string>): { done: Promise<{ code: number | null; out: string }>; child: ReturnType<typeof spawn>; output: () => string } {
  let out = '';
  const child = spawn(process.execPath, [MAIN], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  const done = new Promise<{ code: number | null; out: string }>((resolve) => child.on('exit', (code) => resolve({ code, out })));
  return { done, child, output: () => out };
}

const CONTAINER = 'mailadmin-wdev-mailserver-1';

test('a bad configuration: one log line, exit 1, no secret in it', async () => {
  const { done } = run({ WORKER_TOKEN: 'short-secret-value', MAILSERVER_CONTAINER: CONTAINER });
  const { code, out } = await done;
  assert.equal(code, 1);
  const lines = out.trim().split('\n');
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]!);
  assert.equal(entry.level, 'error');
  assert.ok(!out.includes('short-secret-value'));
});

test('MAILSERVER_CONTAINER missing: exit 1 with one log line naming it', async () => {
  const { code, out } = await run({ WORKER_TOKEN: TOKEN }).done;
  assert.equal(code, 1);
  const lines = out.trim().split('\n');
  assert.equal(lines.length, 1, out);
  const entry = JSON.parse(lines[0]!);
  assert.equal(entry.level, 'error');
  assert.equal(entry.msg, 'worker not started');
  assert.match(entry.reason, /MAILSERVER_CONTAINER/);
  assert.match(entry.reason, /required/);
});

test('MAILSERVER_CONTAINER set but invalid: exit 1, one line naming variable and reason', async () => {
  const { code, out } = await run({ WORKER_TOKEN: TOKEN, MAILSERVER_CONTAINER: 'a;b' }).done;
  assert.equal(code, 1);
  const lines = out.trim().split('\n');
  assert.equal(lines.length, 1, out);
  assert.match(JSON.parse(lines[0]!).reason, /MAILSERVER_CONTAINER is not a valid container name/);
});

test('the process answers /healthz and status.get without a Docker socket, and stops on SIGTERM', async (t) => {
  const port = await freePort();
  const p = run({ WORKER_TOKEN: TOKEN, MAILSERVER_CONTAINER: CONTAINER, PORT: String(port), DOCKER_SOCKET: '/nonexistent/docker.sock', WORKER_READ_ONLY: 'true' });
  t.after(() => p.child.kill('SIGKILL'));
  let health: Response | null = null;
  for (let i = 0; i < 100 && !health; i++) {
    health = await fetch(`http://127.0.0.1:${port}/healthz`).catch(() => null);
    if (!health) await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(health, p.output());
  assert.equal(health!.status, 200);
  const res = await fetch(`http://127.0.0.1:${port}/v1/tasks/status.get`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ actor: { kind: 'system', id: 'portal' }, params: {} }),
  });
  const body = (await res.json()) as { ok: boolean; result: { mailserver: { reachable: boolean; running: boolean }; worker: { readOnly: boolean } } };
  assert.equal(body.ok, true);
  assert.equal(body.result.mailserver.reachable, false);
  assert.equal(body.result.worker.readOnly, true);
  assert.ok(!p.output().includes(TOKEN));
  if (process.platform !== 'win32') {
    p.child.kill('SIGTERM');
    const { code } = await p.done;
    assert.equal(code, 0);
    assert.match(p.output(), /worker stopped/);
  }
});

test('start(): read-only warning at start; stop() closes the server', async () => {
  const lines: string[] = [];
  const port = await freePort();
  const r = await start({ WORKER_TOKEN: TOKEN, MAILSERVER_CONTAINER: CONTAINER, PORT: String(port) },{ shell: new FakeShell(), write: (l) => lines.push(l) });
  assert.ok(lines.some((l) => l.includes('read-only mode')));
  assert.equal(r.config.readOnly, true);
  await r.stop();
  assert.equal(r.server.listening, false);
});
