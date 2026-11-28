import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DomainAdminActor } from '@mailadmin/contract';
import { openDatabase } from '../../src/db/db.js';
import { SessionStore } from '../../src/http/session.js';
import { Background } from '../../src/jobs/background.js';
import { emailChannel } from '../../src/mail/channel.js';
import { Outbox } from '../../src/mail/outbox.js';
import { guardWorker } from '../../src/worker/guard.js';
import { WorkerCallError } from '../../src/worker/client.js';
import { FlowError, type AdminWho, type FlowDeps } from '../../src/flows/common.js';
import { addAliasTarget, removeAliasTarget, mayEditAlias } from '../../src/flows/aliases.js';
import { listAudit } from '../../src/db/audit.js';
import { FakeWorker } from '../fake-worker.js';
import { FakeMailer } from '../fake-mailer.js';
import { FakeDns } from '../fake-dns.js';
import { captureLog, testConfig } from '../helpers.js';

function setup(): { d: FlowDeps; fake: FakeWorker; anna: AdminWho } {
  const config = testConfig();
  const db = openDatabase(':memory:');
  const { log } = captureLog();
  const fake = new FakeWorker();
  const mailer = new FakeMailer();
  const background = new Background(log);
  const outbox = new Outbox({ mailer, db, log, clock: () => new Date(), background }, { delaysMs: [] });
  const d: FlowDeps = {
    config,
    db,
    worker: guardWorker(fake, log),
    log,
    sessions: new SessionStore(db, config),
    outbox,
    channel: emailChannel(outbox),
    background,
    dns: new FakeDns(),
  };
  const actor: DomainAdminActor = { kind: 'domain_admin', id: 'anna@alpha.test', domains: ['alpha.test'], protectedAddresses: ['boss@alpha.test'] };
  return { d, fake, anna: { actor, email: 'anna@alpha.test', role: 'domain_admin', ip: '192.0.2.1', reqId: 'r1', now: new Date('2026-11-25T10:00:00Z') } };
}

test('a target is stored lower-case and trimmed; the alias local part too', async () => {
  const { d, fake, anna } = setup();
  const r = await addAliasTarget(d, anna, 'alpha.test', { local: ' Presse ', catchAll: false, target: ' X@Elsewhere.Example ' });
  assert.equal(r.alias, 'presse@alpha.test');
  assert.deepEqual(fake.state.aliases.find((a) => a.alias === 'presse@alpha.test')?.targets, ['x@elsewhere.example']);
  const entries = listAudit(d.db, {}, 1, 50).rows;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.action, 'alias.add_target');
  assert.equal(entries[0]!.outcome, 'ok');
});

test('a domain admin is refused a catch-all and a protected address before the worker; one audit entry each', async () => {
  const { d, fake, anna } = setup();
  await assert.rejects(addAliasTarget(d, anna, 'alpha.test', { local: '', catchAll: true, target: 'carl@alpha.test' }), (e: unknown) => e instanceof WorkerCallError && e.code === 'FORBIDDEN_SCOPE');
  await assert.rejects(removeAliasTarget(d, anna, 'alpha.test', '@alpha.test', 'info@alpha.test'), (e: unknown) => e instanceof WorkerCallError && e.code === 'FORBIDDEN_SCOPE');
  await assert.rejects(addAliasTarget(d, anna, 'alpha.test', { local: 'boss', catchAll: false, target: 'x@example.test' }), (e: unknown) => e instanceof WorkerCallError && e.code === 'FORBIDDEN_SCOPE');
  assert.equal(fake.calls.length, 0);
  const entries = listAudit(d.db, {}, 1, 50).rows;
  assert.deepEqual(
    entries.map((e) => e.outcome),
    ['refused', 'refused', 'refused'],
  );
  assert.equal(mayEditAlias(anna, '@alpha.test'), false);
  assert.equal(mayEditAlias(anna, 'boss@alpha.test'), false);
  assert.equal(mayEditAlias(anna, 'sales@alpha.test'), true);
});

test('an invalid target or local part is refused naming the field; an alias of another domain cannot be removed here', async () => {
  const { d, fake, anna } = setup();
  await assert.rejects(addAliasTarget(d, anna, 'alpha.test', { local: 'presse', catchAll: false, target: 'not-an-address' }), (e: unknown) => e instanceof FlowError && e.field === 'target');
  await assert.rejects(addAliasTarget(d, anna, 'alpha.test', { local: 'Prüfung', catchAll: false, target: 'x@example.test' }), (e: unknown) => e instanceof FlowError && e.field === 'local');
  await assert.rejects(removeAliasTarget(d, anna, 'alpha.test', 'sales@beta.test', 'carl@alpha.test'), (e: unknown) => e instanceof FlowError && e.field === 'alias');
  assert.equal(fake.calls.filter((c) => c.task.startsWith('alias.')).length, 0);
});
