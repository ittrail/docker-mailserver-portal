import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidTrashId } from '@mailadmin/contract';
import { createLogger } from '../../src/log.js';
import { PATHS } from '../../src/mailserver/paths.js';
import { maildirOf, newTrashId, purgeTrash, startPurgeTimer, trashDirOf } from '../../src/mailserver/trash.js';
import { FakeShell } from '../fake-shell.js';

const NOW = new Date('2026-11-25T10:00:00.000Z');

test('newTrashId: YYYYMMDD- plus 8 [a-z0-9], valid, different each time', () => {
  const ids = new Set<string>();
  for (let i = 0; i < 200; i++) {
    const id = newTrashId(NOW);
    assert.match(id, /^20261125-[a-z0-9]{8}$/);
    assert.ok(isValidTrashId(id));
    ids.add(id);
  }
  assert.equal(ids.size, 200);
});

test('maildirOf builds /var/mail/<domain>/<local> and refuses dot components; trashDirOf refuses bad ids', () => {
  assert.equal(maildirOf('anna@alpha.test'), '/var/mail/alpha.test/anna');
  for (const bad of ['..@alpha.test', '.@alpha.test', 'a@..', 'a/b@alpha.test', 'a@b@c.test', 'noat']) {
    assert.throws(() => maildirOf(bad), (e: Error & { code?: string }) => e.code === 'INTERNAL', bad);
  }
  assert.throws(() => trashDirOf('../x'));
  assert.throws(() => trashDirOf('20261125-abc/../..'));
});

function shellWithIndex(items: unknown[]): FakeShell {
  const sh = new FakeShell();
  sh.files.set(PATHS.trashIndex, JSON.stringify({ version: 1, items }));
  return sh;
}

test('purge removes due items only; an entry with id ../x is skipped and logged, no rm for it', async () => {
  const lines: string[] = [];
  const log = createLogger('debug', (l) => lines.push(l));
  const due = { id: '20261101-aaaaaaaa', address: 'a@alpha.test', deletedAt: '2026-11-01T00:00:00.000Z', purgeAt: '2026-11-15T00:00:00.000Z', sizeBytes: 1 };
  const later = { id: '20261120-bbbbbbbb', address: 'b@alpha.test', deletedAt: '2026-11-20T00:00:00.000Z', purgeAt: '2026-12-04T00:00:00.000Z', sizeBytes: null };
  const evil = { id: '../x', address: 'c@alpha.test', deletedAt: '2026-11-01T00:00:00.000Z', purgeAt: '2026-11-15T00:00:00.000Z', sizeBytes: 1 };
  const sh = shellWithIndex([due, evil, later]);
  sh.files.set(`${PATHS.trashDir}/${due.id}/maildir/cur/1`, 'x');
  sh.files.set(`${PATHS.trashDir}/${later.id}/maildir/cur/1`, 'y');
  sh.files.set('/var/mail/x/keep', 'precious');
  const r = await purgeTrash({ shell: sh, log, now: () => NOW, backupKeep: 5 });
  assert.deepEqual(r, { purged: [due.id], skipped: 1 });
  const rms = sh.callsTo('rm', '-rf');
  assert.equal(rms.length, 1);
  assert.deepEqual(rms[0]!.argv, ['rm', '-rf', '--', `${PATHS.trashDir}/${due.id}`]);
  assert.equal(sh.files.get('/var/mail/x/keep'), 'precious');
  assert.equal(sh.files.has(`${PATHS.trashDir}/${later.id}/maildir/cur/1`), true);
  const index = JSON.parse(sh.files.get(PATHS.trashIndex)!);
  assert.deepEqual(index.items, [evil, later], 'the evil entry is kept for a human to look at');
  assert.ok(lines.some((l) => l.includes('trash index entry skipped')));
  assert.ok(lines.some((l) => l.includes('"trail"') || l.includes('trash.purge')));
});

test('purge with nothing due writes nothing', async () => {
  const sh = shellWithIndex([]);
  await purgeTrash({ shell: sh, log: createLogger('error', () => undefined), now: () => NOW, backupKeep: 5 });
  assert.equal(sh.calls.filter((c) => c.argv[0] !== 'cat').length, 0);
});

test('the purge timer runs once at start and skips while read-only', async () => {
  const runs: string[] = [];
  const sh = shellWithIndex([]);
  const deps = { shell: sh, log: createLogger('error', () => undefined), now: () => NOW, backupKeep: 5, enqueue: async <T>(job: () => Promise<T>) => { runs.push('job'); return job(); } };
  const t1 = startPurgeTimer({ ...deps, readOnly: false });
  await new Promise((r) => setTimeout(r, 20));
  t1.stop();
  assert.deepEqual(runs, ['job']);
  const t2 = startPurgeTimer({ ...deps, readOnly: true });
  await new Promise((r) => setTimeout(r, 20));
  await t2.runNow();
  t2.stop();
  assert.deepEqual(runs, ['job']);
});
