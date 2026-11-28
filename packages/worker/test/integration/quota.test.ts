import test from 'node:test';
import assert from 'node:assert/strict';
import type { Actor, DomainInfo, MailboxInfo, TrashItem, WorkerStatus } from '@mailadmin/contract';
import { PATHS, RUNTIME } from '../../src/mailserver/paths.js';
import { parseChecksums } from '../../src/mailserver/apply.js';
import { sha512hex } from '../../src/mailserver/files.js';
import { admin, integration, uid } from './helpers.js';

const i = integration();
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const PW = 'Itest-Quota-Pass-01';
const u = uid();
const D = 'xi.test';
const domainAdmin = (domain: string): Actor => ({ kind: 'domain_admin', id: 'itest-da@ops.test', domains: [domain], protectedAddresses: [] });

/**
 * What Dovecot applies, asked for one user (never -A, see quota.ts) and read without the
 * worker's own parser: `-u` prints `Quota name  Type  Value  Limit  %` (no Username column).
 * KiB, null for no limit, undefined when there is no STORAGE row.
 */
async function limitKiB(address: string): Promise<number | null | undefined> {
  const r = await i.sh(['doveadm', '-f', 'tab', 'quota', 'get', '-u', address]);
  const row = r.stdout.split('\n').map((l) => l.split('\t')).find((c) => c[1] === 'STORAGE');
  if (!row) return undefined;
  return row[3] === '-' ? null : Number(row[3]);
}

const file = async () => (await i.cat(PATHS.quotas)) ?? '';
const timings: Array<{ task: string; totalMs: number; detectorMs?: number; readBackMs?: number; readBack?: 'focus' | 'all'; polls?: number }> = [];

async function timed<T>(task: string, run: () => Promise<T>): Promise<T> {
  const from = i.lines.length;
  const started = Date.now();
  const result = await run();
  const entry: (typeof timings)[number] = { task, totalMs: Date.now() - started };
  for (const l of i.lines.slice(from)) {
    const o = JSON.parse(l) as { msg: string; ms?: number; polls?: number };
    if (o.msg === 'quota file applied by the change detector') entry.detectorMs = o.ms;
    if (o.msg === 'quota limit read back from Dovecot') Object.assign(entry, { readBackMs: o.ms, readBack: 'focus' });
    if (o.msg === 'quota limits read back from Dovecot') Object.assign(entry, { readBackMs: o.ms, readBack: 'all', polls: o.polls });
  }
  timings.push(entry);
  return result;
}

test('quotas on the real image', { timeout: 900_000 }, async (t) => {
  await t.test('the quota file is still empty after every earlier test file ran; status reports quotas on, no default', async () => {
    const text = await file();
    assert.equal(text, '', 'no task so far had to write a quota line');
    const recorded = parseChecksums(await i.cat(RUNTIME.changeChecksums)).get(PATHS.quotas);
    assert.equal(recorded, sha512hex(''));
    const st = (await i.run('status.get', { kind: 'system', id: 'portal' })) as WorkerStatus;
    assert.deepEqual(st.mailserver.quota, { enabled: true, defaultBytes: null });
  });

  const q = `q${u}@${D}`;
  await t.test('set 10 MiB → Dovecot reports 10240 KiB and the file holds …:10M; remove → no limit again', async () => {
    await i.run('mailbox.create', admin, { address: q, password: PW });
    assert.equal(await limitKiB(q), null);
    const set = (await timed('setQuota 10 MiB', () => i.run('mailbox.setQuota', admin, { address: q, quotaBytes: 10 * MiB }))) as MailboxInfo;
    assert.deepEqual([set.quotaBytes, set.quotaSource], [10 * MiB, 'own']);
    assert.equal(await limitKiB(q), 10240);
    assert.ok((await file()).split('\n').includes(`${q}:10M`));
    const removed = (await timed('setQuota null', () => i.run('mailbox.setQuota', admin, { address: q, quotaBytes: null }))) as MailboxInfo;
    assert.deepEqual([removed.quotaBytes, removed.quotaSource], [null, 'default']);
    assert.equal(await limitKiB(q), null);
    assert.equal((await file()).includes(q), false);
  });

  const ida = `ida${u}@${D}`;
  const frida = `frida${u}@${D}`;
  await t.test('F16: frida gets 5 GiB while ida exists → ida keeps no limit; ida gets 1 GiB → both their own', async () => {
    await i.run('mailbox.create', admin, { address: ida, password: PW });
    await i.run('mailbox.create', admin, { address: frida, password: PW });
    await timed('setQuota frida (with protection)', () => i.run('mailbox.setQuota', admin, { address: frida, quotaBytes: 5 * GiB }));
    const lines = (await file()).split('\n');
    assert.ok(lines.indexOf(`${ida}:0`) >= 0 && lines.indexOf(`${ida}:0`) < lines.indexOf(`${frida}:5120M`), lines.join(' | '));
    assert.equal(await limitKiB(frida), 5 * 1024 * 1024);
    assert.equal(await limitKiB(ida), null, 'ida does not take frida\'s line');
    assert.equal(((await i.run('mailbox.get', admin, { address: ida })) as MailboxInfo).quotaSource, 'default');

    await timed('setQuota ida', () => i.run('mailbox.setQuota', admin, { address: ida, quotaBytes: GiB }));
    assert.equal(await limitKiB(ida), 1024 * 1024);
    assert.equal(await limitKiB(frida), 5 * 1024 * 1024);
    assert.equal(((await i.run('mailbox.get', admin, { address: ida })) as MailboxInfo).quotaSource, 'own');
  });

  const ida2 = `ida2${u}@${D}`;
  const frida2 = `fr${ida2}`;
  await t.test('F16 the other way: frida created with 5 GiB, then ida created → ida is protected before its account exists', async () => {
    await timed('create frida with quota', () => i.run('mailbox.create', admin, { address: frida2, password: PW, quotaBytes: 5 * GiB }));
    assert.equal(await limitKiB(frida2), 5 * 1024 * 1024);
    const created = (await timed('create ida (protected)', () => i.run('mailbox.create', admin, { address: ida2, password: PW }))) as MailboxInfo;
    assert.deepEqual([created.quotaBytes, created.quotaSource], [null, 'default']);
    assert.equal(await limitKiB(ida2), null);
    const lines = (await file()).split('\n');
    assert.ok(lines.indexOf(`${ida2}:0`) >= 0 && lines.indexOf(`${ida2}:0`) < lines.indexOf(`${frida2}:5120M`), lines.join(' | '));
  });

  await t.test('delete keeps the quota in the trash item; restore sets it again; the protective line follows', async () => {
    const item = (await i.run('mailbox.delete', admin, { address: frida2 })) as TrashItem;
    assert.equal(item.quotaBytes, 5 * GiB);
    assert.equal((await file()).includes(frida2), false);
    assert.equal((await file()).includes(`${ida2}:0`), false, 'nobody to protect ida2 from any more');
    const back = (await timed('restore frida', () => i.run('mailbox.restore', admin, { trashId: item.id, password: PW }))) as MailboxInfo;
    assert.deepEqual([back.quotaBytes, back.quotaSource], [5 * GiB, 'own']);
    assert.equal(await limitKiB(frida2), 5 * 1024 * 1024);
    assert.equal(await limitKiB(ida2), null);
  });

  await t.test('deactivate leaves the file alone; reactivate keeps everybody\'s limit', async () => {
    const before = await file();
    await i.run('mailbox.deactivate', admin, { address: ida2 });
    assert.equal(await file(), before);
    const r = (await timed('reactivate ida', () => i.run('mailbox.reactivate', admin, { address: ida2 }))) as MailboxInfo;
    assert.equal(r.quotaBytes, null);
    assert.equal(await limitKiB(ida2), null);
  });

  const B = `b${u}.test`;
  await t.test('two setQuota at once on the last free part of a budget → one CONFLICT budget', async () => {
    await i.run('mailbox.create', admin, { address: `m1@${B}`, password: PW });
    await i.run('mailbox.create', admin, { address: `m2@${B}`, password: PW });
    const da = domainAdmin(B);
    const results = await Promise.allSettled([
      i.run('mailbox.setQuota', da, { address: `m1@${B}`, quotaBytes: 20 * MiB, budgetBytes: 30 * MiB }),
      i.run('mailbox.setQuota', da, { address: `m2@${B}`, quotaBytes: 20 * MiB, budgetBytes: 30 * MiB }),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    const refused = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.equal(refused.reason.code, 'CONFLICT');
    assert.deepEqual(refused.reason.details, { conflict: 'budget', budgetBytes: 30 * MiB, assignedBytes: 20 * MiB });
    const dom = ((await i.run('domains.list', admin)) as DomainInfo[]).find((d) => d.name === B)!;
    assert.deepEqual([dom.quotaAssignedBytes, dom.unlimitedMailboxes], [20 * MiB, 1]);
  });

  await t.test('clean up: the test mailboxes go to the trash, their lines leave the file', async () => {
    for (const a of [q, ida, frida, ida2, frida2, `m1@${B}`, `m2@${B}`]) {
      await i.run('mailbox.delete', admin, { address: a }).catch((e: { code?: string }) => {
        if (e.code !== 'NOT_FOUND') throw e; // a step above failed before creating it
      });
    }
    assert.equal(await file(), '');
    console.log(`quota timings (ms): ${JSON.stringify(timings)}`);
  });
});
