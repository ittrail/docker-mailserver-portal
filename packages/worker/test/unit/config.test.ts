import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfigError, loadConfig } from '../../src/config.js';

const TOKEN = 'x'.repeat(32);
const CONTAINER = 'mailadmin-wdev-mailserver-1';
/** The required variables; every other one has a default. */
const BASE = { WORKER_TOKEN: TOKEN, MAILSERVER_CONTAINER: CONTAINER };

test('missing token throws', () => {
  assert.throws(() => loadConfig({ MAILSERVER_CONTAINER: CONTAINER }), /WORKER_TOKEN/);
});

test('31-character token throws, 32 is accepted', () => {
  assert.throws(() => loadConfig({ ...BASE, WORKER_TOKEN: 'x'.repeat(31) }), /WORKER_TOKEN/);
  assert.equal(loadConfig(BASE).token, TOKEN);
});

test('MAILSERVER_CONTAINER is required: missing or empty throws a ConfigError naming it', () => {
  for (const env of [{ WORKER_TOKEN: TOKEN }, { WORKER_TOKEN: TOKEN, MAILSERVER_CONTAINER: '' }]) {
    assert.throws(
      () => loadConfig(env),
      (e: unknown) => e instanceof ConfigError && /MAILSERVER_CONTAINER/.test(e.message) && /required/.test(e.message),
    );
  }
});

test('WORKER_TOKEN and MAILSERVER_CONTAINER both missing: the one error names both', () => {
  assert.throws(
    () => loadConfig({}),
    (e: unknown) =>
      e instanceof ConfigError && /WORKER_TOKEN/.test(e.message) && /MAILSERVER_CONTAINER/.test(e.message) && e.problems.length === 2,
  );
});

test('every problem is collected before the start ends, in a fixed order, the token never echoed', () => {
  const secret = 'short-secret-value';
  try {
    loadConfig({ WORKER_TOKEN: secret, MAILSERVER_CONTAINER: 'a b', DOCKER_SOCKET: 'rel', LOG_LEVEL: 'loud', PORT: '0', DKIM_KEY_BITS: '3000', BACKUP_KEEP: 'x' });
    assert.fail('expected a throw');
  } catch (e) {
    assert.ok(e instanceof ConfigError);
    assert.deepEqual(e.problems.map((p) => p.split(' ')[0]), ['WORKER_TOKEN', 'MAILSERVER_CONTAINER', 'DOCKER_SOCKET', 'LOG_LEVEL', 'DKIM_KEY_BITS', 'PORT', 'BACKUP_KEEP']);
    assert.equal(e.message, e.problems.join('; '));
    assert.ok(!e.message.includes(secret));
  }
});

test('defaults', () => {
  const c = loadConfig(BASE);
  assert.equal(c.port, 8081);
  assert.equal(c.container, CONTAINER);
  assert.equal(c.dockerSocket, '/var/run/docker.sock');
  assert.equal(c.readOnly, true);
  assert.equal(c.maxDeletesPerHour, 10);
  assert.equal(c.trashRetentionDays, 14);
  assert.equal(c.backupKeep, 50);
  assert.equal(c.dkimKeyBits, 2048);
  assert.equal(c.logLevel, 'info');
});

test('WORKER_READ_ONLY: only the literal "false" turns it off', () => {
  assert.equal(loadConfig(BASE).readOnly, true);
  assert.equal(loadConfig({ ...BASE, WORKER_READ_ONLY: 'false' }).readOnly, false);
  for (const value of ['0', 'no', 'FALSE ', 'False', '', 'true', 'off']) {
    assert.equal(loadConfig({ ...BASE, WORKER_READ_ONLY: value }).readOnly, true, JSON.stringify(value));
  }
});

test('numbers are validated', () => {
  assert.throws(() => loadConfig({ ...BASE, MAX_DELETES_PER_HOUR: 'ten' }), /MAX_DELETES_PER_HOUR/);
  assert.throws(() => loadConfig({ ...BASE, MAX_DELETES_PER_HOUR: '1.5' }), /MAX_DELETES_PER_HOUR/);
  assert.throws(() => loadConfig({ ...BASE, MAX_DELETES_PER_HOUR: '-1' }), /MAX_DELETES_PER_HOUR/);
  assert.equal(loadConfig({ ...BASE, MAX_DELETES_PER_HOUR: '3' }).maxDeletesPerHour, 3);
  assert.throws(() => loadConfig({ ...BASE, PORT: '70000' }), /PORT/);
  assert.throws(() => loadConfig({ ...BASE, TRASH_RETENTION_DAYS: '0' }), /TRASH_RETENTION_DAYS/);
  assert.throws(() => loadConfig({ ...BASE, BACKUP_KEEP: '0' }), /BACKUP_KEEP/);
  assert.throws(() => loadConfig({ ...BASE, DKIM_KEY_BITS: '1024' }), /DKIM_KEY_BITS/);
  assert.equal(loadConfig({ ...BASE, DKIM_KEY_BITS: '4096' }).dkimKeyBits, 4096);
});

test('container name, socket and log level are validated; the message names variable and reason', () => {
  for (const bad of ['../x', 'a b', '-leading-dash', 'x'.repeat(129)]) {
    assert.throws(() => loadConfig({ ...BASE, MAILSERVER_CONTAINER: bad }), /MAILSERVER_CONTAINER is not a valid container name/, bad);
  }
  assert.equal(loadConfig({ ...BASE, MAILSERVER_CONTAINER: 'odd.name_1' }).container, 'odd.name_1');
  assert.equal(loadConfig({ ...BASE, DOCKER_SOCKET: 'tcp://127.0.0.1:2375' }).dockerSocket, 'tcp://127.0.0.1:2375');
  assert.throws(() => loadConfig({ ...BASE, DOCKER_SOCKET: 'http://x' }), /DOCKER_SOCKET/);
  assert.throws(() => loadConfig({ ...BASE, DOCKER_SOCKET: 'relative.sock' }), /DOCKER_SOCKET/);
  assert.equal(loadConfig({ ...BASE, LOG_LEVEL: 'debug' }).logLevel, 'debug');
  assert.throws(() => loadConfig({ ...BASE, LOG_LEVEL: 'verbose' }), /LOG_LEVEL/);
});

test('the error message never contains the token', () => {
  const bad = 'short-secret-value';
  try {
    loadConfig({ ...BASE, WORKER_TOKEN: bad });
    assert.fail('expected a throw');
  } catch (e) {
    assert.ok(!String((e as Error).message).includes(bad));
  }
});
