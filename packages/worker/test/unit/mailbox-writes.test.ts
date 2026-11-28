import test from 'node:test';
import assert from 'node:assert/strict';
import type { MailboxInfo, TrashItem } from '@mailadmin/contract';
import { SWAP_SCRIPT, WRITE_SCRIPT } from '../../src/mailserver/files.js';
import { verifyPassword } from '../../src/mailserver/password.js';
import { PATHS } from '../../src/mailserver/paths.js';
import { createLogger } from '../../src/log.js';
import { domainAdmin, expectCode, fixture, harness, seededShell, serverAdmin } from '../helpers.js';

const quiet = createLogger('error', () => undefined);
const accountsOf = (h: { shell: { files: Map<string, string> } }) => h.shell.files.get(PATHS.accounts)!;
const lineOf = (text: string, address: string) => text.split('\n').find((l) => l.startsWith(address + '|'));
const PW = 'New-Strong-Pass-1';

test('create appends one line; the new file parses to the old accounts plus one; the hash verifies', async () => {
  const h = harness();
  const before = accountsOf(h);
  const info = (await h.run('mailbox.create', domainAdmin(['alpha.test']), { address: 'new.one@alpha.test', password: PW, budgetBytes: null })) as MailboxInfo;
  assert.equal(info.address, 'new.one@alpha.test');
  assert.equal(info.status, 'active');
  const after = accountsOf(h);
  assert.ok(after.startsWith(before + '\n'), 'the old content is a byte-identical prefix');
  assert.ok(after.endsWith('\n') && !after.endsWith('\n\n'), 'exactly one final newline');
  const line = after.slice(before.length + 1, -1);
  assert.match(line, /^new\.one@alpha\.test\|\{SHA512-CRYPT\}\$6\$/);
  assert.equal(verifyPassword(PW, line.slice(line.indexOf('|') + 1), quiet), true);
  assert.equal(h.shell.files.get(PATHS.virtual), fixture('virtual.cf'));
  // The password never appears in argv, stdin of any call except as hash, or the log.
  for (const c of h.shell.calls) {
    assert.ok(!c.argv.some((a) => a.includes(PW)));
    assert.ok(!(c.stdin ?? '').includes(PW));
  }
  assert.ok(!h.lines.some((l) => l.includes(PW) || l.includes('$6$')));
});

test('create on an existing / deactivated mailbox / alias source / maildir with mail → CONFLICT, nothing written', async () => {
  const h = harness();
  h.shell.files.set(`${PATHS.mailDir}/alpha.test/old/cur/1.msg`, 'x');
  const cases: Array<[string, string]> = [['carl@alpha.test', 'mailbox'], ['tara@theta.test', 'deactivated'], ['office@alpha.test', 'alias'], ['old@alpha.test', 'maildir']];
  for (const [address, conflict] of cases) {
    await expectCode(h.run('mailbox.create', serverAdmin, { address, password: PW }), 'CONFLICT', { conflict });
  }
  assert.equal(h.shell.callsTo('sh', '-c', WRITE_SCRIPT).length, 0);
  // A leftover directory without mail (index files only) does not block.
  h.shell.files.set(`${PATHS.mailDir}/alpha.test/empty/dovecot.list.index.log`, 'x');
  await h.run('mailbox.create', serverAdmin, { address: 'empty@alpha.test', password: PW });
});

test('a line added between the read and the write is kept (re-read inside the queue)', async () => {
  const sh = seededShell();
  let reads = 0;
  sh.on((argv) => argv[0] === 'cat' && argv[1] === PATHS.accounts, (argv) => {
    reads++;
    // The operator's `setup email add` lands right after the handler's first read.
    const r = sh.fallback(argv);
    if (reads === 1) sh.files.set(PATHS.accounts, sh.files.get(PATHS.accounts)! + '\nop@alpha.test|{SHA512-CRYPT}$6$op$OP');
    return r;
  });
  const h = harness(sh);
  await h.run('mailbox.setPassword', serverAdmin, { address: 'carl@alpha.test', password: PW });
  const after = accountsOf(h);
  assert.ok(after.includes('\nop@alpha.test|{SHA512-CRYPT}$6$op$OP'), 'the concurrent line survived');
  assert.equal(verifyPassword(PW, lineOf(after, 'carl@alpha.test')!.split('|')[1]!, quiet), true);
});

test('after setPassword every other line, the comment, blank and third-field line are byte-identical and in order; the file ends with exactly one \\n', async () => {
  const h = harness();
  const before = accountsOf(h);
  assert.equal(before.endsWith('\n'), false, 'the fixture has no final newline');
  await h.run('mailbox.setPassword', serverAdmin, { address: 'dora@alpha.test', password: PW });
  const after = accountsOf(h);
  assert.ok(after.endsWith('\n') && !after.endsWith('\n\n'), 'exactly one final newline');
  const b = before.split('\n');
  const a = after.slice(0, -1).split('\n');
  assert.equal(a.length, b.length);
  let changed = 0;
  for (let i = 0; i < b.length; i++) {
    if (a[i] !== b[i]) {
      changed++;
      assert.ok(b[i]!.startsWith('dora@alpha.test|'));
    }
  }
  assert.equal(changed, 1);
  assert.ok(a.includes('# added by hand for the 2026 migration') && a.includes(''));
  assert.ok(a.some((l) => l.startsWith('info@alpha.test|') && l.endsWith('|userdb_quota_rule=*:storage=1G')));
});

test('compare-and-swap in one exec: the file changes between read and swap → the operator line survives AND the change is applied', async () => {
  const sh = seededShell();
  const op = 'op@alpha.test|{SHA512-CRYPT}$6$op$OP';
  let n = 0;
  sh.on((argv) => argv[0] === 'sh' && argv[2] === WRITE_SCRIPT && argv[5] === PATHS.accounts, (argv, stdin) => {
    // The operator's `setup email add` appends while the worker's temp file is being written,
    // i.e. after the worker read the file and before it swaps.
    if (++n === 1) sh.files.set(PATHS.accounts, sh.files.get(PATHS.accounts)! + '\n' + op + '\n');
    return sh.fallback(argv, stdin);
  });
  const h = harness(sh);
  await h.run('mailbox.setPassword', serverAdmin, { address: 'carl@alpha.test', password: PW });
  const after = accountsOf(h);
  assert.ok(after.split('\n').includes(op), 'the concurrent line survived');
  assert.equal(verifyPassword(PW, lineOf(after, 'carl@alpha.test')!.split('|')[1]!, quiet), true, 'the change is applied too');
  const swaps = sh.callsTo('sh', '-c', SWAP_SCRIPT).filter((c) => c.argv[5] === PATHS.accounts);
  assert.equal(swaps.length, 2, 'one refused swap, one retry');
  assert.ok(![...sh.files.keys()].some((p) => p.endsWith('.tmp')));
});

test('compare-and-swap: three mismatches in a row → COMMAND_FAILED applied no; the worker never touched the file', async () => {
  const sh = seededShell();
  const original = sh.files.get(PATHS.accounts)!;
  let n = 0;
  sh.on((argv) => argv[0] === 'sh' && argv[2] === WRITE_SCRIPT && argv[5] === PATHS.accounts, (argv, stdin) => {
    n++;
    sh.files.set(PATHS.accounts, sh.files.get(PATHS.accounts)! + `\nop${n}@alpha.test|{SHA512-CRYPT}$6$op$OP`);
    return sh.fallback(argv, stdin);
  });
  const h = harness(sh);
  await expectCode(h.run('mailbox.setPassword', serverAdmin, { address: 'carl@alpha.test', password: PW }), 'COMMAND_FAILED', { applied: 'no' });
  assert.equal(n, 3);
  // Exactly the operator's three appends, nothing of the worker's.
  assert.equal(accountsOf(h), original + '\nop1@alpha.test|{SHA512-CRYPT}$6$op$OP\nop2@alpha.test|{SHA512-CRYPT}$6$op$OP\nop3@alpha.test|{SHA512-CRYPT}$6$op$OP');
  assert.ok(![...sh.files.keys()].some((p) => p.endsWith('.tmp')));
});

test('the mailserver goes away after the backup → MAILSERVER_UNAVAILABLE, accounts file unchanged', async () => {
  const sh = seededShell();
  const original = sh.files.get(PATHS.accounts);
  sh.on((argv) => argv[0] === 'cp', (argv) => {
    const r = sh.fallback(argv);
    sh.running = false;
    return r;
  });
  const h = harness(sh);
  await expectCode(h.run('mailbox.setPassword', serverAdmin, { address: 'carl@alpha.test', password: PW }), 'MAILSERVER_UNAVAILABLE');
  assert.equal(sh.files.get(PATHS.accounts), original);
});

test('setPassword: NOT_FOUND for unknown, CONFLICT for deactivated', async () => {
  const h = harness();
  await expectCode(h.run('mailbox.setPassword', serverAdmin, { address: 'ghost@alpha.test', password: PW }), 'NOT_FOUND');
  await expectCode(h.run('mailbox.setPassword', serverAdmin, { address: 'tara@theta.test', password: PW }), 'CONFLICT', { conflict: 'deactivated' });
});

test('a change the mailserver does not apply in time → COMMAND_FAILED applied unknown (file is written)', async () => {
  const sh = seededShell();
  sh.detector = 'off';
  const h = harness(sh);
  await expectCode(h.run('mailbox.setPassword', serverAdmin, { address: 'carl@alpha.test', password: PW }), 'COMMAND_FAILED', { applied: 'unknown' });
});

test('deactivate then reactivate → accounts file byte-identical to the start; the line moved verbatim', async () => {
  const h = harness();
  const start = accountsOf(h);
  const carl = lineOf(start, 'carl@alpha.test')!;
  const d = (await h.run('mailbox.deactivate', domainAdmin(['alpha.test']), { address: 'carl@alpha.test' })) as MailboxInfo;
  assert.equal(d.status, 'deactivated');
  assert.equal(lineOf(accountsOf(h), 'carl@alpha.test'), undefined);
  assert.ok(h.shell.files.get(PATHS.deactivated)!.split('\n').includes(carl));
  assert.equal(h.shell.files.get(PATHS.virtual), fixture('virtual.cf'), 'aliases untouched');
  assert.equal(h.shell.callsTo('doveadm', 'kick', '--', 'carl@alpha.test').length, 1);
  await expectCode(h.run('mailbox.deactivate', serverAdmin, { address: 'carl@alpha.test' }), 'CONFLICT', { conflict: 'deactivated' });

  const r = (await h.run('mailbox.reactivate', domainAdmin(['alpha.test']), { address: 'carl@alpha.test' })) as MailboxInfo;
  assert.equal(r.status, 'active');
  // Every line back in place, byte for byte; the file now ends with \n (it had none).
  assert.equal(accountsOf(h), start + '\n');
  assert.ok(!h.shell.files.get(PATHS.deactivated)!.includes('carl@alpha.test'));
  await expectCode(h.run('mailbox.reactivate', serverAdmin, { address: 'carl@alpha.test' }), 'CONFLICT', { conflict: 'active' });
  await expectCode(h.run('mailbox.reactivate', serverAdmin, { address: 'ghost@alpha.test' }), 'NOT_FOUND');
});

test('deactivate the last line of a file without final newline, then reactivate → same lines, one final \\n', async () => {
  const h = harness();
  const start = accountsOf(h);
  await h.run('mailbox.deactivate', serverAdmin, { address: 'kai@kappa.test' });
  assert.ok(accountsOf(h).endsWith('\n') && !accountsOf(h).includes('kai@'));
  await h.run('mailbox.reactivate', serverAdmin, { address: 'kai@kappa.test' });
  assert.equal(accountsOf(h), start + '\n');
  // With a final newline from the start, the round trip is byte-identical.
  await h.run('mailbox.deactivate', serverAdmin, { address: 'carl@alpha.test' });
  await h.run('mailbox.reactivate', serverAdmin, { address: 'carl@alpha.test' });
  assert.equal(accountsOf(h), start + '\n');
});

test('every file a write task writes ends with \\n (docs/dms-notes.md F2/F9)', async () => {
  const h = harness();
  h.shell.files.set(`${PATHS.mailDir}/alpha.test/carl/cur/1.msg`, 'x');
  await h.run('mailbox.create', serverAdmin, { address: 'nl@alpha.test', password: PW });
  await h.run('mailbox.setPassword', serverAdmin, { address: 'anna@alpha.test', password: PW });
  await h.run('mailbox.deactivate', serverAdmin, { address: 'boss@alpha.test' });
  await h.run('mailbox.reactivate', serverAdmin, { address: 'boss@alpha.test' });
  const item = (await h.run('mailbox.delete', serverAdmin, { address: 'carl@alpha.test' })) as TrashItem;
  await h.run('mailbox.restore', serverAdmin, { trashId: item.id, password: PW });
  await h.run('alias.addTarget', serverAdmin, { alias: 'nl2@alpha.test', target: 'anna@alpha.test' });
  const writes = h.shell.callsTo('sh', '-c', WRITE_SCRIPT);
  assert.ok(writes.length >= 10);
  for (const w of writes) assert.ok(w.stdin === '' || w.stdin!.endsWith('\n'), `${w.argv[4]}: ${JSON.stringify(w.stdin!.slice(-20))}`);
});

test('reactivate after other changes appends the line; CONFLICT when the address became an alias', async () => {
  const h = harness();
  await h.run('mailbox.deactivate', serverAdmin, { address: 'carl@alpha.test' });
  await h.run('mailbox.setPassword', serverAdmin, { address: 'anna@alpha.test', password: PW });
  await h.run('mailbox.reactivate', serverAdmin, { address: 'carl@alpha.test' });
  assert.ok(lineOf(accountsOf(h), 'carl@alpha.test'));
  assert.ok(accountsOf(h).split('\n').at(-2)!.startsWith('carl@alpha.test|'));
  assert.ok(accountsOf(h).endsWith('\n'));

  await h.run('mailbox.deactivate', serverAdmin, { address: 'boss@alpha.test' });
  h.shell.files.set(PATHS.virtual, h.shell.files.get(PATHS.virtual) + 'boss@alpha.test anna@alpha.test\n');
  await expectCode(h.run('mailbox.reactivate', serverAdmin, { address: 'boss@alpha.test' }), 'CONFLICT', { conflict: 'alias' });
});

test('delete: account line gone, maildir in the trash, virtual byte-identical, index has the item', async () => {
  const h = harness();
  h.shell.files.set(`${PATHS.mailDir}/alpha.test/carl/cur/1.msg`, 'x'.repeat(100));
  const virtual = h.shell.files.get(PATHS.virtual);
  const item = (await h.run('mailbox.delete', domainAdmin(['alpha.test']), { address: 'carl@alpha.test' })) as TrashItem;
  assert.match(item.id, /^20261125-[a-z0-9]{8}$/);
  assert.equal(item.address, 'carl@alpha.test');
  assert.equal(item.domain, 'alpha.test');
  assert.equal(item.deletedAt, '2026-11-25T10:00:00.000Z');
  assert.equal(item.purgeAt, '2026-12-09T10:00:00.000Z');
  assert.equal(item.sizeBytes, 100);
  assert.equal(lineOf(accountsOf(h), 'carl@alpha.test'), undefined);
  assert.equal(h.shell.files.get(PATHS.virtual), virtual, 'aliases pointing to carl stay');
  assert.equal(h.shell.files.get(`${PATHS.trashDir}/${item.id}/maildir/cur/1.msg`), 'x'.repeat(100));
  assert.equal(h.shell.isDir(`${PATHS.mailDir}/alpha.test/carl`), false);
  const index = JSON.parse(h.shell.files.get(PATHS.trashIndex)!);
  assert.deepEqual(index.items, [{ id: item.id, address: 'carl@alpha.test', deletedAt: item.deletedAt, purgeAt: item.purgeAt, sizeBytes: 100, quotaBytes: null }]);
  const listed = (await h.run('trash.list', domainAdmin(['alpha.test']))) as TrashItem[];
  assert.deepEqual(listed, [item]);
  assert.deepEqual(await h.run('trash.list', domainAdmin(['beta.test'])), []);
});

test('delete a mailbox without directory and a deactivated one; unknown → NOT_FOUND', async () => {
  const h = harness();
  const a = (await h.run('mailbox.delete', serverAdmin, { address: 'dora@alpha.test' })) as TrashItem;
  assert.equal(a.sizeBytes, null);
  const b = (await h.run('mailbox.delete', serverAdmin, { address: 'tara@theta.test' })) as TrashItem;
  assert.equal(b.address, 'tara@theta.test');
  assert.ok(!h.shell.files.get(PATHS.deactivated)!.includes('tara@'));
  await expectCode(h.run('mailbox.delete', serverAdmin, { address: 'ghost@alpha.test' }), 'NOT_FOUND');
  assert.equal(((await h.run('trash.list', serverAdmin)) as TrashItem[]).length, 2);
});

test('the eleventh delete in an hour → LIMIT_EXCEEDED, and nothing is deleted', async () => {
  const h = harness();
  const list = ['anna', 'boss', 'carl', 'dora', 'emil', 'fritz', 'gina', 'hans', 'info'].map((l) => `${l}@alpha.test`).concat(['bea@beta.test']);
  for (const address of list) await h.run('mailbox.delete', serverAdmin, { address });
  const before = accountsOf(h);
  await expectCode(h.run('mailbox.delete', serverAdmin, { address: 'bert@beta.test' }), 'LIMIT_EXCEEDED', { limit: 10 });
  assert.equal(accountsOf(h), before);
  h.now.value = new Date(h.now.value.getTime() + 60 * 60 * 1000 + 1);
  await h.run('mailbox.delete', serverAdmin, { address: 'bert@beta.test' });
});

test('restore: CONFLICT when the address exists again; else account with new password and maildir back', async () => {
  const h = harness();
  h.shell.files.set(`${PATHS.mailDir}/alpha.test/carl/cur/1.msg`, 'mail');
  const item = (await h.run('mailbox.delete', serverAdmin, { address: 'carl@alpha.test' })) as TrashItem;
  await h.run('mailbox.create', serverAdmin, { address: 'carl@alpha.test', password: PW });
  await expectCode(h.run('mailbox.restore', serverAdmin, { trashId: item.id, password: PW }), 'CONFLICT', { conflict: 'mailbox' });
  await h.run('mailbox.delete', serverAdmin, { address: 'carl@alpha.test' });
  await expectCode(h.run('mailbox.restore', serverAdmin, { trashId: '20261125-zzzzzzzz', password: PW }), 'NOT_FOUND');
  const info = (await h.run('mailbox.restore', serverAdmin, { trashId: item.id, password: 'Restored-Pass-12' })) as MailboxInfo;
  assert.equal(info.status, 'active');
  assert.equal(h.shell.files.get(`${PATHS.mailDir}/alpha.test/carl/cur/1.msg`), 'mail');
  const line = lineOf(accountsOf(h), 'carl@alpha.test')!;
  assert.equal(verifyPassword('Restored-Pass-12', line.split('|')[1]!, quiet), true);
  const left = (await h.run('trash.list', serverAdmin)) as TrashItem[];
  assert.ok(!left.some((i) => i.id === item.id));
  assert.equal(h.shell.isDir(`${PATHS.trashDir}/${item.id}`), false);
});

test('restore is refused when the address became an alias', async () => {
  const h = harness();
  const item = (await h.run('mailbox.delete', serverAdmin, { address: 'dora@alpha.test' })) as TrashItem;
  h.shell.files.set(PATHS.virtual, h.shell.files.get(PATHS.virtual) + 'dora@alpha.test anna@alpha.test\n');
  await expectCode(h.run('mailbox.restore', serverAdmin, { trashId: item.id, password: PW }), 'CONFLICT', { conflict: 'alias' });
});

test('read-only: every mailbox write is refused before any command', async () => {
  const h = harness(seededShell(), { WORKER_READ_ONLY: 'true' });
  for (const [task, params] of [['mailbox.create', { address: 'x@alpha.test', password: PW }], ['mailbox.delete', { address: 'carl@alpha.test' }], ['mailbox.deactivate', { address: 'carl@alpha.test' }]] as const) {
    await expectCode(h.run(task, serverAdmin, params), 'READ_ONLY');
  }
  assert.equal(h.shell.calls.length, 0);
});
