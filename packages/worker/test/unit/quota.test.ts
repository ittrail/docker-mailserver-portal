import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQuota, readQuota, QUOTA_SCRIPT } from '../../src/mailserver/quota.js';
import { FakeShell, ok } from '../fake-shell.js';
import { fixture } from '../helpers.js';

test('KiB are converted to bytes, "-" limit is null, MESSAGE gives the count', () => {
  const q = parseQuota(fixture('quota.tsv'));
  assert.deepEqual(q.get('anna@alpha.test'), { usedBytes: 42 * 1024, messages: 1, quotaBytes: null });
  assert.deepEqual(q.get('info@alpha.test'), { usedBytes: 2048 * 1024, messages: 17, quotaBytes: 1048576 * 1024 });
  assert.deepEqual(q.get('bea@beta.test'), { usedBytes: 0, messages: 0, quotaBytes: null });
});

test('a user with only a STORAGE row has messages null', () => {
  const q = parseQuota(fixture('quota.tsv'));
  assert.deepEqual(q.get('carl@alpha.test'), { usedBytes: 7 * 1024, messages: null, quotaBytes: null });
});

test('garbage, the header and unknown types are ignored', () => {
  const q = parseQuota('Username\tQuota name\tType\tValue\tLimit\t%\nx@y.test\tuser\tSTORAGE\tabc\t-\t0\nnot a row\nz@y.test\tuser\tFOO\t1\t-\t0\n');
  assert.deepEqual(q.get('x@y.test'), { usedBytes: null, messages: null, quotaBytes: null });
  assert.equal(q.has('z@y.test'), true);
  assert.equal(q.size, 2);
});

test('readQuota sends the addresses on stdin to the constant script, never -A', async () => {
  const sh = new FakeShell();
  sh.on((argv) => argv[0] === 'sh' && argv[2] === QUOTA_SCRIPT, () => ok(fixture('quota.tsv')));
  const q = await readQuota(sh, ['anna@alpha.test', 'carl@alpha.test']);
  assert.equal(q.get('anna@alpha.test')!.usedBytes, 42 * 1024);
  // Only asked-for addresses come back (alias dummy users are dropped).
  assert.equal(q.has('office@alpha.test'), false);
  assert.equal(sh.calls[0]!.stdin, 'anna@alpha.test\ncarl@alpha.test\n');
  assert.ok(!sh.calls.some((c) => c.argv.includes('-A')));
});

test('a failing doveadm gives an empty map, not an error', async () => {
  const sh = new FakeShell();
  sh.on((argv) => argv[0] === 'sh', () => ({ exitCode: 75, stdout: '', stderr: 'Error: quota plugin not loaded' }));
  const q = await readQuota(sh, ['anna@alpha.test']);
  assert.equal(q.size, 0);
  const empty = await readQuota(sh, []);
  assert.equal(empty.size, 0);
});
