import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../../src/db/db.js';
import { allow, clientKey, release, pruneRateHits, retryAfterSeconds } from '../../src/policy/ratelimit.js';

const t0 = new Date('2026-11-25T10:00:00Z');
const at = (s: number) => new Date(t0.getTime() + s * 1000);

test('limit 3: three true, the fourth false, true again after the window', () => {
  const db = openDatabase(':memory:');
  assert.equal(allow(db, 'pw-addr', 'carl@alpha.test', 3, 900, at(0)), true);
  assert.equal(allow(db, 'pw-addr', 'carl@alpha.test', 3, 900, at(10)), true);
  assert.equal(allow(db, 'pw-addr', 'carl@alpha.test', 3, 900, at(20)), true);
  assert.equal(allow(db, 'pw-addr', 'carl@alpha.test', 3, 900, at(30)), false);
  assert.equal(allow(db, 'pw-addr', 'carl@alpha.test', 3, 900, at(899)), false);
  // the first hit leaves the window at 900 s
  assert.equal(allow(db, 'pw-addr', 'carl@alpha.test', 3, 900, at(901)), true);
});

test('a refused attempt is not recorded, so the limit does not slide forever', () => {
  const db = openDatabase(':memory:');
  for (let i = 0; i < 3; i++) allow(db, 'b', 'k', 3, 60, at(i));
  for (let i = 0; i < 50; i++) assert.equal(allow(db, 'b', 'k', 3, 60, at(10 + i)), false);
  assert.equal(allow(db, 'b', 'k', 3, 60, at(61)), true);
});

test('buckets and keys are independent', () => {
  const db = openDatabase(':memory:');
  for (let i = 0; i < 3; i++) allow(db, 'pw-addr', 'carl@alpha.test', 3, 900, at(i));
  assert.equal(allow(db, 'pw-addr', 'carl@alpha.test', 3, 900, at(5)), false);
  assert.equal(allow(db, 'pw-addr', 'dora@alpha.test', 3, 900, at(5)), true);
  assert.equal(allow(db, 'link-addr', 'carl@alpha.test', 3, 900, at(5)), true);
});

test('release takes back the newest hit (a correct password does not count)', () => {
  const db = openDatabase(':memory:');
  for (let i = 0; i < 3; i++) allow(db, 'b', 'k', 3, 900, at(i));
  release(db, 'b', 'k');
  assert.equal(allow(db, 'b', 'k', 3, 900, at(10)), true);
  assert.equal(allow(db, 'b', 'k', 3, 900, at(11)), false);
  release(db, 'nothing', 'there');
});

test('pruneRateHits removes hits older than the longest window', () => {
  const db = openDatabase(':memory:');
  allow(db, 'b', 'k', 3, 900, at(0));
  allow(db, 'b', 'k', 3, 900, at(5000));
  assert.equal(pruneRateHits(db, at(5000), 3600), 1);
  assert.equal((db.prepare('SELECT count(*) AS n FROM rate_hits').get() as { n: number }).n, 1);
});

test('retryAfterSeconds: until the oldest hit in the window leaves it, at least 1', () => {
  const db = openDatabase(':memory:');
  for (const s of [0, 100, 200]) allow(db, 'setup-apple', '203.0.113.9', 3, 900, at(s));
  assert.equal(allow(db, 'setup-apple', '203.0.113.9', 3, 900, at(300)), false);
  assert.equal(retryAfterSeconds(db, 'setup-apple', '203.0.113.9', 900, at(300)), 600);
  assert.equal(retryAfterSeconds(db, 'setup-apple', '203.0.113.9', 900, at(899.5)), 1);
  assert.equal(retryAfterSeconds(db, 'setup-apple', '198.51.100.1', 900, at(300)), 1, 'no hits: 1');
});

test('a client key is the IPv4 address, or the /64 of an IPv6 address; an IPv4-mapped address counts as IPv4', () => {
  assert.equal(clientKey('203.0.113.9'), '203.0.113.9');
  assert.equal(clientKey('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(clientKey('::FFFF:cb00:7109'), '203.0.113.9');
  assert.equal(clientKey('2001:db8:1:1::5'), '2001:db8:1:1::/64');
  assert.equal(clientKey('2001:0DB8:0001:0001:aaaa:bbbb:cccc:dddd'), '2001:db8:1:1::/64');
  assert.equal(clientKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(clientKey('::1'), '0:0:0:0::/64');
  assert.equal(clientKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
  assert.equal(clientKey(''), '');
  assert.equal(clientKey('not-an-ip'), 'not-an-ip');
});
