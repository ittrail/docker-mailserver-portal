import test from 'node:test';
import assert from 'node:assert/strict';
import type { DomainInfo, MailboxInfo, TrashItem, WorkerStatus } from '@mailadmin/contract';
import { SWAP_SCRIPT, WRITE_SCRIPT, sha512hex } from '../../src/mailserver/files.js';
import { PATHS, RUNTIME } from '../../src/mailserver/paths.js';
import { QUOTA_CONFIG_SCRIPT, QUOTA_SCRIPT, dovecotSizeToBytes, parseQuotaConfig } from '../../src/mailserver/quota.js';
import { domainAdmin, dovecot, expectCode, harness, seededShell, serverAdmin, system, type Harness } from '../helpers.js';
import { ok, type FakeShell } from '../fake-shell.js';
import { TaskError } from '../../src/http/errors.js';
import { maildirOf } from '../../src/mailserver/trash.js';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const PW = 'New-Strong-Pass-1';

const quotas = (h: Harness) => h.shell.files.get(PATHS.quotas);
const record = (h: Harness) => JSON.parse(h.shell.files.get(PATHS.quotaProtective) ?? '{"lines":{}}').lines as Record<string, string>;

function addAccounts(sh: FakeShell, ...addresses: string[]): void {
  const text = sh.files.get(PATHS.accounts)!;
  sh.files.set(PATHS.accounts, text + addresses.map((a) => `\n${a}|{SHA512-CRYPT}$6$salt$hash`).join('') + '\n');
}

function shellWith(lines: string[] = []): FakeShell {
  const sh = seededShell();
  sh.files.set(PATHS.quotas, lines.map((l) => l + '\n').join(''));
  return sh;
}

const get = async (h: Harness, address: string) => (await h.run('mailbox.get', serverAdmin, { address })) as MailboxInfo;

/* ------------------------------------------------------------------ configuration */

test('quota configuration: on with 0, a default as configured or as doveconf prints it, off, garbage', () => {
  assert.deepEqual(parseQuotaConfig('on\n0\n'), { enabled: true, defaultBytes: null });
  assert.deepEqual(parseQuotaConfig('on\n20M\n'), { enabled: true, defaultBytes: 20 * MiB });
  assert.deepEqual(parseQuotaConfig('off\n'), { enabled: false, defaultBytes: null });
  assert.equal(parseQuotaConfig('on\n'), null);
  assert.equal(parseQuotaConfig('on\nlots\n'), null);
  assert.equal(parseQuotaConfig(''), null);
  assert.equal(dovecotSizeToBytes('64 k'), 64 * 1024);
  assert.equal(dovecotSizeToBytes('5G'), 5 * GiB);
  assert.equal(dovecotSizeToBytes('1048576'), MiB);
  assert.equal(dovecotSizeToBytes('0'), null);
  assert.equal(dovecotSizeToBytes('5 MB'), undefined);
});

test('status.get: quota on/off and the default; cached; not running → null without asking', async () => {
  const h = harness();
  const d = dovecot(h.shell);
  d.defaultSetting = '20M';
  let st = (await h.run('status.get', system)) as WorkerStatus;
  assert.deepEqual(st.mailserver.quota, { enabled: true, defaultBytes: 20 * MiB });
  d.enabled = false;
  st = (await h.run('status.get', system)) as WorkerStatus;
  assert.deepEqual(st.mailserver.quota, { enabled: true, defaultBytes: 20 * MiB }, 'cached up to five minutes');
  h.now.value = new Date(h.now.value.getTime() + 300_001);
  st = (await h.run('status.get', system)) as WorkerStatus;
  assert.deepEqual(st.mailserver.quota, { enabled: false, defaultBytes: null });

  const stopped = harness();
  stopped.shell.running = false;
  st = (await stopped.run('status.get', system)) as WorkerStatus;
  assert.deepEqual(st.mailserver.quota, { enabled: null, defaultBytes: null });
  assert.equal(stopped.shell.calls.length, 0);

  const broken = harness();
  broken.shell.onPrefix(['sh', '-c', QUOTA_CONFIG_SCRIPT], () => ({ exitCode: 1, stdout: '', stderr: 'doveconf: Fatal' }));
  st = (await broken.run('status.get', system)) as WorkerStatus;
  assert.deepEqual(st.mailserver.quota, { enabled: null, defaultBytes: null });
});

/* ------------------------------------------------------------------ reading */

test('reading: own line, protective line, none; deactivated from its line or the default; quotas off', async () => {
  const sh = shellWith(['tina@theta.test:5G', 'tara@theta.test:300M', 'tom@theta.test:0']);
  sh.files.set(PATHS.quotaProtective, JSON.stringify({ version: 1, lines: { 'tom@theta.test': '0' } }));
  const h = harness(sh);
  dovecot(sh).defaultSetting = '20M';
  const list = (await h.run('mailboxes.list', serverAdmin, { domain: 'theta.test' })) as MailboxInfo[];
  const by = Object.fromEntries(list.map((m) => [m.address, [m.status, m.quotaBytes, m.quotaSource]]));
  assert.deepEqual(by, {
    'tina@theta.test': ['active', 5 * GiB, 'own'], // a hand-written G line, in bytes
    'tom@theta.test': ['active', null, 'default'], // a protective line counts as the default (its value is what Dovecot has)
    'tara@theta.test': ['deactivated', 300 * MiB, 'own'],
  });
  // Without a line, a deactivated mailbox gets the default; with quotas off everything is off.
  sh.files.set(PATHS.quotas, 'tina@theta.test:5G\n');
  h.now.value = new Date(h.now.value.getTime() + 300_001);
  assert.deepEqual([(await get(h, 'tara@theta.test')).quotaBytes, (await get(h, 'tara@theta.test')).quotaSource], [20 * MiB, 'default']);
  dovecot(sh).enabled = false;
  h.now.value = new Date(h.now.value.getTime() + 300_001);
  for (const m of (await h.run('mailboxes.list', serverAdmin, { domain: 'theta.test' })) as MailboxInfo[]) {
    assert.deepEqual([m.quotaBytes, m.quotaSource], [null, 'off'], m.address);
  }
});

test('domains.list: quotaAssignedBytes and unlimitedMailboxes over active and deactivated mailboxes', async () => {
  const sh = shellWith(['tina@theta.test:5G', 'tara@theta.test:300M']);
  const h = harness(sh);
  let theta = ((await h.run('domains.list', serverAdmin)) as DomainInfo[]).find((d) => d.name === 'theta.test')!;
  assert.equal(theta.quotaAssignedBytes, 5 * GiB + 300 * MiB);
  assert.equal(theta.unlimitedMailboxes, 1, 'tom has none');
  dovecot(sh).defaultSetting = '1G';
  h.now.value = new Date(h.now.value.getTime() + 300_001);
  theta = ((await h.run('domains.list', serverAdmin)) as DomainInfo[]).find((d) => d.name === 'theta.test')!;
  assert.equal(theta.quotaAssignedBytes, 6 * GiB + 300 * MiB, 'with a default, a mailbox without a line counts with it');
  assert.equal(theta.unlimitedMailboxes, 0);
});

test('trash.list: an entry written by 0.2.0 has no quota and reads as null', async () => {
  const sh = seededShell();
  const old = { id: '20261120-aaaaaaaa', address: 'old@alpha.test', deletedAt: '2026-11-20T00:00:00.000Z', purgeAt: '2026-12-04T00:00:00.000Z', sizeBytes: 5 };
  sh.files.set(PATHS.trashIndex, JSON.stringify({ version: 1, items: [old, { ...old, id: '20261121-bbbbbbbb', address: 'new@alpha.test', deletedAt: '2026-11-21T00:00:00.000Z', quotaBytes: 10 * MiB }] }));
  const h = harness(sh);
  const items = (await h.run('trash.list', serverAdmin)) as TrashItem[];
  assert.deepEqual(items.map((i) => [i.address, i.quotaBytes]), [['new@alpha.test', 10 * MiB], ['old@alpha.test', null]]);
});

test('the update writes nothing: every reading task on a server without quotas set leaves the quota file byte-identical (0 bytes)', async () => {
  const h = harness();
  for (const [task, params] of [
    ['status.get', {}], ['domains.list', {}], ['mailboxes.list', {}], ['mailbox.get', { address: 'tara@theta.test' }], ['mailbox.get', { address: 'anna@alpha.test' }],
    ['trash.list', {}], ['aliases.list', {}],
  ] as const) {
    await h.run(task, serverAdmin, params);
  }
  assert.equal(h.shell.callsTo('sh', '-c', WRITE_SCRIPT).length, 0);
  assert.equal(quotas(h), '');
  assert.equal(h.shell.files.has(PATHS.quotaProtective), false);
});

/* ------------------------------------------------------------------ setQuota */

test('setQuota: set 10 MiB → the file holds carl:10M, Dovecot reports it, the answer says own; remove → empty file, default', async () => {
  const h = harness();
  const set = (await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB })) as MailboxInfo;
  assert.equal(quotas(h), 'carl@alpha.test:10M\n');
  assert.equal(dovecot(h.shell).limitKiB('carl@alpha.test'), 10240);
  assert.deepEqual([set.quotaBytes, set.quotaSource, set.usedBytes], [10 * MiB, 'own', 7 * 1024]);
  assert.ok(h.lines.some((l) => l.includes('"msg":"task"') && l.includes('quota 10 MiB')), 'the trail names the value');
  const removed = (await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: null })) as MailboxInfo;
  assert.equal(quotas(h), '');
  assert.deepEqual([removed.quotaBytes, removed.quotaSource], [null, 'default']);
  // Removing a quota that is not there is not an error, and writes nothing.
  const writes = h.shell.callsTo('sh', '-c', WRITE_SCRIPT).length;
  await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: null });
  assert.equal(h.shell.callsTo('sh', '-c', WRITE_SCRIPT).length, writes);
});

test('setQuota: values (rule 1) — not whole MiB, below 10 MiB, above 1 TiB, strings, fractions → INVALID_INPUT quotaBytes, nothing run', async () => {
  const h = harness();
  for (const quotaBytes of [5, 5.5, 0, -10 * MiB, 1e3, 10 * MiB + 1, 9 * MiB, 1024 * GiB + MiB, '10485760', true, {}, undefined]) {
    await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes }), 'INVALID_INPUT', { field: 'quotaBytes' });
  }
  for (const budgetBytes of [5, 1.5 * GiB + 1, '1', 2048 * 1024 * GiB]) {
    await expectCode(h.run('mailbox.setQuota', domainAdmin(['alpha.test']), { address: 'carl@alpha.test', quotaBytes: 10 * MiB, budgetBytes }), 'INVALID_INPUT', { field: 'budgetBytes' });
  }
  assert.equal(h.shell.calls.length, 0);
});

test('setQuota: the order of the checks — a request with two faults gets the first', async () => {
  const h = harness();
  const d = dovecot(h.shell);
  const da = domainAdmin(['alpha.test', 'theta.test']);
  // budget field (rule 2) before NOT_FOUND
  await expectCode(h.run('mailbox.setQuota', da, { address: 'nobody@alpha.test', quotaBytes: 10 * MiB }), 'INVALID_INPUT', { field: 'budgetBytes' });
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'nobody@alpha.test', quotaBytes: 10 * MiB, budgetBytes: null }), 'INVALID_INPUT', { field: 'budgetBytes' });
  d.enabled = false;
  // NOT_FOUND and deactivated before quota_off
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'nobody@alpha.test', quotaBytes: 10 * MiB }), 'NOT_FOUND');
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'tara@theta.test', quotaBytes: 10 * MiB }), 'CONFLICT', { conflict: 'deactivated' });
  // quota_off before usage
  d.usage.set('carl@alpha.test', { kib: 3 * 1024 * 1024, messages: 1 });
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB }), 'CONFLICT', { conflict: 'quota_off' });
  d.enabled = true;
  // usage before budget
  await expectCode(h.run('mailbox.setQuota', da, { address: 'carl@alpha.test', quotaBytes: 2 * GiB, budgetBytes: 1 * GiB }), 'CONFLICT', { conflict: 'usage', usedBytes: 3 * GiB });
  assert.equal(h.shell.callsTo('sh', '-c', WRITE_SCRIPT).length, 0);
  assert.equal(quotas(h), '');
});

test('setQuota: the usage is read fresh, not from the size cache; unreadable → COMMAND_FAILED applied no', async () => {
  const h = harness();
  await h.run('mailboxes.list', serverAdmin); // fills the size cache with carl at 7 KiB
  dovecot(h.shell).usage.set('carl@alpha.test', { kib: 20 * 1024, messages: 3 });
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB }), 'CONFLICT', { conflict: 'usage', usedBytes: 20 * MiB });
  dovecot(h.shell).missing.add('carl@alpha.test');
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 30 * MiB }), 'COMMAND_FAILED', { applied: 'no' });
  assert.equal(quotas(h), '');
});

test('setQuota: READ_ONLY refuses before anything runs', async () => {
  const h = harness(seededShell(), { WORKER_READ_ONLY: 'true' });
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB }), 'READ_ONLY');
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'new@alpha.test', password: PW, quotaBytes: 10 * MiB }), 'READ_ONLY');
  assert.equal(h.shell.calls.length, 0);
});

test('setQuota: when Dovecot reports another mailbox\'s limit differently afterwards, the file and the record are put back → COMMAND_FAILED rolledBack', async () => {
  const sh = shellWith(['info@alpha.test:100M']);
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  const h = harness(sh);
  const before = quotas(h);
  // Dovecot gets ida wrong once frida has a line (as if the image matched differently than modelled).
  dovecot(sh).report = (a, l) => (a === 'ida@beta.test' && (sh.files.get(PATHS.quotas) ?? '').includes('frida') ? 5120 * 1024 : l);
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 5 * GiB }), 'COMMAND_FAILED', { rolledBack: true });
  assert.equal(quotas(h), before);
  assert.deepEqual(record(h), {});
  assert.ok(h.lines.some((l) => l.includes('quota limits differ from the plan') && l.includes('ida@beta.test')));
  // A rollback that finds the file changed by someone else does not overwrite it.
  dovecot(sh).report = (a, l) => {
    if (a === 'ida@beta.test' && (sh.files.get(PATHS.quotas) ?? '').includes('frida')) {
      sh.files.set(PATHS.quotas, (sh.files.get(PATHS.quotas) ?? '') + 'op@alpha.test:20M\n');
      return 1;
    }
    return l;
  };
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 5 * GiB }), 'COMMAND_FAILED', { rolledBack: false, applied: 'unknown' });
  assert.ok(quotas(h)!.endsWith('op@alpha.test:20M\n'));
});

test('setQuota: a hand-written G line is reported in bytes, kept byte for byte when others change, rewritten in M when it is changed', async () => {
  const sh = shellWith(['# by hand', 'CARL@alpha.test:5G']);
  const h = harness(sh);
  assert.deepEqual([(await get(h, 'carl@alpha.test')).quotaBytes, (await get(h, 'carl@alpha.test')).quotaSource], [5 * GiB, 'own']);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'anna@alpha.test', quotaBytes: 20 * MiB });
  assert.equal(quotas(h), '# by hand\nCARL@alpha.test:5G\nanna@alpha.test:20M\n');
  await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 6 * GiB });
  assert.equal(quotas(h), '# by hand\ncarl@alpha.test:6144M\nanna@alpha.test:20M\n');
});

test('F16: frida gets a quota while ida exists → ida is protected first; ida gets one → both own; frida loses hers → protection gone', async () => {
  const sh = seededShell();
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 5 * GiB });
  assert.equal(quotas(h), 'ida@beta.test:0\nfrida@beta.test:5120M\n');
  assert.deepEqual(record(h), { 'ida@beta.test': '0' });
  assert.equal(dovecot(sh).limitKiB('ida@beta.test'), null, 'ida keeps no limit');
  assert.deepEqual([(await get(h, 'ida@beta.test')).quotaSource, (await get(h, 'ida@beta.test')).quotaBytes], ['default', null]);

  await h.run('mailbox.setQuota', serverAdmin, { address: 'ida@beta.test', quotaBytes: GiB });
  assert.equal(quotas(h), 'ida@beta.test:1024M\nfrida@beta.test:5120M\n');
  assert.deepEqual(record(h), {});
  assert.equal((await get(h, 'ida@beta.test')).quotaSource, 'own');

  await h.run('mailbox.setQuota', serverAdmin, { address: 'ida@beta.test', quotaBytes: null });
  assert.equal(quotas(h), 'ida@beta.test:0\nfrida@beta.test:5120M\n', 'ida without own quota is protected again');
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: null });
  assert.equal(quotas(h), '');
  assert.deepEqual(record(h), {});
});

test('F16 with a server default: the protective line carries it (20M), and Dovecot gives ida the default', async () => {
  const sh = seededShell();
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  dovecot(sh).defaultSetting = '20M';
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 5 * GiB });
  assert.equal(quotas(h), 'ida@beta.test:20M\nfrida@beta.test:5120M\n');
  assert.equal(dovecot(sh).limitKiB('ida@beta.test'), 20 * 1024);
  assert.deepEqual([(await get(h, 'ida@beta.test')).quotaSource, (await get(h, 'ida@beta.test')).quotaBytes], ['default', 20 * MiB]);
});

test('a protective line edited by hand becomes that mailbox\'s own quota', async () => {
  const sh = seededShell();
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 5 * GiB });
  sh.files.set(PATHS.quotas, 'ida@beta.test:700M\nfrida@beta.test:5120M\n');
  assert.deepEqual([(await get(h, 'ida@beta.test')).quotaSource, (await get(h, 'ida@beta.test')).quotaBytes], ['own', 700 * MiB]);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: null });
  assert.equal(quotas(h), 'ida@beta.test:700M\n', 'kept as a quota of its own');
});

/* ------------------------------------------------------------------ the budget (rule 2) */

test('budget table: who sends the field, the sum from the file, lowering, quota_required', async () => {
  // gamma.test: gus and gwen, both active.
  type Row = [label: string, actor: 'da' | 'sa', budget: number | null | undefined, lines: string[], task: 'set' | 'remove' | 'create' | 'createNone', bytes: number, want: string | Record<string, unknown>];
  const rows: Row[] = [
    ['domain admin without the field', 'da', undefined, [], 'set', 10 * GiB, { code: 'INVALID_INPUT', field: 'budgetBytes' }],
    ['server admin with a budget', 'sa', 50 * GiB, [], 'set', 10 * GiB, { code: 'INVALID_INPUT', field: 'budgetBytes' }],
    ['server admin, 45 GiB assigned, set 20 GiB', 'sa', undefined, ['gwen@gamma.test:46080M'], 'set', 20 * GiB, 'ok'],
    ['domain admin, null, set', 'da', null, ['gwen@gamma.test:46080M'], 'set', 20 * GiB, 'ok'],
    ['domain admin, null, remove', 'da', null, ['gus@gamma.test:10240M'], 'remove', 0, 'ok'],
    ['others 40, this none, set 10', 'da', 50 * GiB, ['gwen@gamma.test:40960M'], 'set', 10 * GiB, 'ok'],
    ['others 40, this none, set 11', 'da', 50 * GiB, ['gwen@gamma.test:40960M'], 'set', 11 * GiB, { code: 'CONFLICT', conflict: 'budget', budgetBytes: 50 * GiB, assignedBytes: 40 * GiB }],
    ['others 45, this 10, set 8 (lowering)', 'da', 50 * GiB, ['gwen@gamma.test:46080M', 'gus@gamma.test:10240M'], 'set', 8 * GiB, 'ok'],
    ['others 45, this 10, set 10 (not above)', 'da', 50 * GiB, ['gwen@gamma.test:46080M', 'gus@gamma.test:10240M'], 'set', 10 * GiB, 'ok'],
    ['others 45, this 10, set 11', 'da', 50 * GiB, ['gwen@gamma.test:46080M', 'gus@gamma.test:10240M'], 'set', 11 * GiB, { code: 'CONFLICT', conflict: 'budget', assignedBytes: 45 * GiB }],
    ['budget, remove', 'da', 50 * GiB, ['gus@gamma.test:10240M'], 'remove', 0, { code: 'CONFLICT', conflict: 'quota_required' }],
    ['budget, create without quota', 'da', 50 * GiB, [], 'createNone', 0, { code: 'CONFLICT', conflict: 'quota_required' }],
    ['others 50, create with 10 MiB', 'da', 50 * GiB, ['gwen@gamma.test:25600M', 'gus@gamma.test:25600M'], 'create', 10 * MiB, { code: 'CONFLICT', conflict: 'budget', assignedBytes: 50 * GiB }],
    ['others 49, create with 1 GiB fits exactly', 'da', 50 * GiB, ['gwen@gamma.test:25600M', 'gus@gamma.test:24576M'], 'create', GiB, 'ok'],
    ['a deactivated mailbox counts too', 'da', 50 * GiB, ['gwen@gamma.test:40960M', 'tara@gamma.test:10240M'], 'set', 1 * GiB, { code: 'CONFLICT', conflict: 'budget', assignedBytes: 50 * GiB }],
  ];
  for (const [label, who, budget, lines, task, bytes, want] of rows) {
    const sh = shellWith(lines);
    sh.files.set(PATHS.deactivated, 'tara@gamma.test|{SHA512-CRYPT}$6$salt$hash\n');
    const h = harness(sh);
    const actor = who === 'da' ? domainAdmin(['gamma.test']) : serverAdmin;
    const extra = budget === undefined ? {} : { budgetBytes: budget };
    const p =
      task === 'set' ? h.run('mailbox.setQuota', actor, { address: 'gus@gamma.test', quotaBytes: bytes, ...extra })
      : task === 'remove' ? h.run('mailbox.setQuota', actor, { address: 'gus@gamma.test', quotaBytes: null, ...extra })
      : task === 'create' ? h.run('mailbox.create', actor, { address: 'gina@gamma.test', password: PW, quotaBytes: bytes, ...extra })
      : h.run('mailbox.create', actor, { address: 'gina@gamma.test', password: PW, ...extra });
    if (want === 'ok') {
      await p.catch((e) => assert.fail(`${label}: ${String(e?.message)}`));
    } else {
      const { code, ...details } = want as { code: string };
      await expectCode(p, code, details).catch((e) => assert.fail(`${label}: ${String(e?.message)}`));
      assert.equal(quotas(h), lines.map((l) => l + '\n').join(''), `${label}: nothing written`);
      assert.equal(sh.files.get(PATHS.accounts)!.includes('gina@gamma.test'), false, label);
    }
  }
});

test('budget with a server default: a mailbox without a line counts with it; lowering below the default is allowed', async () => {
  const sh = shellWith([]);
  dovecot(sh).defaultSetting = '10G';
  const h = harness(sh);
  const da = domainAdmin(['gamma.test']);
  await expectCode(h.run('mailbox.setQuota', da, { address: 'gus@gamma.test', quotaBytes: 41 * GiB, budgetBytes: 50 * GiB }), 'CONFLICT', { conflict: 'budget', assignedBytes: 10 * GiB });
  await h.run('mailbox.setQuota', da, { address: 'gus@gamma.test', quotaBytes: 40 * GiB, budgetBytes: 50 * GiB });
  // gwen (default 10 GiB) may go down to 5 GiB though the domain is full.
  await h.run('mailbox.setQuota', da, { address: 'gwen@gamma.test', quotaBytes: 5 * GiB, budgetBytes: 50 * GiB });
  assert.equal(quotas(h), 'gus@gamma.test:40960M\ngwen@gamma.test:5120M\n');
});

test('two setQuota at once for the last free part of a budget: one passes, one CONFLICT budget; a create joins the queue too', async () => {
  const sh = shellWith(['tom@theta.test:40960M']);
  addAccounts(sh, 'tim@theta.test');
  const h = harness(sh);
  const da = domainAdmin(['theta.test']);
  // tom 40 GiB, tina and tim none (tara deactivated, none): 10 GiB are left.
  const results = await Promise.allSettled([
    h.run('mailbox.setQuota', da, { address: 'tina@theta.test', quotaBytes: 10 * GiB, budgetBytes: 50 * GiB }),
    h.run('mailbox.setQuota', da, { address: 'tim@theta.test', quotaBytes: 10 * GiB, budgetBytes: 50 * GiB }),
    h.run('mailbox.create', da, { address: 'tia@theta.test', password: PW, quotaBytes: 10 * MiB, budgetBytes: 50 * GiB }),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'rejected']);
  for (const r of results.slice(1)) assert.equal(((r as PromiseRejectedResult).reason as { details: { conflict: string } }).details.conflict, 'budget');
  assert.equal(quotas(h), 'tom@theta.test:40960M\ntina@theta.test:10240M\n');
});

/* ------------------------------------------------------------------ create, delete, restore, reactivate */

test('create with a quota: the line is written before the account; Dovecot has it; the answer says own', async () => {
  const h = harness();
  const info = (await h.run('mailbox.create', serverAdmin, { address: 'new@alpha.test', password: PW, quotaBytes: 50 * MiB })) as MailboxInfo;
  assert.deepEqual([info.quotaBytes, info.quotaSource], [50 * MiB, 'own']);
  assert.equal(quotas(h), 'new@alpha.test:50M\n');
  const swaps = h.shell.callsTo('sh', '-c', SWAP_SCRIPT).map((c) => c.argv[5]);
  assert.deepEqual(swaps.filter((p) => p === PATHS.quotas || p === PATHS.accounts), [PATHS.quotas, PATHS.accounts]);
  assert.ok(h.lines.some((l) => l.includes('"msg":"task"') && l.includes('quota 50 MiB')));
});

test('create without a quota that needs no protection does not touch the quota file; with quotas off a quota is refused', async () => {
  const h = harness();
  await h.run('mailbox.create', serverAdmin, { address: 'plain@alpha.test', password: PW });
  assert.equal(h.shell.callsTo('sh', '-c', WRITE_SCRIPT).filter((c) => c.argv[5] === PATHS.quotas).length, 0);
  assert.equal(quotas(h), '');
  dovecot(h.shell).enabled = false;
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'q@alpha.test', password: PW, quotaBytes: 50 * MiB }), 'CONFLICT', { conflict: 'quota_off' });
  await expectCode(h.run('mailbox.create', domainAdmin(['alpha.test']), { address: 'q@alpha.test', password: PW, budgetBytes: 50 * GiB }), 'CONFLICT', { conflict: 'quota_off' });
  // Without quota or budget it works as before, and the quota file stays out of it.
  await h.run('mailbox.create', domainAdmin(['alpha.test']), { address: 'q@alpha.test', password: PW, budgetBytes: null });
  assert.equal(quotas(h), '');
});

test('F16 at create: ida created after frida has a quota is protected before its account exists', async () => {
  const sh = seededShell();
  addAccounts(sh, 'frida@beta.test');
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 5 * GiB });
  assert.equal(quotas(h), 'frida@beta.test:5120M\n');
  const ida = (await h.run('mailbox.create', serverAdmin, { address: 'ida@beta.test', password: PW })) as MailboxInfo;
  assert.equal(quotas(h), 'ida@beta.test:0\nfrida@beta.test:5120M\n');
  assert.deepEqual([ida.quotaBytes, ida.quotaSource], [null, 'default']);
  // And the other way round: frida created with a quota while ida exists.
  const sh2 = seededShell();
  addAccounts(sh2, 'ida@beta.test');
  const h2 = harness(sh2);
  await h2.run('mailbox.create', serverAdmin, { address: 'frida@beta.test', password: PW, quotaBytes: 5 * GiB });
  assert.equal(quotas(h2), 'ida@beta.test:0\nfrida@beta.test:5120M\n');
  assert.equal(dovecot(sh2).limitKiB('ida@beta.test'), null);
});

test('create: a stale line for the new address is replaced by exactly what was asked', async () => {
  const h = harness(shellWith(['new@alpha.test:5G']));
  await h.run('mailbox.create', serverAdmin, { address: 'new@alpha.test', password: PW });
  assert.equal(quotas(h), '');
});

test('create: the account cannot be written → the quota line is taken out again', async () => {
  const sh = seededShell();
  sh.on((argv) => argv[0] === 'sh' && argv[2] === SWAP_SCRIPT && argv[5] === PATHS.accounts, () => ({ exitCode: 1, stdout: '', stderr: 'mv: failed' }));
  const h = harness(sh);
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'new@alpha.test', password: PW, quotaBytes: 50 * MiB }), 'COMMAND_FAILED');
  assert.equal(quotas(h), '');
  assert.equal(sh.files.get(PATHS.accounts)!.includes('new@alpha.test'), false);
});

test('create: Dovecot gives the new mailbox another limit → account and quota line are taken out → COMMAND_FAILED rolledBack', async () => {
  const sh = seededShell();
  const h = harness(sh);
  dovecot(sh).report = (a, l) => (a === 'new@alpha.test' ? 1 : l);
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'new@alpha.test', password: PW, quotaBytes: 50 * MiB }), 'COMMAND_FAILED', { rolledBack: true });
  assert.equal(sh.files.get(PATHS.accounts)!.includes('new@alpha.test'), false);
  assert.equal(quotas(h), '');
});

test('delete records the own quota in the trash item and removes the line; restore sets it again; a 0.2.0 item restores without one', async () => {
  const sh = shellWith(['carl@alpha.test:300M']);
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 5 * GiB });
  const item = (await h.run('mailbox.delete', serverAdmin, { address: 'carl@alpha.test' })) as TrashItem;
  assert.equal(item.quotaBytes, 300 * MiB);
  assert.equal(quotas(h), 'ida@beta.test:0\nfrida@beta.test:5120M\n');
  assert.deepEqual(JSON.parse(sh.files.get(PATHS.trashIndex)!).items[0].quotaBytes, 300 * MiB);
  const back = (await h.run('mailbox.restore', serverAdmin, { trashId: item.id, password: PW })) as MailboxInfo;
  assert.deepEqual([back.quotaBytes, back.quotaSource], [300 * MiB, 'own']);
  assert.ok(quotas(h)!.includes('carl@alpha.test:300M\n'));

  // Deleting frida drops ida's protective line with it.
  const f = (await h.run('mailbox.delete', serverAdmin, { address: 'frida@beta.test' })) as TrashItem;
  assert.equal(f.quotaBytes, 5 * GiB);
  assert.equal(quotas(h), 'carl@alpha.test:300M\n');
  // Restoring frida protects ida again.
  await h.run('mailbox.restore', serverAdmin, { trashId: f.id, password: PW });
  assert.equal(quotas(h), 'carl@alpha.test:300M\nida@beta.test:0\nfrida@beta.test:5120M\n');

  const old = { id: '20261120-aaaaaaaa', address: 'olga@alpha.test', deletedAt: '2026-11-20T00:00:00.000Z', purgeAt: '2026-12-04T00:00:00.000Z', sizeBytes: null };
  const idx = JSON.parse(sh.files.get(PATHS.trashIndex)!);
  sh.files.set(PATHS.trashIndex, JSON.stringify({ version: 1, items: [...idx.items, old] }));
  const olga = (await h.run('mailbox.restore', serverAdmin, { trashId: old.id, password: PW })) as MailboxInfo;
  assert.deepEqual([olga.quotaBytes, olga.quotaSource], [null, 'default']);
  assert.equal(quotas(h)!.includes('olga'), false);
});

test('deactivate leaves the quota file alone; reactivate runs the plan', async () => {
  const sh = seededShell();
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  const h = harness(sh);
  await h.run('mailbox.deactivate', serverAdmin, { address: 'ida@beta.test' });
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 5 * GiB });
  assert.equal(quotas(h), 'frida@beta.test:5120M\n', 'a deactivated ida needs no protection');
  const before = quotas(h);
  await h.run('mailbox.deactivate', serverAdmin, { address: 'frida@beta.test' });
  assert.equal(quotas(h), before, 'deactivate does not touch it');
  assert.equal((await get(h, 'frida@beta.test')).quotaBytes, 5 * GiB, 'a deactivated mailbox keeps its quota');
  await h.run('mailbox.reactivate', serverAdmin, { address: 'ida@beta.test' });
  assert.equal(quotas(h), 'ida@beta.test:0\nfrida@beta.test:5120M\n', 'the line of the deactivated frida still matches ida');
  assert.equal(dovecot(sh).limitKiB('ida@beta.test'), null);
});

test('reactivate: Dovecot disagrees afterwards → the mailbox stays deactivated, the quota file is back → COMMAND_FAILED rolledBack', async () => {
  const sh = seededShell();
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 5 * GiB });
  await h.run('mailbox.deactivate', serverAdmin, { address: 'ida@beta.test' });
  const before = quotas(h);
  dovecot(sh).report = (a, l) => (a === 'ida@beta.test' ? 5120 * 1024 : l);
  await expectCode(h.run('mailbox.reactivate', serverAdmin, { address: 'ida@beta.test' }), 'COMMAND_FAILED', { rolledBack: true });
  assert.equal((await get(h, 'ida@beta.test')).status, 'deactivated');
  assert.equal(quotas(h), before);
});

/* ------------------------------------------------------------------ read-back scope, settling, one deadline */

/** The addresses of every Dovecot quota read the fake shell saw, one list per read. */
const quotaReads = (sh: FakeShell) =>
  sh.calls.filter((c) => c.argv[0] === 'sh' && c.argv[2] === QUOTA_SCRIPT).map((c) => (c.stdin ?? '').split('\n').filter(Boolean));
/** Reads that asked for more than the mailbox the task is about. */
const fullReads = (sh: FakeShell, focus: string) => quotaReads(sh).filter((r) => r.some((a) => a !== focus));
const logged = (h: Harness) => h.lines.map((l) => JSON.parse(l) as Record<string, unknown>);

/**
 * A change detector that applies each monitored file only `lag` ms after it first saw it
 * changed; until then its record keeps the hash of what it applied before.
 */
function laggingDetector(sh: FakeShell, lag: Record<string, number>): void {
  const files = [PATHS.accounts, PATHS.virtual, PATHS.quotas];
  const applied = new Map<string, string>();
  const seen = new Map<string, { content: string; at: number }>();
  for (const p of files) {
    const c = sh.files.get(p);
    if (c !== undefined) {
      applied.set(p, c);
      seen.set(p, { content: c, at: 0 });
    }
  }
  sh.on((argv) => argv[0] === 'cat' && argv[argv.length - 1] === RUNTIME.changeChecksums, () => {
    const now = Date.now();
    const lines: string[] = [];
    for (const p of files) {
      const c = sh.files.get(p);
      if (c === undefined) continue;
      if (seen.get(p)?.content !== c) seen.set(p, { content: c, at: now });
      if (now - seen.get(p)!.at >= (lag[p] ?? 0)) applied.set(p, c);
      const shown = applied.get(p);
      if (shown !== undefined) lines.push(`${sha512hex(shown)}  ${p}\n`);
    }
    return ok(lines.join(''));
  });
}

test('read-back: create on a server with an empty quota file reads back the new mailbox only; another mailbox Dovecot cannot report does not matter', async () => {
  const sh = seededShell();
  dovecot(sh).missing.add('bea@beta.test');
  const h = harness(sh);
  const info = (await h.run('mailbox.create', serverAdmin, { address: 'neu@gamma.test', password: PW })) as MailboxInfo;
  assert.equal(info.status, 'active');
  assert.equal(quotas(h), '');
  assert.ok(quotaReads(sh).length > 0, 'the new mailbox was read back');
  assert.deepEqual(fullReads(sh, 'neu@gamma.test'), [], 'no read of other mailboxes');
});

test('read-back: setQuota changes the file while another mailbox lags (old limit on the first full read, right on the second) → done, nothing undone', async () => {
  const sh = seededShell();
  const h = harness(sh);
  let reads = 0;
  dovecot(sh).report = (a, l) => (a === 'bea@beta.test' && reads++ === 0 ? 1024 * 1024 : l);
  const info = (await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB })) as MailboxInfo;
  assert.equal(info.quotaBytes, 10 * MiB);
  assert.equal(quotas(h), 'carl@alpha.test:10M\n');
  assert.equal(fullReads(sh, 'carl@alpha.test').length, 2);
  assert.ok(!h.lines.some((l) => l.includes('quota limits differ')));
});

test('read-back: a mailbox Dovecot reports nothing for on every read is not a difference: done after the settle window, one warn with the count', async () => {
  const sh = seededShell();
  dovecot(sh).missing.add('bea@beta.test');
  const h = harness(sh, {}, { applyTimeoutMs: 1000, applySettleMs: 60 });
  const started = Date.now();
  await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB });
  assert.ok(Date.now() - started >= 60, 'the settle window was waited out');
  assert.equal(quotas(h), 'carl@alpha.test:10M\n');
  const warns = logged(h).filter((l) => l.level === 'warn' && /no limit/.test(String(l.msg)));
  assert.equal(warns.length, 1);
  assert.deepEqual([warns[0]!.count, warns[0]!.mailboxes], [1, ['bea@beta.test']]);
});

test('read-back: another mailbox wrong through the whole settle window → undone, rolledBack; it was polled, not judged on one read', async () => {
  const sh = seededShell();
  const h = harness(sh);
  dovecot(sh).report = (a, l) => (a === 'bea@beta.test' ? 1024 * 1024 : l);
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB }), 'COMMAND_FAILED', { rolledBack: true, applied: 'no' });
  assert.equal(quotas(h), '');
  assert.ok(fullReads(sh, 'carl@alpha.test').length >= 2, 'polled during the settle window');
});

test('read-back: a full read that returns nothing at all verified nothing → undone', async () => {
  const sh = seededShell();
  const h = harness(sh);
  dovecot(sh).blank = (asked) => asked.length > 1;
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB }), 'COMMAND_FAILED', { rolledBack: true, applied: 'no' });
  assert.equal(quotas(h), '');
});

test('deadline: the waits of one task share one timeoutMs; a task whose three waits would each take most of it answers within one', async () => {
  const T = 300;
  const sh = seededShell();
  // The account is applied 0.9 T after the detector sees it, the quota file 0.9 T later,
  // and Dovecot shows the new limit another 0.9 T later: each wait alone stays below T.
  laggingDetector(sh, { [PATHS.accounts]: 0.9 * T, [PATHS.quotas]: 1.8 * T });
  const t0 = Date.now();
  dovecot(sh).report = (a, l) => (a === 'neu@gamma.test' && Date.now() - t0 < 2.7 * T ? 1 : l);
  const h = harness(sh, {}, { applyTimeoutMs: T, applyIntervalMs: 5, applyRollbackMs: T + 100 });
  const started = Date.now();
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'neu@gamma.test', password: PW, quotaBytes: 10 * MiB }), 'COMMAND_FAILED', { applied: 'unknown' });
  const ms = Date.now() - started;
  assert.ok(ms < T + 150, `answered after ${ms} ms`);
});

test('deadline: the wall clock stepping back during a task does not stretch its waits (a monotonic clock)', async () => {
  const sh = seededShell();
  sh.detector = 'off'; // the account is never applied: the forward wait runs out
  const h = harness(sh, {}, { applyTimeoutMs: 100, applyIntervalMs: 2 });
  const realNow = Date.now;
  let stepped = false;
  sh.on((argv) => argv[0] === 'cat' && argv[argv.length - 1] === RUNTIME.changeChecksums, () => {
    if (!stepped) {
      stepped = true;
      const offset = realNow() - 10_000; // as timesyncd does after a boot with the clock ahead
      const at = realNow();
      Date.now = () => offset + (realNow() - at);
    }
    return { exitCode: 1, stdout: '', stderr: 'cat: No such file or directory' };
  });
  const started = performance.now();
  try {
    await expectCode(h.run('mailbox.create', serverAdmin, { address: 'neu@gamma.test', password: PW }), 'COMMAND_FAILED', { applied: 'unknown' });
  } finally {
    Date.now = realNow;
  }
  const ms = performance.now() - started;
  assert.ok(stepped, 'the clock was stepped');
  assert.ok(ms < 1000, `answered after ${Math.round(ms)} ms`);
});

test('deadline: a rollback restores the files, waits only until rollbackMs after the first write, then answers rolled back and warns', async () => {
  const sh = seededShell();
  const h = harness(sh, {}, { applyTimeoutMs: 100, applyIntervalMs: 2, applySettleMs: 20, applyRollbackMs: 200 });
  dovecot(sh).report = (a, l) => {
    if (a !== 'bea@beta.test') return l;
    sh.detector = 'off'; // from the read-back on, the mailserver applies nothing any more
    return 1024 * 1024;
  };
  const started = Date.now();
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB }), 'COMMAND_FAILED', { rolledBack: true, applied: 'no' });
  const ms = Date.now() - started;
  assert.ok(ms < 300, `answered after ${ms} ms`);
  assert.equal(quotas(h), '', 'the file is restored');
  const late = logged(h).filter((l) => l.level === 'warn' && /next pass/.test(String(l.msg)));
  assert.equal(late.length, 1, 'the late rollback is logged');
  // It waited for the detector until rollbackMs after the first write, not a timeout of its own.
  assert.ok((late[0]!.ms as number) >= 200, `the rollback gave up ${String(late[0]!.ms)} ms after the first write`);
});

/* ------------------------------------------------------------------ further cases */

const hasAccount = (sh: FakeShell, a: string) => sh.files.get(PATHS.accounts)!.split('\n').some((l) => l.startsWith(a + '|'));
const swapOf = (path: string) => (argv: readonly string[]) => argv[0] === 'sh' && argv[2] === SWAP_SCRIPT && argv[5] === path;
const mvFailed = { exitCode: 1, stdout: '', stderr: 'mv: failed' };
const warnsLike = (h: Harness, re: RegExp) => logged(h).filter((l) => l.level === 'warn' && re.test(String(l.msg)));

// 1. An undo restores the quota file only when the account is verifiably out.

test('undo (1): the account cannot be taken out again → the quota file stays as planned, ida keeps her protective line; rolledBack false', async () => {
  const sh = shellWith(['frida@beta.test:5120M']);
  addAccounts(sh, 'frida@beta.test');
  const h = harness(sh);
  let swaps = 0;
  sh.on(swapOf(PATHS.accounts), (argv, stdin) => (++swaps === 1 ? sh.fallback(argv, stdin) : mvFailed));
  dovecot(sh).report = (a, l) => (a === 'bea@beta.test' ? 1024 : l); // a bystander differs: the task undoes
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'ida@beta.test', password: PW }), 'COMMAND_FAILED', { rolledBack: false, applied: 'unknown' });
  assert.ok(hasAccount(sh, 'ida@beta.test'));
  assert.equal(quotas(h), 'ida@beta.test:0\nfrida@beta.test:5120M\n');
  assert.equal(dovecot(sh).limitKiB('ida@beta.test'), null, 'ida does not take frida\'s 5 GiB');
});

test('undo (1): the accounts swap ran but its exec gave no answer → the quota file stays as planned; the answer stays applied unknown', async () => {
  const sh = shellWith(['frida@beta.test:5120M']);
  addAccounts(sh, 'frida@beta.test');
  const h = harness(sh);
  let done = false;
  sh.on(swapOf(PATHS.accounts), (argv, stdin) => {
    if (done) return sh.fallback(argv, stdin);
    done = true;
    sh.fallback(argv, stdin); // the rename happened …
    throw new TaskError('COMMAND_FAILED', 'The command did not report an exit code', { applied: 'unknown' }); // … the answer was lost
  });
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'ida@beta.test', password: PW }), 'COMMAND_FAILED', { applied: 'unknown' });
  assert.ok(hasAccount(sh, 'ida@beta.test'));
  assert.equal(quotas(h), 'ida@beta.test:0\nfrida@beta.test:5120M\n');
  assert.equal(dovecot(sh).limitKiB('ida@beta.test'), null);
});

test('undo (1): after a failed account write the accounts file cannot be read → the quota file stays as planned', async () => {
  const sh = shellWith(['frida@beta.test:5120M']);
  addAccounts(sh, 'frida@beta.test');
  const h = harness(sh);
  let failed = false;
  sh.on(swapOf(PATHS.accounts), () => {
    failed = true;
    return mvFailed;
  });
  sh.on((argv) => failed && argv[0] === 'cat' && argv[argv.length - 1] === PATHS.accounts, () => ({ exitCode: 1, stdout: '', stderr: 'cat: read error: I/O error' }));
  // The swap reported a plain failure (applied no), but nobody can tell whether the account is in.
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'ida@beta.test', password: PW }), 'COMMAND_FAILED', { applied: 'unknown' });
  assert.equal(quotas(h), 'ida@beta.test:0\nfrida@beta.test:5120M\n');
});

test('undo (1) of a restore: the account cannot be taken out → its mail directory stays where the account finds it; rolledBack false', async () => {
  const sh = seededShell();
  const dir = maildirOf('carl@alpha.test');
  sh.mkdirp(`${dir}/cur`);
  sh.files.set(`${dir}/cur/1.eml`, 'mail');
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 300 * MiB });
  const item = (await h.run('mailbox.delete', serverAdmin, { address: 'carl@alpha.test' })) as TrashItem;
  assert.equal(sh.files.has(`${dir}/cur/1.eml`), false, 'in the trash');
  let swaps = 0;
  sh.on(swapOf(PATHS.accounts), (argv, stdin) => (++swaps === 1 ? sh.fallback(argv, stdin) : mvFailed));
  dovecot(sh).report = (a, l) => (a === 'bea@beta.test' ? 1024 : l);
  await expectCode(h.run('mailbox.restore', serverAdmin, { trashId: item.id, password: PW }), 'COMMAND_FAILED', { rolledBack: false, applied: 'unknown' });
  assert.ok(hasAccount(sh, 'carl@alpha.test'));
  assert.ok(sh.files.has(`${dir}/cur/1.eml`), 'the mail stays with the active account');
  assert.equal(quotas(h), 'carl@alpha.test:300M\n', 'and so does its quota');
});

test('undo (1): the wait after an undo covers the accounts file: a detector that never applies the removal → rolled back in the files, a warn names the accounts file', async () => {
  const sh = shellWith(['frida@beta.test:5120M']);
  addAccounts(sh, 'frida@beta.test');
  const h = harness(sh);
  let frozen: string | undefined; // the accounts file as the detector applied it last
  sh.on((argv) => argv[0] === 'cat' && argv[argv.length - 1] === RUNTIME.changeChecksums, () => {
    if (frozen === undefined && hasAccount(sh, 'ida@beta.test')) frozen = sh.files.get(PATHS.accounts)!;
    const lines = [PATHS.accounts, PATHS.virtual, PATHS.quotas]
      .filter((p) => sh.files.has(p))
      .map((p) => `${sha512hex(p === PATHS.accounts && frozen !== undefined ? frozen : sh.files.get(p)!)}  ${p}\n`);
    return ok(lines.join(''));
  });
  dovecot(sh).report = (a, l) => (a === 'bea@beta.test' ? 1024 : l);
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'ida@beta.test', password: PW }), 'COMMAND_FAILED', { rolledBack: true, applied: 'no' });
  assert.equal(hasAccount(sh, 'ida@beta.test'), false);
  assert.equal(quotas(h), 'frida@beta.test:5120M\n');
  const late = warnsLike(h, /not applied them yet/);
  assert.equal(late.length, 1);
  assert.deepEqual(late[0]!.files, [PATHS.accounts]);
});

test('undo (1) of a restore: the accounts swap ran but its exec gave no answer → the mail directory and the quota line stay with the account', async () => {
  const sh = seededShell();
  const dir = maildirOf('carl@alpha.test');
  sh.mkdirp(`${dir}/cur`);
  sh.files.set(`${dir}/cur/1.eml`, 'mail');
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 300 * MiB });
  const item = (await h.run('mailbox.delete', serverAdmin, { address: 'carl@alpha.test' })) as TrashItem;
  let done = false;
  sh.on(swapOf(PATHS.accounts), (argv, stdin) => {
    if (done) return sh.fallback(argv, stdin);
    done = true;
    sh.fallback(argv, stdin);
    throw new TaskError('COMMAND_FAILED', 'The command did not report an exit code', { applied: 'unknown' });
  });
  await expectCode(h.run('mailbox.restore', serverAdmin, { trashId: item.id, password: PW }), 'COMMAND_FAILED', { applied: 'unknown' });
  assert.ok(hasAccount(sh, 'carl@alpha.test'));
  assert.ok(sh.files.has(`${dir}/cur/1.eml`), 'the mail stays with the active account');
  assert.equal(quotas(h), 'carl@alpha.test:300M\n');
});

// 2. Hand lines the image does not honour, and a BOM.

test('hand line (2) "ida@beta.test : 5G" is not ida\'s line (the image\'s grep misses it): ida is protected when frida gets a quota', async () => {
  const sh = shellWith(['ida@beta.test : 5G']);
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 10 * GiB });
  assert.equal(dovecot(sh).limitKiB('ida@beta.test'), null);
  const ida = await get(h, 'ida@beta.test');
  assert.deepEqual([ida.quotaBytes, ida.quotaSource], [null, 'default']);
  assert.ok(quotas(h)!.startsWith('ida@beta.test : 5G\n'), 'the hand line stays');
});

test('hand line (2) "ida@beta.test :5G" does not make every quota change on the server undo itself', async () => {
  const sh = shellWith(['ida@beta.test :5G']);
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB });
  await h.run('mailbox.create', serverAdmin, { address: 'new@alpha.test', password: PW, quotaBytes: 50 * MiB });
  assert.equal(quotas(h), 'ida@beta.test :5G\ncarl@alpha.test:10M\nnew@alpha.test:50M\n');
});

test('BOM (2) in front of the first line: ida keeps her 1 GiB when somebody else changes, the line keeps its BOM', async () => {
  const sh = shellWith(['\xef\xbb\xbfida@beta.test:1G', 'frida@beta.test:5G']);
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  dovecot(sh).defaultSetting = '500M';
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB });
  assert.equal(dovecot(sh).limitKiB('ida@beta.test'), 1024 * 1024);
  assert.equal(quotas(h), '\xef\xbb\xbfida@beta.test:1G\nfrida@beta.test:5G\ncarl@alpha.test:10M\n');
  assert.equal((await get(h, 'ida@beta.test')).quotaSource, 'own');
});

// 3. Adding a mailbox does not depend on Dovecot reporting it.

test('focus without a row (3): create on an empty quota file while Dovecot reports nothing for the new mailbox → done after the settle window, one warn; reactivate the same', async () => {
  const sh = seededShell();
  dovecot(sh).missing.add('neu@gamma.test');
  const h = harness(sh, {}, { applyTimeoutMs: 1000, applySettleMs: 60 });
  const started = Date.now();
  await h.run('mailbox.create', serverAdmin, { address: 'neu@gamma.test', password: PW });
  assert.ok(Date.now() - started >= 60, 'the settle window was waited out');
  assert.ok(hasAccount(sh, 'neu@gamma.test'));
  assert.equal(quotas(h), '');
  const warns = warnsLike(h, /no limit/);
  assert.equal(warns.length, 1);
  assert.deepEqual([warns[0]!.count, warns[0]!.mailboxes], [1, ['neu@gamma.test']]);
  await h.run('mailbox.deactivate', serverAdmin, { address: 'carl@alpha.test' });
  dovecot(sh).missing.add('carl@alpha.test');
  await h.run('mailbox.reactivate', serverAdmin, { address: 'carl@alpha.test' });
  assert.ok(hasAccount(sh, 'carl@alpha.test'));
});

test('focus without a row (3) after a change of the quota file: the only mailbox, not reported → one read of everybody, a warn, done (not taken for "nothing read")', async () => {
  const sh = seededShell();
  sh.files.set(PATHS.accounts, '');
  dovecot(sh).missing.add('neu@gamma.test');
  const h = harness(sh, {}, { applyTimeoutMs: 1000, applySettleMs: 60 });
  await h.run('mailbox.create', serverAdmin, { address: 'neu@gamma.test', password: PW, quotaBytes: 50 * MiB });
  assert.ok(hasAccount(sh, 'neu@gamma.test'));
  assert.equal(quotas(h), 'neu@gamma.test:50M\n');
  const all = logged(h).filter((l) => l.msg === 'quota limits read back from Dovecot');
  assert.equal(all.length, 1);
  assert.equal(all[0]!.polls, 1, 'the focus used up the settle window');
  assert.equal(warnsLike(h, /no limit/).length, 1);
});

test('quota configuration unreadable (3): with an empty quota file and no quota or budget asked, create, reactivate and restore go on (a warn); otherwise refused', async () => {
  const sh = seededShell();
  const h = harness(sh);
  dovecot(sh).defaultSetting = 'not a size'; // doveconf answers something the worker cannot read
  await h.run('mailbox.create', serverAdmin, { address: 'neu@gamma.test', password: PW });
  assert.ok(hasAccount(sh, 'neu@gamma.test'));
  assert.ok(warnsLike(h, /quota configuration/).length > 0);
  await h.run('mailbox.create', domainAdmin(['gamma.test']), { address: 'neu2@gamma.test', password: PW, budgetBytes: null });
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'q@gamma.test', password: PW, quotaBytes: 50 * MiB }), 'COMMAND_FAILED', { applied: 'no' });
  await expectCode(h.run('mailbox.create', domainAdmin(['gamma.test']), { address: 'q@gamma.test', password: PW, quotaBytes: 50 * MiB, budgetBytes: 50 * GiB }), 'COMMAND_FAILED', { applied: 'no' });
  await h.run('mailbox.deactivate', serverAdmin, { address: 'carl@alpha.test' });
  await h.run('mailbox.reactivate', serverAdmin, { address: 'carl@alpha.test' });
  const item = (await h.run('mailbox.delete', serverAdmin, { address: 'gus@gamma.test' })) as TrashItem;
  await h.run('mailbox.restore', serverAdmin, { trashId: item.id, password: PW });
  assert.ok(hasAccount(sh, 'gus@gamma.test'));
  assert.equal(quotas(h), '');
  // A line in the quota file: there is something to plan, so the refusal stands.
  sh.files.set(PATHS.quotas, 'tom@theta.test:1G\n');
  await expectCode(h.run('mailbox.create', serverAdmin, { address: 'r@gamma.test', password: PW }), 'COMMAND_FAILED', { applied: 'no' });
  assert.equal(hasAccount(sh, 'r@gamma.test'), false);
});

// 4. Restore keeps an explicit "no limit".

test('restore (4) keeps an explicit "no limit": carl@alpha.test:0 against a default of 100M comes back as :0, not with the default', async () => {
  const sh = shellWith(['carl@alpha.test:0']);
  dovecot(sh).defaultSetting = '100M';
  const h = harness(sh);
  assert.equal(dovecot(sh).limitKiB('carl@alpha.test'), null);
  const item = (await h.run('mailbox.delete', serverAdmin, { address: 'carl@alpha.test' })) as TrashItem;
  assert.equal(item.quotaBytes, null, 'the contract field stays null');
  const listed = (await h.run('trash.list', serverAdmin)) as TrashItem[];
  assert.ok(listed.every((i) => Object.keys(i).every((k) => ['id', 'address', 'domain', 'deletedAt', 'purgeAt', 'sizeBytes', 'quotaBytes'].includes(k))), 'no internal field leaks');
  assert.equal(quotas(h), '');
  const back = (await h.run('mailbox.restore', serverAdmin, { trashId: item.id, password: PW })) as MailboxInfo;
  assert.equal(quotas(h), 'carl@alpha.test:0\n');
  assert.equal(dovecot(sh).limitKiB('carl@alpha.test'), null);
  assert.deepEqual([back.quotaBytes, back.quotaSource], [null, 'own']);
});

// 5. The budget and own lines the worker cannot read.

test('budget (5): an own line the worker cannot read counts with the limit Dovecot reports; when Dovecot has none it is left out with a warn', async () => {
  const sh = shellWith(['gwen@gamma.test:45g']);
  const h = harness(sh);
  const da = domainAdmin(['gamma.test']);
  dovecot(sh).report = (a, l) => (a === 'gwen@gamma.test' ? 45 * 1024 * 1024 : l);
  await expectCode(h.run('mailbox.setQuota', da, { address: 'gus@gamma.test', quotaBytes: 50 * GiB, budgetBytes: 50 * GiB }), 'CONFLICT', { conflict: 'budget', assignedBytes: 45 * GiB });
  await h.run('mailbox.setQuota', da, { address: 'gus@gamma.test', quotaBytes: 5 * GiB, budgetBytes: 50 * GiB });
  dovecot(sh).missing.add('gwen@gamma.test');
  await h.run('mailbox.setQuota', da, { address: 'gus@gamma.test', quotaBytes: 50 * GiB, budgetBytes: 50 * GiB });
  const warns = warnsLike(h, /budget/);
  assert.equal(warns.length, 1);
  assert.equal(warns[0]!.count, 1);
});

// 6. A quota file that cannot be ordered.

test('order (6): a quota file that cannot be ordered → COMMAND_FAILED applied no (not INTERNAL), the file untouched', async () => {
  const sh = shellWith([' x@d.test:1G']);
  addAccounts(sh, '.x@d.test', 'x@d.test');
  const h = harness(sh);
  const e = await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB }), 'COMMAND_FAILED', { applied: 'no' });
  assert.match(e.message, /cannot be ordered/);
  assert.equal(quotas(h), ' x@d.test:1G\n');
});

// 7. The record write after the quota file.

test('record (7): the record write after the quota file fails → the task still waits, reads back and answers; a warn', async () => {
  const sh = seededShell();
  addAccounts(sh, 'frida@beta.test', 'ida@beta.test');
  const h = harness(sh);
  await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: 5 * GiB });
  assert.deepEqual(record(h), { 'ida@beta.test': '0' });
  sh.on(swapOf(PATHS.quotaProtective), () => mvFailed);
  const readsBefore = fullReads(sh, 'frida@beta.test').length;
  const info = (await h.run('mailbox.setQuota', serverAdmin, { address: 'frida@beta.test', quotaBytes: null })) as MailboxInfo;
  assert.equal(info.quotaBytes, null);
  assert.equal(quotas(h), '');
  assert.ok(fullReads(sh, 'frida@beta.test').length > readsBefore, 'read back');
  assert.equal(warnsLike(h, /record/).length, 1);
});

// 8. A repeated setQuota that writes nothing.

test('repeat (8): a setQuota that writes nothing waits until Dovecot shows the limit (rule 7); when it never does → applied unknown', async () => {
  const sh = shellWith(['carl@alpha.test:10M']);
  const h = harness(sh, {}, { applyTimeoutMs: 300, applyIntervalMs: 5 });
  let reads = 0;
  dovecot(sh).report = (a, l) => (a === 'carl@alpha.test' && reads++ < 5 ? null : l); // the detector has not caught up yet
  const info = (await h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB })) as MailboxInfo;
  assert.equal(info.quotaBytes, 10 * MiB);
  assert.equal(h.shell.callsTo('sh', '-c', WRITE_SCRIPT).length, 0, 'nothing written');
  dovecot(sh).report = (a, l) => (a === 'carl@alpha.test' ? null : l);
  await expectCode(h.run('mailbox.setQuota', serverAdmin, { address: 'carl@alpha.test', quotaBytes: 10 * MiB }), 'COMMAND_FAILED', { applied: 'unknown' });
});
