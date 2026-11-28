import test from 'node:test';
import assert from 'node:assert/strict';
import { Demuxer, frame } from '../../src/docker/demux.js';

function feed(chunks: Buffer[]): { stdout: string; stderr: string } {
  const d = new Demuxer();
  for (const c of chunks) d.push(c);
  const out = d.finish();
  return { stdout: out.stdout.toString('utf8'), stderr: out.stderr.toString('utf8') };
}

test('interleaved stdout and stderr frames', () => {
  const all = Buffer.concat([frame(1, 'out1 '), frame(2, 'err1 '), frame(1, 'out2'), frame(2, 'err2')]);
  assert.deepEqual(feed([all]), { stdout: 'out1 out2', stderr: 'err1 err2' });
});

test('frames split across chunk boundaries, at every possible offset', () => {
  const all = Buffer.concat([frame(1, 'hello '), frame(2, 'warn'), frame(1, 'world')]);
  for (let i = 1; i < all.length; i++) {
    for (let j = i; j < all.length; j++) {
      const r = feed([all.subarray(0, i), all.subarray(i, j), all.subarray(j)]);
      assert.deepEqual(r, { stdout: 'hello world', stderr: 'warn' }, `${i}/${j}`);
    }
  }
});

test('one byte at a time', () => {
  const all = Buffer.concat([frame(1, 'ä€😀'), frame(2, 'x')]);
  const chunks = [...all].map((b) => Buffer.from([b]));
  assert.deepEqual(feed(chunks), { stdout: 'ä€😀', stderr: 'x' });
});

test('an empty frame', () => {
  assert.deepEqual(feed([Buffer.concat([frame(1, ''), frame(1, 'a'), frame(2, '')])]), { stdout: 'a', stderr: '' });
});

test('a 100 kB frame', () => {
  const big = 'x'.repeat(100 * 1024);
  const all = Buffer.concat([frame(1, big), frame(2, 'e')]);
  const chunks: Buffer[] = [];
  for (let i = 0; i < all.length; i += 7000) chunks.push(all.subarray(i, i + 7000));
  const r = feed(chunks);
  assert.equal(r.stdout.length, big.length);
  assert.equal(r.stdout, big);
  assert.equal(r.stderr, 'e');
});

test('a truncated stream is reported', () => {
  const all = frame(1, 'abcdef');
  const d = new Demuxer();
  d.push(all.subarray(0, all.length - 2));
  assert.throws(() => d.finish(), /truncated/);
});

test('output beyond the limit is refused', () => {
  const d = new Demuxer(10);
  assert.throws(() => d.push(frame(1, 'x'.repeat(11))), /limit/);
});
