import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTOR_KINDS, TASKS, TASK_NAMES, type Actor, type ActorKind, type TaskName } from '@mailadmin/contract';
import { createRegistry, type Handler, type Handlers } from '../../src/tasks/registry.js';
import { TaskError } from '../../src/http/errors.js';
import { loadConfig } from '../../src/config.js';
import { createLogger } from '../../src/log.js';
import { FakeShell } from '../fake-shell.js';

const TOKEN = 'x'.repeat(40);
const PW = 'Correct-Horse-9';

const actors: Record<ActorKind, Actor> = {
  server_admin: { kind: 'server_admin', id: 'root@ops.test', ip: '198.51.100.7' },
  domain_admin: { kind: 'domain_admin', id: 'anna@alpha.test', domains: ['alpha.test'], protectedAddresses: ['boss@alpha.test'], ip: '198.51.100.8' },
  mailbox: { kind: 'mailbox', id: 'carl@alpha.test', ip: '198.51.100.9' },
  system: { kind: 'system', id: 'portal' },
};

/** Parameters that are valid and inside the scope of every actor kind that may call the task. */
function paramsFor(name: TaskName): Record<string, unknown> {
  switch (name) {
    case 'status.get':
    case 'domains.list':
    case 'fail2ban.ignores.list':
      return {};
    case 'mailboxes.list':
    case 'trash.list':
    case 'aliases.list':
      return { domain: 'alpha.test' };
    case 'mailbox.get':
    case 'mailbox.deactivate':
    case 'mailbox.reactivate':
    case 'mailbox.delete':
    case 'aliases.pointingTo':
      return { address: 'carl@alpha.test' };
    case 'mailbox.verifyPassword':
    case 'mailbox.create':
    case 'mailbox.setPassword':
      return { address: 'carl@alpha.test', password: PW };
    case 'mailbox.restore':
      return { trashId: '20261125-abcdefgh', password: PW };
    case 'mailbox.setQuota':
      return { address: 'carl@alpha.test', quotaBytes: 10 * 1024 * 1024 };
    case 'alias.addTarget':
    case 'alias.removeTarget':
      return { alias: 'sales@alpha.test', target: 'carl@alpha.test' };
    case 'dkim.get':
    case 'dkim.createPending':
    case 'dkim.discardPending':
    case 'dkim.activatePending':
      return { domain: 'alpha.test' };
    case 'fail2ban.bans.list':
      return { page: 1 };
    case 'fail2ban.unban':
      return { ip: '203.0.113.5', mode: 'once' };
    case 'fail2ban.ignore.remove':
      return { ip: '203.0.113.5', scope: 'runtime' };
    case 'fail2ban.settings.get':
    case 'fail2ban.settings.reset':
      return {};
    case 'fail2ban.settings.set':
      return { maxRetry: 10, findTimeSeconds: 3600, banTimeSeconds: 7200 };
    case 'profile.sign':
      return { profile: '<?xml version="1.0"?>\n<plist version="1.0"><dict><key>PayloadType</key><string>Configuration</string></dict></plist>\n' };
  }
}

function setup(env: Record<string, string> = {}, override: Partial<Handlers> = {}) {
  const calls: Array<{ name: string; params: unknown; actor: Actor }> = [];
  const lines: string[] = [];
  const log = createLogger('debug', (l) => lines.push(l));
  const handlers = {} as Record<TaskName, Handler<TaskName>>;
  for (const name of TASK_NAMES) {
    handlers[name] = async (ctx, params) => {
      calls.push({ name, params, actor: ctx.actor });
      return { handled: name } as never;
    };
  }
  Object.assign(handlers, override);
  const config = loadConfig({ WORKER_TOKEN: TOKEN, MAILSERVER_CONTAINER: 'mailadmin-wdev-mailserver-1', WORKER_READ_ONLY: 'false', ...env });
  const run = createRegistry(handlers as Handlers, { shell: new FakeShell(), config, log });
  const trail = () => lines.map((l) => JSON.parse(l)).filter((o) => o.msg === 'task');
  return { run, calls, lines, trail };
}

async function expectError(p: Promise<unknown>, code: string, details?: Record<string, unknown>): Promise<TaskError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof TaskError, String(e));
    assert.equal(e.code, code, e.message);
    if (details) for (const [k, v] of Object.entries(details)) assert.equal(e.details?.[k], v, k);
    return e;
  }
  assert.fail(`expected ${code}`);
}

test('29 tasks × 4 actor kinds: allowed exactly where TASKS says, else FORBIDDEN_SCOPE kind, handler not called', async () => {
  assert.equal(TASK_NAMES.length, 29);
  for (const name of TASK_NAMES) {
    for (const kind of ACTOR_KINDS) {
      const { run, calls } = setup();
      const body = { actor: actors[kind], params: paramsFor(name) };
      if (TASKS[name].actors.includes(kind)) {
        assert.deepEqual(await run(name, body, 'r'), { handled: name }, `${name} as ${kind}`);
        assert.equal(calls.length, 1);
      } else {
        await expectError(run(name, body, 'r'), 'FORBIDDEN_SCOPE', { reason: 'kind' });
        assert.equal(calls.length, 0, `${name} as ${kind}`);
      }
    }
  }
});

test('unknown task name → UNKNOWN_TASK', async () => {
  const { run } = setup();
  await expectError(run('mailbox.format', { actor: actors.server_admin, params: {} }, 'r'), 'UNKNOWN_TASK');
  await expectError(run('__proto__', { actor: actors.server_admin, params: {} }, 'r'), 'UNKNOWN_TASK');
});

test('domain admin of alpha.test: other domain → domain; protected → protected; catch-all → catch_all', async () => {
  const { run, calls } = setup();
  const anna = actors.domain_admin;
  await expectError(run('mailbox.setPassword', { actor: anna, params: { address: 'x@gamma.test', password: PW } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  await expectError(run('mailbox.setPassword', { actor: anna, params: { address: 'boss@alpha.test', password: PW } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  await expectError(run('alias.addTarget', { actor: anna, params: { alias: '@alpha.test', target: 'carl@alpha.test' } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'catch_all' });
  await expectError(run('alias.removeTarget', { actor: anna, params: { alias: '@alpha.test', target: 'carl@alpha.test' } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'catch_all' });
  await expectError(run('alias.addTarget', { actor: anna, params: { alias: 'boss@alpha.test', target: 'x@ext.test' } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  await expectError(run('mailboxes.list', { actor: anna, params: { domain: 'beta.test' } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  await expectError(run('dkim.get', { actor: anna, params: { domain: 'beta.test' } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  assert.equal(calls.length, 0);
  // Reading a protected mailbox is allowed.
  await run('mailbox.get', { actor: anna, params: { address: 'boss@alpha.test' } }, 'r');
  assert.equal(calls.length, 1);
});

test('mailbox actor may only target itself', async () => {
  const { run, calls } = setup();
  await expectError(run('mailbox.setPassword', { actor: actors.mailbox, params: { address: 'dora@alpha.test', password: PW } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'not_self' });
  await expectError(run('mailbox.verifyPassword', { actor: actors.mailbox, params: { address: 'dora@alpha.test', password: PW } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'not_self' });
  await run('mailbox.setPassword', { actor: { kind: 'mailbox', id: ' Carl@Alpha.Test ' }, params: { address: 'CARL@alpha.test', password: PW } }, 'r');
  assert.equal(calls.length, 1);
});

test('mixed case and spaces never slip past protection; the handler sees the normal form', async () => {
  const { run, calls } = setup();
  const anna = actors.domain_admin;
  await expectError(run('mailbox.setPassword', { actor: anna, params: { address: ' Boss@Alpha.TEST ', password: PW } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  await expectError(run('mailbox.delete', { actor: anna, params: { address: 'BOSS@alpha.test' } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  await expectError(run('alias.addTarget', { actor: anna, params: { alias: ' BOSS@ALPHA.TEST', target: 'x@ext.test' } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  // A protected list given in mixed case by the portal is normalized as well.
  const sloppy = { ...anna, protectedAddresses: [' BOSS@Alpha.Test'] };
  await expectError(run('mailbox.deactivate', { actor: sloppy, params: { address: 'boss@alpha.test' } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  await expectError(run('mailbox.create', { actor: anna, params: { address: 'x@Gamma.Test', password: PW } }, 'r'), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  assert.equal(calls.length, 0);
  await run('mailbox.setPassword', { actor: anna, params: { address: ' X@Alpha.Test', password: PW } }, 'r');
  assert.deepEqual(calls[0]!.params, { address: 'x@alpha.test', password: PW });
});

test('read-only on: every write task → READ_ONLY, reads and verifyPassword reach their handler', async () => {
  const { run, calls } = setup({ WORKER_READ_ONLY: 'true' });
  for (const name of TASK_NAMES) {
    const kind = TASKS[name].actors[0]!;
    const body = { actor: actors[kind], params: paramsFor(name) };
    if (TASKS[name].write) {
      await expectError(run(name, body, 'r'), 'READ_ONLY');
    } else {
      await run(name, body, 'r');
    }
  }
  const reached = calls.map((c) => c.name).sort();
  assert.deepEqual(reached, TASK_NAMES.filter((n) => !TASKS[n].write).sort());
  assert.ok(reached.includes('mailbox.verifyPassword'));
  assert.ok(reached.includes('profile.sign'));
  assert.ok(reached.includes('fail2ban.settings.get'));
});

test('extra fields and short passwords → INVALID_INPUT without the password in the message', async () => {
  const { run, calls } = setup();
  await expectError(run('mailbox.get', { actor: actors.server_admin, params: { address: 'x@alpha.test' }, extra: 1 }, 'r'), 'INVALID_INPUT');
  const e = await expectError(run('mailbox.setPassword', { actor: actors.server_admin, params: { address: 'x@alpha.test', password: 'Elevenchars' } }, 'r'), 'INVALID_INPUT', { field: 'password' });
  assert.ok(!e.message.includes('Elevenchars'));
  assert.equal(calls.length, 0);
});

test('trail: one task line per write (ok, FORBIDDEN_SCOPE, READ_ONLY); none for reads; never the password', async () => {
  {
    const { run, trail, lines } = setup();
    await run('mailbox.setPassword', { actor: actors.server_admin, params: { address: 'X@Alpha.Test', password: PW } }, 'req-1');
    await expectError(run('mailbox.setPassword', { actor: actors.domain_admin, params: { address: 'x@gamma.test', password: PW } }, 'req-2'), 'FORBIDDEN_SCOPE');
    await run('mailboxes.list', { actor: actors.server_admin, params: {} }, 'req-3');
    await run('mailbox.verifyPassword', { actor: actors.mailbox, params: { address: 'carl@alpha.test', password: PW } }, 'req-4');
    const t = trail();
    assert.equal(t.length, 2);
    assert.equal(t[0].task, 'mailbox.setPassword');
    assert.equal(t[0].outcome, 'ok');
    assert.equal(t[0].target, 'x@alpha.test');
    assert.equal(t[0].actorKind, 'server_admin');
    assert.equal(t[0].actorId, 'root@ops.test');
    assert.equal(t[0].ip, '198.51.100.7');
    assert.equal(t[0].reqId, 'req-1');
    assert.equal(typeof t[0].ms, 'number');
    assert.equal(t[1].outcome, 'FORBIDDEN_SCOPE');
    assert.equal(t[1].target, 'x@gamma.test');
    assert.equal(t[1].actorKind, 'domain_admin');
    for (const l of lines) assert.ok(!l.includes(PW), l);
  }
  {
    const { run, trail, lines } = setup({ WORKER_READ_ONLY: 'true' });
    await expectError(run('mailbox.setPassword', { actor: actors.server_admin, params: { address: 'x@alpha.test', password: PW } }, 'req-5'), 'READ_ONLY');
    const t = trail();
    assert.equal(t.length, 1);
    assert.equal(t[0].outcome, 'READ_ONLY');
    assert.equal(t[0].target, 'x@alpha.test');
    for (const l of lines) assert.ok(!l.includes(PW));
  }
  {
    // A write refused for invalid input still leaves one line, without a target.
    const { run, trail, lines } = setup();
    await expectError(run('mailbox.create', { actor: actors.server_admin, params: { address: 'x@alpha.test', password: 'short' } }, 'req-6'), 'INVALID_INPUT');
    const t = trail();
    assert.equal(t.length, 1);
    assert.equal(t[0].outcome, 'INVALID_INPUT');
    assert.equal(t[0].target, null);
    assert.equal(t[0].actorKind, 'server_admin');
    for (const l of lines) assert.ok(!l.includes('short"'));
  }
});

test('a handler failure is reported as its code in the trail; a plain Error becomes INTERNAL', async () => {
  const { run, trail } = setup({}, {
    'mailbox.deactivate': async () => { throw new TaskError('CONFLICT', 'already deactivated'); },
    'mailbox.reactivate': async () => { throw new Error('bug'); },
  });
  await expectError(run('mailbox.deactivate', { actor: actors.server_admin, params: { address: 'x@alpha.test' } }, 'r'), 'CONFLICT');
  await assert.rejects(run('mailbox.reactivate', { actor: actors.server_admin, params: { address: 'x@alpha.test' } }, 'r'), /bug/);
  assert.deepEqual(trail().map((t) => t.outcome), ['CONFLICT', 'INTERNAL']);
});

test('writes go through the queue: two writes run one after the other; a read during a write does not wait', async () => {
  const events: string[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const { run } = setup({}, {
    'mailbox.deactivate': async () => { events.push('w1:start'); await gate; events.push('w1:end'); return {} as never; },
    'mailbox.reactivate': async () => { events.push('w2:start'); events.push('w2:end'); return {} as never; },
    'mailboxes.list': async () => { events.push('read'); return [] as never; },
  });
  const w1 = run('mailbox.deactivate', { actor: actors.server_admin, params: { address: 'x@alpha.test' } }, 'r');
  const w2 = run('mailbox.reactivate', { actor: actors.server_admin, params: { address: 'x@alpha.test' } }, 'r');
  await new Promise((r) => setTimeout(r, 10));
  await run('mailboxes.list', { actor: actors.server_admin, params: {} }, 'r');
  assert.deepEqual(events, ['w1:start', 'read']);
  release();
  await Promise.all([w1, w2]);
  assert.deepEqual(events, ['w1:start', 'read', 'w1:end', 'w2:start', 'w2:end']);
});

test('delete breaker: the eleventh delete within the hour → LIMIT_EXCEEDED; a failed delete does not count', async () => {
  let fail = false;
  const { run, calls } = setup({ MAX_DELETES_PER_HOUR: '3' }, {
    'mailbox.delete': async () => {
      calls.push({ name: 'mailbox.delete', params: {}, actor: actors.system });
      if (fail) throw new TaskError('NOT_FOUND', 'no such mailbox');
      return {} as never;
    },
  });
  const del = () => run('mailbox.delete', { actor: actors.server_admin, params: { address: 'x@alpha.test' } }, 'r');
  await del();
  fail = true;
  await expectError(del(), 'NOT_FOUND');
  fail = false;
  await del();
  await del();
  await expectError(del(), 'LIMIT_EXCEEDED');
  // The refused one never reached the handler.
  assert.equal(calls.length, 4);
});
