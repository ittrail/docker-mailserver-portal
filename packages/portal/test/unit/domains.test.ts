import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addDomain, listDomainRows, setMailboxLimitFlow, runDnsCheck } from '../../src/flows/domains.js';
import { FlowError } from '../../src/flows/common.js';
import { WorkerCallError } from '../../src/worker/client.js';
import { upsertDomain, getDomain } from '../../src/db/domains.js';
import { addDomainAdmin } from '../../src/db/admins.js';
import { getDnsReport } from '../../src/db/dns.js';
import { listAudit } from '../../src/db/audit.js';
import { operatorDomain } from '../fake-dns.js';
import { flowSetup, NOW } from '../flow-helpers.js';

test('the overview is the union of the mailserver and the portal; a portal-only domain has zero counters', async () => {
  const s = flowSetup();
  upsertDomain(s.d.db, 'new.test', 'root@ops.test', NOW);
  addDomainAdmin(s.d.db, 'anna@alpha.test', 'alpha.test', 'root@ops.test', NOW);
  const rows = await listDomainRows(s.d, s.server());
  const names = rows.map((r) => r.name);
  assert.ok(names.includes('alpha.test') && names.includes('fwd3.test') && names.includes('host.test'));
  const fresh = rows.find((r) => r.name === 'new.test');
  assert.deepEqual(
    { mailboxes: fresh?.mailboxes, deactivated: fresh?.deactivated, aliases: fresh?.aliases, usedBytes: fresh?.usedBytes, known: fresh?.known },
    { mailboxes: 0, deactivated: 0, aliases: 0, usedBytes: null, known: 'portal' },
  );
  assert.deepEqual(rows.find((r) => r.name === 'alpha.test')?.admins, ['anna@alpha.test']);
  assert.deepEqual(names, [...names].sort(), 'sorted by name');
});

test('a domain admin sees only their domains, portal-only ones included', async () => {
  const s = flowSetup();
  upsertDomain(s.d.db, 'new.test', 'root@ops.test', NOW);
  upsertDomain(s.d.db, 'other.test', 'root@ops.test', NOW);
  const rows = await listDomainRows(s.d, s.domainAdmin('anna@alpha.test', ['alpha.test', 'new.test']));
  assert.deepEqual(rows.map((r) => r.name), ['alpha.test', 'new.test']);
});

test('add domain: stores it, makes a pending key; an existing or invalid name is refused; a domain admin is refused', async () => {
  const s = flowSetup();
  const state = await addDomain(s.d, s.server(), ' New-Domain.TEST ');
  assert.equal(state.domain, 'new-domain.test');
  assert.ok(state.pending, 'a pending key');
  assert.equal(state.active, null);
  assert.ok(getDomain(s.d.db, 'new-domain.test'));
  await assert.rejects(addDomain(s.d, s.server(), 'alpha.test'), (e: unknown) => e instanceof FlowError && e.code === 'exists');
  await assert.rejects(addDomain(s.d, s.server(), 'new-domain.test'), (e: unknown) => e instanceof FlowError && e.code === 'exists');
  await assert.rejects(addDomain(s.d, s.server(), 'no_domain'), (e: unknown) => e instanceof FlowError && e.field === 'domain');
  const before = s.fake.calls.length;
  await assert.rejects(addDomain(s.d, s.domainAdmin('anna@alpha.test', ['alpha.test']), 'x.test'), (e: unknown) => e instanceof WorkerCallError && e.code === 'FORBIDDEN_SCOPE');
  assert.equal(s.fake.calls.length, before);
  assert.deepEqual(
    listAudit(s.d.db, { action: 'domain.add' }, 1, 50).rows.map((r) => r.outcome).sort(),
    ['ok', 'refused', 'refused', 'refused', 'refused'],
  );
});

test('mailbox limit: a number or empty for none; anything else is refused naming the field', async () => {
  const s = flowSetup();
  assert.equal(await setMailboxLimitFlow(s.d, s.server(), 'alpha.test', ' 12 '), 12);
  assert.equal(getDomain(s.d.db, 'alpha.test')?.mailboxLimit, 12);
  assert.equal(await setMailboxLimitFlow(s.d, s.server(), 'alpha.test', ''), null);
  assert.equal(getDomain(s.d.db, 'alpha.test')?.mailboxLimit, null);
  for (const bad of ['-1', 'zwölf', '1.5', '100001']) {
    await assert.rejects(setMailboxLimitFlow(s.d, s.server(), 'alpha.test', bad), (e: unknown) => e instanceof FlowError && e.field === 'limit', bad);
  }
  await assert.rejects(setMailboxLimitFlow(s.d, s.domainAdmin('anna@alpha.test', ['alpha.test']), 'alpha.test', '3'), (e: unknown) => e instanceof WorkerCallError && e.code === 'FORBIDDEN_SCOPE');
});

test('a DNS check run stores the report; the overview shows its light', async () => {
  const s = flowSetup();
  const key = s.fake.state.dkim['alpha.test']!.active!;
  operatorDomain(s.dns, 'alpha.test', key);
  const report = await runDnsCheck(s.d, s.server().actor, 'alpha.test', NOW);
  assert.equal(report.overall, 'green');
  assert.equal(getDnsReport(s.d.db, 'alpha.test')?.overall, 'green');
  const rows = await listDomainRows(s.d, s.server());
  assert.deepEqual(rows.find((r) => r.name === 'alpha.test')?.dns, { state: 'green', checkedAt: NOW.toISOString(), problems: [] });
  assert.equal(rows.find((r) => r.name === 'beta.test')?.dns, null);
});
