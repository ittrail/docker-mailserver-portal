import test from 'node:test';
import assert from 'node:assert/strict';
import { DeleteBreaker } from '../../src/guard/breaker.js';
import { TaskError } from '../../src/http/errors.js';

const MIN = 60_000;

test('max 2: the third check within the hour throws LIMIT_EXCEEDED', () => {
  let now = 1_000_000;
  const b = new DeleteBreaker(2, () => now);
  b.check();
  b.record();
  now += 10 * MIN;
  b.check();
  b.record();
  now += 10 * MIN;
  assert.throws(() => b.check(), (e: unknown) => e instanceof TaskError && e.code === 'LIMIT_EXCEEDED');
});

test('once the oldest record is 61 minutes old, it passes again', () => {
  let now = 1_000_000;
  const b = new DeleteBreaker(2, () => now);
  b.record();
  now += 30 * MIN;
  b.record();
  now += 30 * MIN; // oldest is 60 min old: still counts
  assert.throws(() => b.check());
  now += 1 * MIN; // oldest is 61 min old
  b.check();
  b.record();
  assert.throws(() => b.check());
});

test('checks alone do not count; max 0 refuses every delete', () => {
  let now = 0;
  const b = new DeleteBreaker(2, () => now);
  for (let i = 0; i < 10; i++) b.check();
  now += 1;
  b.check();
  const none = new DeleteBreaker(0, () => now);
  assert.throws(() => none.check(), (e: unknown) => e instanceof TaskError && e.code === 'LIMIT_EXCEEDED');
});
