import test from 'node:test';
import assert from 'node:assert/strict';
import { WriteQueue } from '../../src/guard/queue.js';

const tick = () => new Promise((r) => setTimeout(r, 5));

test('two writes started together run one after the other, in start order', async () => {
  const q = new WriteQueue();
  const events: string[] = [];
  const job = (name: string) => async () => {
    events.push(`${name}:start`);
    await tick();
    await tick();
    events.push(`${name}:end`);
    return name;
  };
  const results = await Promise.all([q.run(job('a')), q.run(job('b')), q.run(job('c'))]);
  assert.deepEqual(results, ['a', 'b', 'c']);
  assert.deepEqual(events, ['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
});

test('a throwing job does not block the next and keeps its error', async () => {
  const q = new WriteQueue();
  const first = q.run(async () => {
    await tick();
    throw new Error('first failed');
  });
  const second = q.run(async () => 'second ran');
  await assert.rejects(first, /first failed/);
  assert.equal(await second, 'second ran');
});

test('a synchronous throw inside a job is a rejection, not a crash', async () => {
  const q = new WriteQueue();
  await assert.rejects(q.run(() => { throw new Error('sync'); }), /sync/);
  assert.equal(await q.run(async () => 1), 1);
});

test('idle reports whether something is queued or running', async () => {
  const q = new WriteQueue();
  assert.equal(q.idle, true);
  const p = q.run(async () => { await tick(); });
  assert.equal(q.idle, false);
  await p;
  assert.equal(q.idle, true);
  await q.drain();
});
