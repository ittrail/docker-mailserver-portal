import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeShell, ok } from '../fake-shell.js';
import { WRITE_SCRIPT } from '../../src/mailserver/files.js';
import { TaskError } from '../../src/http/errors.js';

test('cat, write script, mv, cp, rm, mkdir -p, ls and test work on the in-memory files', async () => {
  const sh = new FakeShell();
  sh.files.set('/d/a.cf', 'A');
  assert.equal((await sh.exec(['cat', '/d/a.cf'])).stdout, 'A');
  assert.equal((await sh.exec(['cat', '/d/missing'])).exitCode, 1);
  assert.equal((await sh.exec(['sh', '-c', WRITE_SCRIPT, 'sh', '/d/.a.tmp', '/d/a.cf'], { stdin: 'B' })).exitCode, 0);
  assert.equal(sh.files.get('/d/.a.tmp'), 'B');
  await sh.exec(['mv', '-f', '/d/.a.tmp', '/d/a.cf']);
  assert.equal(sh.files.get('/d/a.cf'), 'B');
  assert.equal(sh.files.has('/d/.a.tmp'), false);
  assert.equal((await sh.exec(['cp', '-p', '/d/a.cf', '/x/a.cf'])).exitCode, 1, 'no parent directory');
  await sh.exec(['mkdir', '-p', '/x/y']);
  assert.equal((await sh.exec(['cp', '-p', '/d/a.cf', '/x/y/a.cf'])).exitCode, 0);
  assert.equal((await sh.exec(['ls', '-1', '/x/y'])).stdout, 'a.cf\n');
  assert.equal((await sh.exec(['test', '-d', '/x'])).exitCode, 0);
  assert.equal((await sh.exec(['test', '-e', '/x/y/a.cf'])).exitCode, 0);
  await sh.exec(['rm', '-rf', '/x']);
  assert.equal((await sh.exec(['test', '-e', '/x/y/a.cf'])).exitCode, 1);
  assert.equal((await sh.exec(['ls', '-1', '/x'])).exitCode, 2);
});

test('directories move with their content', async () => {
  const sh = new FakeShell();
  sh.files.set('/var/mail/a.test/x/cur/1', 'mail');
  sh.mkdirp('/var/mail/.trash/id1');
  assert.equal((await sh.exec(['mv', '/var/mail/a.test/x', '/var/mail/.trash/id1/maildir'])).exitCode, 0);
  assert.equal(sh.files.get('/var/mail/.trash/id1/maildir/cur/1'), 'mail');
  assert.equal(sh.isDir('/var/mail/a.test/x'), false);
});

test('scripted handlers win over the built-ins; calls and stdin are recorded', async () => {
  const sh = new FakeShell();
  sh.onPrefix(['doveadm', 'quota'], () => ok('q'));
  sh.on((argv) => argv[0] === 'cat', (argv, stdin) => ok(`override ${argv[1]} ${stdin ?? ''}`));
  assert.equal((await sh.exec(['doveadm', 'quota', 'get', '-A'])).stdout, 'q');
  assert.equal((await sh.exec(['cat', '/f'], { stdin: 's' })).stdout, 'override /f s');
  assert.equal(sh.calls.length, 2);
  assert.equal(sh.calls[1]!.stdin, 's');
  assert.equal(sh.callsTo('doveadm').length, 1);
});

test('running:false makes every exec throw MAILSERVER_UNAVAILABLE', async () => {
  const sh = new FakeShell();
  sh.running = false;
  await assert.rejects(sh.exec(['true']), (e: unknown) => e instanceof TaskError && e.code === 'MAILSERVER_UNAVAILABLE');
  assert.deepEqual(await sh.status(), { reachable: true, running: false, version: null });
});
