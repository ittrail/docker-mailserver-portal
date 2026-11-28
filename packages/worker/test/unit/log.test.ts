import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../../src/log.js';

function capture(level: 'debug' | 'info' | 'warn' | 'error' = 'debug') {
  const lines: string[] = [];
  const log = createLogger(level, (line) => lines.push(line));
  return { log, lines };
}

test('one line of valid JSON with ts, level, msg', () => {
  const { log, lines } = capture();
  log.info('hello', { reqId: 'r1', n: 3 });
  assert.equal(lines.length, 1);
  const line = lines[0]!;
  assert.ok(!line.includes('\n'));
  const obj = JSON.parse(line);
  assert.equal(obj.level, 'info');
  assert.equal(obj.msg, 'hello');
  assert.equal(obj.reqId, 'r1');
  assert.equal(obj.n, 3);
  assert.match(obj.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
});

test('password, hash, token and authorization are redacted at any depth', () => {
  const { log, lines } = capture();
  log.info('x', {
    password: 'p1-secret',
    nested: { hash: 'h-secret', deeper: [{ token: 't-secret' }, { Authorization: 'Bearer a-secret' }] },
    newPassword: 'np-secret',
  });
  const text = lines[0]!;
  for (const secret of ['p1-secret', 'h-secret', 't-secret', 'a-secret', 'np-secret']) {
    assert.ok(!text.includes(secret), secret);
  }
  const obj = JSON.parse(text);
  assert.equal(obj.password, '[redacted]');
  assert.equal(obj.nested.hash, '[redacted]');
  assert.equal(obj.nested.deeper[0].token, '[redacted]');
  assert.equal(obj.nested.deeper[1].Authorization, '[redacted]');
});

test('crypt hashes and private keys inside free text are scrubbed', () => {
  const { log, lines } = capture();
  log.warn('cmd failed', { stderr: 'bad line a@b.test|{SHA512-CRYPT}$6$abcdefgh$XYZxyz0123/.abc more' });
  log.warn('key', { stderr: '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----' });
  assert.ok(!lines[0]!.includes('$6$abcdefgh'));
  assert.ok(!lines[1]!.includes('MIIabc'));
});

test('levels below the configured one are dropped', () => {
  const { log, lines } = capture('warn');
  log.debug('d');
  log.info('i');
  log.warn('w');
  log.error('e');
  assert.deepEqual(lines.map((l) => JSON.parse(l).msg), ['w', 'e']);
});

test('audit lines (the trail) are written whatever the level', () => {
  const { log, lines } = capture('error');
  log.audit('task', { outcome: 'ok' });
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]!).level, 'info');
});

test('errors, circular values and fields named like base keys do not break the line', () => {
  const { log, lines } = capture();
  const circ: Record<string, unknown> = { a: 1 };
  circ.self = circ;
  log.error('boom', { err: new Error('inner'), circ, ts: 'spoof', level: 'spoof', msg: 'spoof' });
  const obj = JSON.parse(lines[0]!);
  assert.equal(obj.level, 'error');
  assert.equal(obj.msg, 'boom');
  assert.notEqual(obj.ts, 'spoof');
  assert.equal(obj.err.message, 'inner');
  assert.equal(obj.circ.self, '[circular]');
});
