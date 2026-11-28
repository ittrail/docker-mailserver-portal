/**
 * Worker contract: status.get, domains.list, mailboxes.list, mailbox.get — against the
 * seeded mailserver (tests/stack/seed). Needs the workers (tests/run.sh contract).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TASK_NAMES } from '@mailadmin/contract';
import { MAILBOXES } from '../lib/fixtures.js';
import { annaAlphaBeta, benGamma, callTaskPath, callWorker, err, expectedRedirect, mailboxOf, ok, serverAdmin, system } from '../lib/worker.js';
import { mailserverFile } from '../lib/probes.js';
import { MS } from '../lib/fixtures.js';

const seededIn = (domain: string) => MAILBOXES.filter((m) => m.address.endsWith(`@${domain}`)).map((m) => m.address).sort();

test('status.get (server_admin, system): worker settings and the mailserver version v16.0.1', async () => {
  for (const actor of [serverAdmin, system]) {
    const s = ok(await callWorker('status.get', actor, {}));
    assert.equal(s.worker.readOnly, false);
    assert.equal(s.worker.maxDeletesPerHour, 1000);
    assert.equal(s.worker.trashRetentionDays, 14);
    assert.equal(typeof s.worker.version, 'string');
    assert.equal(s.mailserver.container, 'mailadmin-test-mailserver-1');
    assert.equal(s.mailserver.reachable, true);
    assert.equal(s.mailserver.running, true);
    assert.match(s.mailserver.version ?? '', /16\.0\.1/);
  }
});

test('status.get: domain_admin and mailbox → FORBIDDEN_SCOPE (kind)', async () => {
  err(await callWorker('status.get', annaAlphaBeta, {}), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('status.get', mailboxOf('carl@alpha.test'), {}), 'FORBIDDEN_SCOPE', { reason: 'kind' });
});

test('every task in the contract is known to the worker (no UNKNOWN_TASK); an unknown name is UNKNOWN_TASK', async () => {
  for (const name of TASK_NAMES) {
    const r = await callTaskPath(`/v1/tasks/${name}`, { actor: { kind: 'mailbox', id: 'nobody@nowhere.test' }, params: {} });
    assert.equal(!r.ok && r.error.code === 'UNKNOWN_TASK', false, name);
  }
  const r = await callTaskPath('/v1/tasks/mailbox.explode', { actor: serverAdmin, params: {} });
  err(r, 'UNKNOWN_TASK');
});

test('domains.list (server_admin): every domain of both files; counts equal the mailserver files; catch-all targets as seeded', async () => {
  const list = ok(await callWorker('domains.list', serverAdmin, {}));
  const by = new Map(list.map((d) => [d.name, d]));
  for (const d of ['alpha.test', 'beta.test', 'gamma.test', 'zeta.test', 'eta.test', 'theta.test', 'iota.test', 'kappa.test', 'mu.test', 'lambda.test', 'portal.test', 'ops.test']) {
    assert.ok(by.has(d), `${d} missing`);
  }
  // Counted from the files at this moment (other test files add mailboxes and aliases, so a
  // second run on the same stack sees other numbers than the seed).
  const accounts = (await mailserverFile(MS.accounts)).split('\n').filter(Boolean).map((l) => l.split('|')[0] ?? '');
  const virtualKeys = (await mailserverFile(MS.virtual)).split('\n').map((l) => l.trim().split(/\s+/)[0] ?? '').filter((k) => k && !k.startsWith('#'));
  const domainOf = (a: string) => a.slice(a.lastIndexOf('@') + 1);
  for (const d of list) {
    assert.equal(d.mailboxes, accounts.filter((a) => domainOf(a) === d.name).length, `${d.name} mailboxes`);
    assert.equal(d.aliases, virtualKeys.filter((k) => domainOf(k) === d.name).length, `${d.name} aliases`);
    assert.ok(Number.isInteger(d.deactivated) && d.deactivated >= 0);
  }
  assert.ok((by.get('beta.test')?.mailboxes ?? 0) >= 9);
  assert.deepEqual(by.get('beta.test')?.catchAllTargets, ['dora@beta.test']);
  assert.equal(by.get('zeta.test')?.mailboxes, 0);
  assert.deepEqual(by.get('zeta.test')?.catchAllTargets, ['carl@alpha.test']);
  assert.equal(by.get('alpha.test')?.catchAllTargets, null);
  assert.deepEqual(by.get('theta.test')?.catchAllTargets, ['carl@alpha.test']);
  assert.equal(by.get('kappa.test')?.dkimActiveSelector, null);
  assert.equal(by.get('alpha.test')?.dkimActiveSelector, 'mail');
  assert.equal(by.get('alpha.test')?.dkimHasPending, false);
  // external.test is only a forwarding target, not a domain of this server
  assert.equal(by.has('external.test'), false);
});

test('domains.list (domain_admin, system): anna sees exactly alpha and beta; system sees all', async () => {
  const anna = ok(await callWorker('domains.list', annaAlphaBeta, {}));
  assert.deepEqual(anna.map((d) => d.name).sort(), ['alpha.test', 'beta.test']);
  const sys = ok(await callWorker('domains.list', system, {}));
  assert.ok(sys.length >= 12);
  err(await callWorker('domains.list', mailboxOf('carl@alpha.test'), {}), 'FORBIDDEN_SCOPE', { reason: 'kind' });
});

test('mailboxes.list: all seeded mailboxes (server_admin), one domain, domain_admin scope', async () => {
  const all = ok(await callWorker('mailboxes.list', serverAdmin, {}));
  const accounts = (await mailserverFile(MS.accounts)).split('\n').filter(Boolean).map((l) => l.split('|')[0]);
  for (const a of accounts) assert.ok(all.some((m) => m.address === a), `${a} missing`);
  const beta = ok(await callWorker('mailboxes.list', serverAdmin, { domain: 'beta.test' }));
  // active = exactly the beta lines of the accounts file; every seeded one is there
  assert.deepEqual(beta.filter((m) => m.status === 'active').map((m) => m.address).sort(), accounts.filter((a) => a?.endsWith('@beta.test')).sort());
  for (const a of seededIn('beta.test')) assert.ok(beta.some((m) => m.address === a), `${a} missing`);
  for (const m of beta) {
    assert.equal(m.domain, 'beta.test');
    assert.ok(m.status === 'active' || m.status === 'deactivated');
    assert.ok(m.usedBytes === null || (Number.isInteger(m.usedBytes) && m.usedBytes >= 0));
    assert.equal(m.quotaBytes, null);
  }
  // alias dummy users of the image (F11/F13: team@alpha.test, info@beta.test …) are not mailboxes
  assert.equal(all.some((m) => m.address === 'team@alpha.test' || m.address === 'info@beta.test'), false);
  assert.equal(all.filter((m) => m.address === 'frida@beta.test').length, 1);
  const anna = ok(await callWorker('mailboxes.list', annaAlphaBeta, {}));
  assert.deepEqual([...new Set(anna.map((m) => m.domain))].sort(), ['alpha.test', 'beta.test']);
  err(await callWorker('mailboxes.list', annaAlphaBeta, { domain: 'gamma.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  err(await callWorker('mailboxes.list', serverAdmin, { domain: 'not a domain' }), 'INVALID_INPUT');
});

test('mailboxes.list: redirectedTo (contract 1.1.0) is set on every mailbox and follows the alias file', async () => {
  const all = ok(await callWorker('mailboxes.list', serverAdmin, {}));
  const virtual = await mailserverFile(MS.virtual);
  for (const m of all) {
    assert.notEqual(m.redirectedTo, undefined, `${m.address}: redirectedTo missing (the worker always sets it)`);
    assert.deepEqual(m.redirectedTo, expectedRedirect(virtual, m.address), m.address);
  }
  const of = (a: string) => all.find((m) => m.address === a)?.redirectedTo;
  // seeded shapes (docs/dms-notes.md F5): behind the catch-all, the catch-all target, an identity
  // line, a forward without copy, a domain without catch-all, the domain's only mailbox as target
  assert.deepEqual(of('kim@beta.test'), ['dora@beta.test']);
  assert.equal(of('dora@beta.test'), null);
  assert.equal(of('hans@beta.test'), null);
  assert.deepEqual(of('frida@beta.test'), ['gert@beta.test']);
  assert.equal(of('carl@alpha.test'), null);
  assert.deepEqual(of('solo@theta.test'), ['carl@alpha.test']);
  assert.equal(of('only@iota.test'), null);
  assert.deepEqual(of('second@kappa.test'), ['first@kappa.test']);
  assert.deepEqual(ok(await callWorker('mailbox.get', serverAdmin, { address: 'kim@beta.test' })).redirectedTo, ['dora@beta.test']);
});

test('mailbox.get: admins in scope, the mailbox itself; others refused; unknown → NOT_FOUND', async () => {
  const carl = ok(await callWorker('mailbox.get', serverAdmin, { address: 'carl@alpha.test' }));
  assert.equal(carl.address, 'carl@alpha.test');
  assert.equal(carl.status, 'active');
  ok(await callWorker('mailbox.get', annaAlphaBeta, { address: 'carl@alpha.test' }));
  ok(await callWorker('mailbox.get', mailboxOf('carl@alpha.test'), { address: 'carl@alpha.test' }));
  ok(await callWorker('mailbox.get', system, { address: 'carl@alpha.test' }));
  // a domain admin may READ a protected address
  ok(await callWorker('mailbox.get', annaAlphaBeta, { address: 'boss@alpha.test' }));
  err(await callWorker('mailbox.get', mailboxOf('dana@alpha.test'), { address: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'not_self' });
  err(await callWorker('mailbox.get', benGamma, { address: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  err(await callWorker('mailbox.get', serverAdmin, { address: 'nobody@alpha.test' }), 'NOT_FOUND');
  // an alias is not a mailbox
  err(await callWorker('mailbox.get', serverAdmin, { address: 'team@alpha.test' }), 'NOT_FOUND');
  err(await callWorker('mailbox.get', serverAdmin, { address: 'carl@alpha.test; id' }), 'INVALID_INPUT', { field: 'address' });
});
