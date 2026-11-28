import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { StaleFile, SWAP_SCRIPT, SWAP_STALE_EXIT, sha512hex, withRetry, writeFileAtomic, WRITE_SCRIPT } from '../../src/mailserver/files.js';
import { changeApplied, parseChecksums, waitUntilApplied } from '../../src/mailserver/apply.js';
import { PATHS, RUNTIME } from '../../src/mailserver/paths.js';
import { FakeShell, fail } from '../fake-shell.js';
import { expectCode } from '../helpers.js';

const T0 = new Date('2026-11-25T10:00:00.000Z');
const at = (s: number) => new Date(T0.getTime() + s * 1000);
const backups = (sh: FakeShell) => [...sh.files.keys()].filter((p) => p.startsWith(PATHS.backups + '/')).sort();

test('the backup holds the old content; the file the new one; no temp file stays', async () => {
  const sh = new FakeShell();
  sh.files.set(PATHS.virtual, 'old\n');
  await writeFileAtomic(sh, PATHS.virtual, 'new\n', { backupKeep: 5, now: T0 });
  assert.equal(sh.files.get(PATHS.virtual), 'new\n');
  assert.deepEqual(backups(sh), [`${PATHS.backups}/postfix-virtual.cf.20261125T100000Z`]);
  assert.equal(sh.files.get(backups(sh)[0]!), 'old\n');
  assert.ok(![...sh.files.keys()].some((p) => p.endsWith('.tmp')));
  // The content went on stdin to the constant script; the path only as an argument.
  const w = sh.callsTo('sh', '-c', WRITE_SCRIPT)[0]!;
  assert.equal(w.stdin, 'new\n');
});

test('backupKeep 2: after three writes only the two newest backups remain; same second → suffix', async () => {
  const sh = new FakeShell();
  sh.files.set(PATHS.virtual, 'v0\n');
  await writeFileAtomic(sh, PATHS.virtual, 'v1\n', { backupKeep: 2, now: at(0) });
  await writeFileAtomic(sh, PATHS.virtual, 'v2\n', { backupKeep: 2, now: at(1) });
  await writeFileAtomic(sh, PATHS.virtual, 'v3\n', { backupKeep: 2, now: at(1) });
  assert.deepEqual(backups(sh), [`${PATHS.backups}/postfix-virtual.cf.20261125T100001Z`, `${PATHS.backups}/postfix-virtual.cf.20261125T100001Z-1`]);
  assert.equal(sh.files.get(backups(sh)[0]!), 'v1\n');
  assert.equal(sh.files.get(backups(sh)[1]!), 'v2\n');
});

test('rotation never touches other files in the backup directory', async () => {
  const sh = new FakeShell();
  sh.files.set(PATHS.virtual, 'v0\n');
  sh.files.set(`${PATHS.backups}/postfix-virtual.cf.manual-copy`, 'mine');
  sh.files.set(`${PATHS.backups}/postfix-accounts.cf.20200101T000000Z`, 'other');
  for (let i = 1; i <= 3; i++) await writeFileAtomic(sh, PATHS.virtual, `v${i}\n`, { backupKeep: 1, now: at(i) });
  assert.equal(sh.files.get(`${PATHS.backups}/postfix-virtual.cf.manual-copy`), 'mine');
  assert.equal(sh.files.get(`${PATHS.backups}/postfix-accounts.cf.20200101T000000Z`), 'other');
});

test('a new file gets no backup', async () => {
  const sh = new FakeShell();
  sh.mkdirp(PATHS.stateDir);
  await writeFileAtomic(sh, PATHS.deactivated, 'x|y\n', { backupKeep: 5, now: T0 });
  assert.equal(sh.files.get(PATHS.deactivated), 'x|y\n');
  assert.deepEqual(backups(sh), []);
});

test('a failing mv leaves the original untouched and throws COMMAND_FAILED; the temp file is removed', async () => {
  const sh = new FakeShell();
  sh.files.set(PATHS.virtual, 'old\n');
  sh.onPrefix(['mv'], () => fail('mv: cannot move: Read-only file system'));
  await expectCode(writeFileAtomic(sh, PATHS.virtual, 'new\n', { backupKeep: 5, now: T0 }), 'COMMAND_FAILED', { applied: 'no' });
  assert.equal(sh.files.get(PATHS.virtual), 'old\n');
  assert.ok(![...sh.files.keys()].some((p) => p.endsWith('.tmp')));
});

test('a failed backup aborts the write', async () => {
  const sh = new FakeShell();
  sh.files.set(PATHS.virtual, 'old\n');
  sh.onPrefix(['cp'], () => fail('cp: No space left on device'));
  await expectCode(writeFileAtomic(sh, PATHS.virtual, 'new\n', { backupKeep: 5, now: T0 }), 'COMMAND_FAILED', { applied: 'no' });
  assert.equal(sh.files.get(PATHS.virtual), 'old\n');
  assert.equal(sh.callsTo('sh', '-c', WRITE_SCRIPT).length, 0);
});

test('a temp file that does not hold what was written is never swapped in', async () => {
  const sh = new FakeShell();
  sh.files.set(PATHS.virtual, 'old\n');
  sh.on((argv) => argv[0] === 'sh' && argv[2] === WRITE_SCRIPT, (argv, stdin) => {
    sh.files.set(argv[4]!, (stdin ?? '').slice(0, 2));
    return { exitCode: 0, stdout: '', stderr: '' };
  });
  await expectCode(writeFileAtomic(sh, PATHS.virtual, 'new\n', { backupKeep: 5, now: T0 }), 'COMMAND_FAILED');
  assert.equal(sh.files.get(PATHS.virtual), 'old\n');
});

test('compare-and-swap: a change after the read → StaleFile, target untouched, temp file gone; withRetry retries', async () => {
  const sh = new FakeShell();
  sh.files.set(PATHS.virtual, 'a\n');
  await assert.rejects(writeFileAtomic(sh, PATHS.virtual, 'a\nb\n', { backupKeep: 5, now: T0, expect: 'something else\n' }), StaleFile);
  assert.equal(sh.files.get(PATHS.virtual), 'a\n');
  assert.ok(![...sh.files.keys()].some((p) => p.endsWith('.tmp')));
  let n = 0;
  await expectCode(withRetry(async () => {
    n++;
    throw new StaleFile(PATHS.virtual);
  }), 'COMMAND_FAILED', { applied: 'no' });
  assert.equal(n, 3);
});

test('compare-and-swap is ONE exec: the swap script gets temp file, target and the SHA-512 of the content as read; no separate re-read', async () => {
  const sh = new FakeShell();
  sh.files.set(PATHS.virtual, 'a\n');
  await writeFileAtomic(sh, PATHS.virtual, 'a\nb\n', { backupKeep: 5, now: T0, expect: 'a\n' });
  assert.equal(sh.files.get(PATHS.virtual), 'a\nb\n');
  const swaps = sh.callsTo('sh', '-c', SWAP_SCRIPT);
  assert.equal(swaps.length, 1);
  const [, , , , tmp, target, expected] = swaps[0]!.argv;
  assert.match(tmp!, /\/\.postfix-virtual\.cf\.mailadmin-[0-9a-f]{12}\.tmp$/);
  assert.equal(target, PATHS.virtual);
  assert.equal(expected, sha512hex('a\n'));
  const iSwap = sh.calls.indexOf(swaps[0]!);
  const iWrite = sh.calls.findIndex((c) => c.argv[2] === WRITE_SCRIPT);
  assert.ok(!sh.calls.slice(iWrite, iSwap).some((c) => c.argv[0] === 'cat' && c.argv[1] === PATHS.virtual), 'no re-read of the target outside the swap');
  assert.equal(sh.callsTo('mv').length, 0, 'the rename happens inside the swap script');
  // A file that must not exist yet: the sentinel 'absent'.
  sh.mkdirp(PATHS.stateDir);
  await writeFileAtomic(sh, PATHS.deactivated, 'x|y\n', { backupKeep: 5, now: T0, expect: null });
  assert.equal(sh.callsTo('sh', '-c', SWAP_SCRIPT)[1]!.argv[6], 'absent');
  await assert.rejects(writeFileAtomic(sh, PATHS.deactivated, 'x|z\n', { backupKeep: 5, now: T0, expect: null }), StaleFile);
  assert.equal(sh.files.get(PATHS.deactivated), 'x|y\n');
});

test('every file the worker writes ends with \\n: other content is refused before anything is touched', async () => {
  const sh = new FakeShell();
  sh.files.set(PATHS.virtual, 'a\n');
  await expectCode(writeFileAtomic(sh, PATHS.virtual, 'a\nb', { backupKeep: 5, now: T0 }), 'INTERNAL');
  assert.equal(sh.files.get(PATHS.virtual), 'a\n');
  assert.equal(sh.calls.length, 0);
  // An empty file is fine (no lines, nothing to terminate).
  await writeFileAtomic(sh, PATHS.virtual, '', { backupKeep: 5, now: T0 });
  assert.equal(sh.files.get(PATHS.virtual), '');
});

/** The real swap script under a real POSIX shell (busybox ash in node:24-alpine; dash in the image). */
const hasShell = spawnSync('sh', ['-c', 'command -v sha512sum && command -v mv'], { encoding: 'utf8' }).status === 0;
test('the swap script itself: equal → rename; different, vanished or unexpectedly present → exit code SWAP_STALE_EXIT, nothing renamed', { skip: !hasShell && 'no POSIX sh with sha512sum here' }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mailadmin-swap-'));
  try {
    const target = path.join(dir, 'postfix accounts.cf');
    const tmp = path.join(dir, '.tmp file');
    const swap = (expected: string) => spawnSync('sh', ['-c', SWAP_SCRIPT, 'sh', tmp, target, expected], { encoding: 'utf8', cwd: dir }).status;

    writeFileSync(target, 'a|1\n');
    writeFileSync(tmp, 'a|1\nb|2\n');
    assert.equal(swap(sha512hex('a|1\n')), 0);
    assert.equal(readFileSync(target, 'latin1'), 'a|1\nb|2\n');
    assert.equal(existsSync(tmp), false);

    writeFileSync(tmp, 'mine\n');
    assert.equal(swap(sha512hex('a|1\n')), SWAP_STALE_EXIT, 'the target changed since it was read');
    assert.equal(readFileSync(target, 'latin1'), 'a|1\nb|2\n');
    assert.equal(existsSync(tmp), true, 'the temp file is left for the worker to remove');

    assert.equal(swap('absent'), SWAP_STALE_EXIT, 'expected absent, but it exists');
    rmSync(target);
    assert.equal(swap(sha512hex('a|1\nb|2\n')), SWAP_STALE_EXIT, 'expected present, but it vanished');
    assert.equal(swap('absent'), 0);
    assert.equal(readFileSync(target, 'latin1'), 'mine\n');
    // A value that tries to be shell code is only ever compared, never run.
    writeFileSync(tmp, 'x\n');
    assert.equal(swap('$(touch pwned)'), SWAP_STALE_EXIT);
    assert.equal(existsSync(path.join(dir, 'pwned')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('latin1 bytes and CRLF survive a write unchanged', async () => {
  const sh = new FakeShell();
  sh.files.set(PATHS.virtual, '# café\r\na b\r\n');
  const content = '# café\r\na b\r\nÿ\n';
  await writeFileAtomic(sh, PATHS.virtual, content, { backupKeep: 5, now: T0 });
  assert.equal(sh.files.get(PATHS.virtual), content);
});

test('changeApplied: recorded hash of what was written, or of a later version by somebody else', async () => {
  const sh = new FakeShell();
  sh.detector = 'off';
  const before = 'a|1\n';
  const written = 'a|1\nb|2\n';
  sh.files.set(PATHS.accounts, written);
  sh.files.set(RUNTIME.changeChecksums, '');
  assert.equal(await changeApplied(sh, PATHS.accounts, before, written), false);
  sh.detector = 'auto';
  assert.equal(await changeApplied(sh, PATHS.accounts, before, written), true);
  // Somebody appended a line after us and the detector applied that version.
  sh.files.set(PATHS.accounts, written + 'c|3\n');
  assert.equal(await changeApplied(sh, PATHS.accounts, before, written), true);
  // The record still shows the content from before our change.
  sh.detector = 'off';
  const { sha512hex } = await import('../../src/mailserver/files.js');
  sh.files.set(RUNTIME.changeChecksums, `${sha512hex(before)}  ${PATHS.accounts}\n`);
  sh.files.set(PATHS.accounts, before);
  assert.equal(await changeApplied(sh, PATHS.accounts, before, written), false);
  assert.equal(parseChecksums(`${'a'.repeat(128)}  /x y\nnot a line\n`).get('/x y'), 'a'.repeat(128));
});

test('waitUntilApplied polls until true; on timeout COMMAND_FAILED with applied unknown', async () => {
  let n = 0;
  await waitUntilApplied(async () => ++n >= 3, { timeoutMs: 1000, intervalMs: 1 });
  assert.equal(n, 3);
  await expectCode(waitUntilApplied(async () => false, { timeoutMs: 20, intervalMs: 5 }), 'COMMAND_FAILED', { applied: 'unknown' });
});
