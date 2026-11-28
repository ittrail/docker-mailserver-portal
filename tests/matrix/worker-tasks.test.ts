/**
 * Rights matrix at the worker: all tasks of `TASKS` in the contract × the four
 * actor kinds, plus a domain admin outside the target's domain. Targets lie in alpha.test.
 *
 * A refused call carries valid parameters against real targets (carl@alpha.test, team@alpha.test,
 * alpha.test), so a missing check would change something; the files are compared over all
 * refused calls. An allowed call carries harmless parameters (an unknown mailbox, a target
 * already listed, a ban that does not exist) and must not be refused for its kind or scope.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTOR_KINDS, TASK_NAMES, TASKS, type Actor, type ActorKind, type TaskName } from '@mailadmin/contract';
import { passwordOf } from '../lib/fixtures.js';
import { imapLogin } from '../lib/probes.js';
import { annaAlphaBeta, benGamma, callWorker, mailboxOf, serverAdmin, snapshot, system } from '../lib/worker.js';
import { thresholdState } from '../lib/routes.js';
import { quotaFile } from '../lib/quota.js';

const CARL = 'carl@alpha.test';
const PW = 'Matrix-Worker-Pass-0001';
const ACTORS: Record<ActorKind, Actor> = {
  server_admin: serverAdmin,
  domain_admin: annaAlphaBeta,
  mailbox: mailboxOf(CARL),
  system,
};

/** Valid parameters against real targets: what a refused call carries. */
const REAL: { [T in TaskName]: unknown } = {
  'status.get': {},
  'domains.list': {},
  'mailboxes.list': { domain: 'alpha.test' },
  'mailbox.get': { address: CARL },
  'mailbox.verifyPassword': { address: CARL, password: passwordOf(CARL) },
  'mailbox.create': { address: 'matrixw@alpha.test', password: PW },
  'mailbox.setPassword': { address: CARL, password: PW },
  'mailbox.deactivate': { address: CARL },
  'mailbox.reactivate': { address: CARL },
  'mailbox.delete': { address: CARL },
  'mailbox.restore': { trashId: 'matrix-none-0000', password: PW },
  'trash.list': { domain: 'alpha.test' },
  'aliases.list': { domain: 'alpha.test' },
  'aliases.pointingTo': { address: CARL },
  'alias.addTarget': { alias: 'team@alpha.test', target: 'matrixw@external.test' },
  'alias.removeTarget': { alias: 'team@alpha.test', target: CARL },
  'dkim.get': { domain: 'alpha.test' },
  'dkim.createPending': { domain: 'alpha.test' },
  'dkim.discardPending': { domain: 'alpha.test' },
  'dkim.activatePending': { domain: 'alpha.test' },
  'fail2ban.bans.list': {},
  'fail2ban.ignores.list': {},
  'fail2ban.unban': { ip: '203.0.113.210', mode: 'permanent' },
  'fail2ban.ignore.remove': { ip: '203.0.113.211', scope: 'permanent' },
  // contract 1.2.0
  'fail2ban.settings.get': {},
  'fail2ban.settings.set': { maxRetry: 2, findTimeSeconds: 600, banTimeSeconds: 600 },
  'fail2ban.settings.reset': {},
  'profile.sign': {
    profile: '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>PayloadType</key><string>Configuration</string></dict></plist>\n',
  },
  // contract 1.3.0. `budgetBytes: null` makes it a valid call for a domain admin too
  // (rule 2: the field is required for one), so ben's refusal below is the scope's, not the field's.
  'mailbox.setQuota': { address: CARL, quotaBytes: 104_857_600, budgetBytes: null },
};

/** Harmless parameters for an allowed call: they pass the rights check and change nothing. */
function harmless(task: TaskName, kind: ActorKind): unknown {
  switch (task) {
    case 'mailbox.verifyPassword':
      return { address: CARL, password: 'Wrong-matrix-pass-0001' };
    case 'mailbox.create':
      // CONFLICT: exists; a domain admin sends the budget field, a server admin must not (rule 2)
      return kind === 'domain_admin' ? { address: CARL, password: PW, budgetBytes: null } : { address: CARL, password: PW };
    case 'mailbox.setPassword':
      // a mailbox may only target itself: the same password again; the admins an unknown mailbox
      return kind === 'mailbox' ? { address: CARL, password: passwordOf(CARL) } : { address: 'matrix-nobody@alpha.test', password: PW };
    case 'mailbox.deactivate':
    case 'mailbox.reactivate':
    case 'mailbox.delete':
      return { address: 'matrix-nobody@alpha.test' };
    case 'alias.addTarget':
      return { alias: 'team@alpha.test', target: CARL }; // CONFLICT: already listed
    case 'alias.removeTarget':
      return { alias: 'team@alpha.test', target: 'matrix-nobody@alpha.test' }; // NOT_FOUND
    case 'dkim.createPending':
    case 'dkim.activatePending':
      return { domain: 'alpha.test' }; // run in order create → discard → activate, see below
    case 'fail2ban.unban':
      return { ip: '203.0.113.212', mode: 'once' }; // no such ban: not an error, nothing changes
    case 'fail2ban.ignore.remove':
      return { ip: '203.0.113.213', scope: 'runtime' }; // NOT_FOUND
    case 'fail2ban.settings.set':
      // a real change; fail2ban.settings.reset comes right after it in TASK_NAMES and undoes it
      return { maxRetry: 6, findTimeSeconds: 604800, banTimeSeconds: 604800 };
    case 'mailbox.setQuota':
      // NOT_FOUND (rule 5); a domain admin sends the budget field, a server admin must not (rule 2)
      return kind === 'domain_admin'
        ? { address: 'matrix-nobody@alpha.test', quotaBytes: null, budgetBytes: null }
        : { address: 'matrix-nobody@alpha.test', quotaBytes: null };
    default:
      return REAL[task];
  }
}

/** Tasks that name a domain (directly or through an address); a domain admin outside it is refused. */
const DOMAIN_TARGETED = new Set<TaskName>([
  'mailboxes.list', 'mailbox.get', 'mailbox.create', 'mailbox.setPassword', 'mailbox.deactivate', 'mailbox.reactivate',
  'mailbox.delete', 'trash.list', 'aliases.list', 'aliases.pointingTo', 'alias.addTarget', 'alias.removeTarget', 'dkim.get',
  'mailbox.setQuota',
]);

test('the contract lists 29 tasks and four actor kinds (what this matrix walks)', () => {
  // 28 up to contract 1.2.0; 1.3.0 adds mailbox.setQuota
  assert.equal(TASK_NAMES.length, 29);
  assert.deepEqual([...ACTOR_KINDS].sort(), ['domain_admin', 'mailbox', 'server_admin', 'system']);
  for (const t of TASK_NAMES) assert.ok(t in REAL, `${t}: no parameters in this matrix (new task? add it)`);
});

test('every task × every actor kind: a kind not in TASKS[task].actors → FORBIDDEN_SCOPE (kind), nothing changed', async () => {
  const before = await snapshot();
  const thresholdsBefore = await thresholdState();
  const quotasBefore = await quotaFile();
  const wrong: string[] = [];
  let n = 0;
  for (const task of TASK_NAMES) {
    for (const kind of ACTOR_KINDS) {
      if (TASKS[task].actors.includes(kind)) continue;
      n++;
      const r = await callWorker(task, ACTORS[kind], REAL[task] as never);
      if (r.ok) wrong.push(`${task} as ${kind}: ran (expected FORBIDDEN_SCOPE)`);
      else if (r.error.code !== 'FORBIDDEN_SCOPE') wrong.push(`${task} as ${kind}: ${r.error.code} (expected FORBIDDEN_SCOPE)`);
      else if ((r.error.details as { reason?: string } | undefined)?.reason !== 'kind') {
        wrong.push(`${task} as ${kind}: reason ${(r.error.details as { reason?: string } | undefined)?.reason}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
  assert.deepEqual(await snapshot(), before, 'a refused task changed the accounts or alias file');
  assert.equal(await thresholdState(), thresholdsBefore, 'a refused task changed the fail2ban thresholds');
  assert.equal(await quotaFile(), quotasBefore, 'a refused task changed the quota file');
  assert.equal(await imapLogin(CARL, passwordOf(CARL)), true, "carl's password is unchanged");
  assert.ok(n > 30, `refused combinations checked: ${n}`);
});

test('v0.3 task: mailbox.setQuota is a write for the two admin kinds; a mailbox actor and the system are refused', async () => {
  assert.deepEqual([...TASKS['mailbox.setQuota'].actors].sort(), ['domain_admin', 'server_admin']);
  assert.equal(TASKS['mailbox.setQuota'].write, true);
  // the owner may not raise their own limit; the refusal names the kind (the test above checks all kinds)
  const before = await quotaFile();
  for (const actor of [mailboxOf(CARL), system]) {
    const r = await callWorker('mailbox.setQuota', actor, { address: CARL, quotaBytes: 1_073_741_824 });
    assert.equal(r.ok, false, `ran as ${actor.kind}`);
    if (!r.ok) assert.deepEqual([r.error.code, (r.error.details as { reason?: string } | undefined)?.reason], ['FORBIDDEN_SCOPE', 'kind']);
  }
  assert.equal(await quotaFile(), before);
});

test('v0.2 tasks: the thresholds belong to the server admin, profile.sign to the system; domain admin and mailbox are refused for all four', () => {
  assert.deepEqual([...TASKS['fail2ban.settings.get'].actors].sort(), ['server_admin']);
  assert.deepEqual([...TASKS['fail2ban.settings.set'].actors].sort(), ['server_admin']);
  assert.deepEqual([...TASKS['fail2ban.settings.reset'].actors].sort(), ['server_admin']);
  assert.deepEqual([...TASKS['profile.sign'].actors].sort(), ['system']);
  // the refused combinations themselves run in the test above, with real parameters
});

test('every task × every allowed actor kind: not refused (the call reaches the task itself)', async () => {
  const wrong: string[] = [];
  // DKIM in an order that leaves no trace: create → discard → activate (nothing pending)
  const order = [...TASK_NAMES].sort((a, b) => (a === 'dkim.activatePending' ? 1 : b === 'dkim.activatePending' ? -1 : 0));
  for (const task of order) {
    for (const kind of TASKS[task].actors) {
      const r = await callWorker(task, ACTORS[kind], harmless(task, kind) as never);
      if (!r.ok && (r.error.code === 'FORBIDDEN_SCOPE' || r.error.code === 'UNAUTHORIZED' || r.error.code === 'INVALID_INPUT')) {
        wrong.push(`${task} as ${kind}: ${r.error.code} ${JSON.stringify(r.error.details ?? {})}`);
      }
    }
  }
  const st = await callWorker('dkim.get', serverAdmin, { domain: 'alpha.test' });
  if (st.ok && st.result.pending) await callWorker('dkim.discardPending', serverAdmin, { domain: 'alpha.test' });
  assert.deepEqual(wrong, []);
  assert.equal(await imapLogin(CARL, passwordOf(CARL)), true);
});

test('a domain admin outside the target\'s domain (ben on alpha.test) → FORBIDDEN_SCOPE (domain) for every task that names it; domains.list shows only gamma.test', async () => {
  const before = await snapshot();
  const wrong: string[] = [];
  for (const task of TASK_NAMES) {
    if (!TASKS[task].actors.includes('domain_admin')) continue;
    if (!DOMAIN_TARGETED.has(task)) continue;
    const r = await callWorker(task, benGamma, REAL[task] as never);
    if (r.ok) wrong.push(`${task}: ran for ben on alpha.test`);
    else if (r.error.code !== 'FORBIDDEN_SCOPE' || (r.error.details as { reason?: string } | undefined)?.reason !== 'domain') {
      wrong.push(`${task}: ${r.error.code} ${JSON.stringify(r.error.details ?? {})} (expected FORBIDDEN_SCOPE domain)`);
    }
  }
  // without a domain: only his own appear
  const list = await callWorker('domains.list', benGamma, {});
  assert.ok(list.ok);
  assert.deepEqual(list.result.map((d) => d.name).sort(), ['gamma.test']);
  const all = await callWorker('mailboxes.list', benGamma, {});
  assert.ok(all.ok);
  assert.equal(all.result.every((m) => m.domain === 'gamma.test'), true);
  const quotasBefore = await quotaFile();
  const covered = TASK_NAMES.filter((t) => TASKS[t].actors.includes('domain_admin')).filter((t) => !DOMAIN_TARGETED.has(t));
  assert.deepEqual(covered, ['domains.list'], 'every domain-admin task except domains.list names a domain');
  assert.deepEqual(wrong, []);
  assert.deepEqual(await snapshot(), before);
  assert.equal(await quotaFile(), quotasBefore, "ben's refused setQuota changed the quota file");
});

test('a mailbox actor on another mailbox → FORBIDDEN_SCOPE (not_self) for the tasks it may call', async () => {
  for (const task of TASK_NAMES.filter((t) => TASKS[t].actors.includes('mailbox'))) {
    const params = task === 'mailbox.get' ? { address: 'dana@alpha.test' } : { address: 'dana@alpha.test', password: PW };
    const r = await callWorker(task, mailboxOf(CARL), params as never);
    assert.equal(r.ok, false, `${task} for another mailbox ran`);
    if (!r.ok) {
      assert.equal(r.error.code, 'FORBIDDEN_SCOPE', task);
      assert.equal((r.error.details as { reason?: string } | undefined)?.reason, 'not_self', task);
    }
  }
  assert.equal(await imapLogin('dana@alpha.test', passwordOf('dana@alpha.test')), true);
});
