import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDatabase } from '../../src/db/db.js';
import { issueLink, peekLink, consumeLink, revokeLinks, restoreLink } from '../../src/policy/links.js';

const t0 = new Date('2026-11-25T10:00:00Z');
const at = (s: number) => new Date(t0.getTime() + s * 1000);

test('a token is 43 base64url characters; the database holds only its SHA-256', () => {
  const db = openDatabase(':memory:');
  const token = issueLink(db, 'reset', 'carl@alpha.test', 1800, t0);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  const rows = db.prepare('SELECT * FROM links').all();
  assert.equal(rows.length, 1);
  assert.ok(!JSON.stringify(rows).includes(token));
  assert.equal((rows[0] as { token_hash: string }).token_hash, createHash('sha256').update(token).digest('hex'));
});

test('peekLink does not consume; consumeLink wins once', () => {
  const db = openDatabase(':memory:');
  const token = issueLink(db, 'reset', 'carl@alpha.test', 1800, t0);
  assert.deepEqual(peekLink(db, 'reset', token, at(10)), { kind: 'reset', mailbox: 'carl@alpha.test', data: {} });
  assert.ok(peekLink(db, 'reset', token, at(20)));
  assert.ok(consumeLink(db, 'reset', token, at(30)));
  assert.equal(consumeLink(db, 'reset', token, at(31)), null);
  assert.equal(peekLink(db, 'reset', token, at(32)), null);
});

test('an expired link (ttl 1800, now + 1801 s) is null', () => {
  const db = openDatabase(':memory:');
  const token = issueLink(db, 'reset', 'carl@alpha.test', 1800, t0);
  assert.ok(peekLink(db, 'reset', token, at(1799)));
  assert.equal(peekLink(db, 'reset', token, at(1801)), null);
  assert.equal(consumeLink(db, 'reset', token, at(1801)), null);
});

test('a reset token is not accepted as recovery_confirm; a list of kinds is', () => {
  const db = openDatabase(':memory:');
  const token = issueLink(db, 'reset', 'carl@alpha.test', 1800, t0);
  assert.equal(peekLink(db, 'recovery_confirm', token, at(1)), null);
  assert.equal(consumeLink(db, 'recovery_confirm', token, at(1)), null);
  const admin = issueLink(db, 'admin_set', 'dora@alpha.test', 86400, t0);
  assert.equal(peekLink(db, ['reset', 'admin_set'], admin, at(1))?.kind, 'admin_set');
  assert.equal(consumeLink(db, ['reset', 'admin_set'], token, at(1))?.kind, 'reset');
});

test('the mailbox is stored normalized; data comes back', () => {
  const db = openDatabase(':memory:');
  const token = issueLink(db, 'recovery_confirm', ' Carl@Alpha.TEST ', 86400, t0, { address: 'carl.private@example.test' });
  assert.deepEqual(peekLink(db, 'recovery_confirm', token, at(1)), {
    kind: 'recovery_confirm',
    mailbox: 'carl@alpha.test',
    data: { address: 'carl.private@example.test' },
  });
});

test('revokeLinks ends every open link of one mailbox and no other', () => {
  const db = openDatabase(':memory:');
  const a = issueLink(db, 'reset', 'carl@alpha.test', 1800, t0);
  const b = issueLink(db, 'admin_set', 'CARL@alpha.test', 86400, t0);
  const other = issueLink(db, 'reset', 'dora@alpha.test', 1800, t0);
  revokeLinks(db, 'carl@alpha.test');
  assert.equal(peekLink(db, ['reset', 'admin_set'], a, at(1)), null);
  assert.equal(peekLink(db, ['reset', 'admin_set'], b, at(1)), null);
  assert.ok(peekLink(db, 'reset', other, at(1)));
});

test('revokeLinks can keep one link (the one just used is spent anyway)', () => {
  const db = openDatabase(':memory:');
  const a = issueLink(db, 'reset', 'carl@alpha.test', 1800, t0);
  const b = issueLink(db, 'recovery_confirm', 'carl@alpha.test', 86400, t0, { address: 'x@example.test' });
  revokeLinks(db, 'carl@alpha.test', { kinds: ['reset', 'admin_set'] });
  assert.equal(peekLink(db, 'reset', a, at(1)), null);
  assert.ok(peekLink(db, 'recovery_confirm', b, at(1)), 'a pending confirmation is not a password link');
});

test('restoreLink makes a consumed, unexpired link usable again', () => {
  const db = openDatabase(':memory:');
  const token = issueLink(db, 'reset', 'carl@alpha.test', 1800, t0);
  assert.ok(consumeLink(db, 'reset', token, at(10)));
  assert.equal(restoreLink(db, token, at(11)), true);
  assert.ok(consumeLink(db, 'reset', token, at(12)));
  assert.equal(restoreLink(db, token, at(1801)), false, 'not after expiry');
});

test('a malformed token never matches', () => {
  const db = openDatabase(':memory:');
  issueLink(db, 'reset', 'carl@alpha.test', 1800, t0);
  for (const bad of ['', 'x', 'A'.repeat(42), 'A'.repeat(44), '!'.repeat(43), 'A'.repeat(42) + '=']) {
    assert.equal(peekLink(db, 'reset', bad, at(1)), null, bad);
    assert.equal(consumeLink(db, 'reset', bad, at(1)), null, bad);
  }
});
