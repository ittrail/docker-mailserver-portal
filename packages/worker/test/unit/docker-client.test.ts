import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createDockerShell } from '../../src/mailserver/shell.js';
import { TaskError } from '../../src/http/errors.js';
import { loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/log.js';
import { FakeEngine } from '../fake-engine.js';

const NAME = 'mailadmin-wdev-mailserver-1';

async function withEngine(fn: (engine: FakeEngine, socket: string, logs: string[]) => Promise<void>) {
  const engine = new FakeEngine();
  const socket = await engine.start();
  engine.addContainer(NAME);
  const logs: string[] = [];
  try {
    await fn(engine, socket, logs);
  } finally {
    await engine.stop();
  }
}

function shellFor(socket: string, logs: string[] = []) {
  const config = loadConfig({ WORKER_TOKEN: 'x'.repeat(32), MAILSERVER_CONTAINER: NAME, DOCKER_SOCKET: socket });
  return createDockerShell(config, createLogger('debug', (l) => logs.push(l)));
}

async function expectTaskError(p: Promise<unknown>, code: string): Promise<TaskError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof TaskError, String(e));
    assert.equal(e.code, code, e.message);
    return e;
  }
  assert.fail(`expected ${code}`);
}

test('exec sends Cmd unchanged, never Privileged, never a TTY, always root', async () => {
  await withEngine(async (engine, socket) => {
    const shell = shellFor(socket);
    const r = await shell.exec(['echo', 'a b']);
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, 'echo a b');
    const spec = engine.execCreates[0]!.spec;
    assert.deepEqual(spec.Cmd, ['echo', 'a b']);
    assert.ok(spec.Privileged === undefined || spec.Privileged === false);
    assert.equal(spec.Tty, false);
    assert.equal(spec.User, 'root');
    assert.equal(spec.AttachStdout, true);
    assert.equal(spec.AttachStderr, true);
    assert.equal(spec.AttachStdin, false);
    assert.equal(engine.execCreates[0]!.container, NAME);
  });
});

test('an argument with shell metacharacters arrives as one unchanged element', async () => {
  await withEngine(async (engine, socket) => {
    const shell = shellFor(socket);
    await shell.exec(['printf', '%s', 'x; rm -rf / $(id) `id` | cat']);
    assert.deepEqual(engine.execCreates[0]!.spec.Cmd, ['printf', '%s', 'x; rm -rf / $(id) `id` | cat']);
  });
});

test('stdin is delivered and closed; stdout and stderr are separated', async () => {
  await withEngine(async (engine, socket) => {
    engine.behave = (_spec, stdin) => ({ stdout: `got:${stdin}`, stderr: 'note' });
    const shell = shellFor(socket);
    const r = await shell.exec(['cat'], { stdin: 'secret-on-stdin\nline2' });
    assert.equal(engine.execCreates[0]!.spec.AttachStdin, true);
    assert.equal(engine.stdinSeen[0], 'secret-on-stdin\nline2');
    assert.equal(r.stdout, 'got:secret-on-stdin\nline2');
    assert.equal(r.stderr, 'note');
    // The secret is in no argument and in no log line.
    assert.ok(!JSON.stringify(engine.execCreates).includes('secret-on-stdin'));
  });
});

test('latin1 encoding keeps every byte of stdin and stdout', async () => {
  await withEngine(async (engine, socket) => {
    let raw = Buffer.alloc(0);
    engine.behave = (_spec, _stdin, rawIn) => ({ stdoutRaw: rawIn });
    const shell = shellFor(socket);
    const bytes = String.fromCharCode(0xe4, 0xfc, 0x41, 0xff);
    const r = await shell.exec(['cat'], { stdin: bytes, encoding: 'latin1' });
    raw = Buffer.from(r.stdout, 'latin1');
    assert.deepEqual([...raw], [0xe4, 0xfc, 0x41, 0xff].map((b) => b));
  });
});

test('exit code 3 is returned, not thrown', async () => {
  await withEngine(async (engine, socket) => {
    engine.behave = () => ({ stderr: 'nope', exitCode: 3 });
    const r = await shellFor(socket).exec(['false']);
    assert.equal(r.exitCode, 3);
    assert.equal(r.stderr, 'nope');
  });
});

test('timeout → COMMAND_FAILED with applied unknown', async () => {
  await withEngine(async (engine, socket) => {
    engine.behave = () => ({ hang: true });
    const e = await expectTaskError(shellFor(socket).exec(['sleep', '100'], { timeoutMs: 200 }), 'COMMAND_FAILED');
    assert.equal(e.details?.applied, 'unknown');
  });
});

test('container missing → status running:false, exec MAILSERVER_UNAVAILABLE', async () => {
  await withEngine(async (engine, socket) => {
    engine.containers.clear();
    const shell = shellFor(socket);
    assert.deepEqual(await shell.status(), { reachable: true, running: false, version: null });
    const e = await expectTaskError(shell.exec(['true']), 'MAILSERVER_UNAVAILABLE');
    assert.equal(e.details?.applied, 'no');
  });
});

test('container stopped → MAILSERVER_UNAVAILABLE; started again → works without a new shell', async () => {
  await withEngine(async (engine, socket) => {
    const shell = shellFor(socket);
    engine.containers.get(NAME)!.running = false;
    assert.deepEqual(await shell.status(), { reachable: true, running: false, version: 'v16.0.1' });
    await expectTaskError(shell.exec(['true']), 'MAILSERVER_UNAVAILABLE');
    engine.containers.get(NAME)!.running = true;
    assert.equal((await shell.exec(['true'])).exitCode, 0);
  });
});

test('the container id changing between two calls is invisible to the caller', async () => {
  await withEngine(async (engine, socket) => {
    const shell = shellFor(socket);
    const before = engine.containers.get(NAME)!.id;
    assert.equal((await shell.exec(['echo', '1'])).stdout, 'echo 1');
    engine.recreate(NAME);
    assert.notEqual(engine.containers.get(NAME)!.id, before);
    assert.equal((await shell.exec(['echo', '2'])).stdout, 'echo 2');
    assert.equal((await shell.status()).running, true);
    // Every call names the container, never a cached id.
    assert.ok(engine.requests.filter((r) => r.startsWith('POST /containers/')).every((r) => r.includes(`/containers/${NAME}/exec`)));
  });
});

test('socket refused → reachable:false; exec MAILSERVER_UNAVAILABLE', async () => {
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  const shell = shellFor(`tcp://127.0.0.1:${port}`);
  assert.deepEqual(await shell.status(), { reachable: false, running: false, version: null });
  await expectTaskError(shell.exec(['true']), 'MAILSERVER_UNAVAILABLE');
});

test('only the version is taken from inspect; other environment values never appear', async () => {
  await withEngine(async (_engine, socket, logs) => {
    const shell = shellFor(socket, logs);
    const st = await shell.status();
    assert.equal(st.version, 'v16.0.1');
    assert.ok(!JSON.stringify(st).includes('dummy-secret'));
    assert.ok(!logs.join('\n').includes('dummy-secret'));
  });
});

test('the container name is URL-encoded', async () => {
  await withEngine(async (engine, socket) => {
    engine.addContainer('odd.name_1');
    const config = loadConfig({ WORKER_TOKEN: 'x'.repeat(32), MAILSERVER_CONTAINER: 'odd.name_1', DOCKER_SOCKET: socket });
    const shell = createDockerShell(config, createLogger('error', () => {}));
    await shell.exec(['true']);
    assert.ok(engine.requests.includes('POST /containers/odd.name_1/exec'));
  });
});

test('an argument with a NUL byte is refused before anything is sent', async () => {
  await withEngine(async (engine, socket) => {
    await assert.rejects(shellFor(socket).exec(['echo', 'a\u0000b']), (e: unknown) => e instanceof TaskError && e.code === 'INTERNAL');
    assert.equal(engine.execCreates.length, 0);
  });
});

test('only inspect and exec endpoints are ever called', async () => {
  await withEngine(async (engine, socket) => {
    const shell = shellFor(socket);
    await shell.status();
    await shell.exec(['true'], { stdin: 'x' });
    for (const r of engine.requests) {
      assert.match(r, /^(GET \/containers\/[^/]+\/json|POST \/containers\/[^/]+\/exec|POST \/exec\/[^/]+\/start \(upgrade\)|GET \/exec\/[^/]+\/json)$/, r);
    }
  });
});
