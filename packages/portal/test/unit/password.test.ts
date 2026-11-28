import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkNewPassword, commonPasswordCount } from '../../src/policy/password.js';

test('11 characters, non-ASCII, a space at the edge or more than 128 characters → shape', () => {
  assert.deepEqual(checkNewPassword('abcdefghijk', 'carl@alpha.test'), { ok: false, reason: 'shape' });
  assert.deepEqual(checkNewPassword('Grüße-aus-Wien-2026', 'carl@alpha.test'), { ok: false, reason: 'shape' });
  assert.deepEqual(checkNewPassword(' leading-space-pw', 'carl@alpha.test'), { ok: false, reason: 'shape' });
  assert.deepEqual(checkNewPassword('trailing-space-pw ', 'carl@alpha.test'), { ok: false, reason: 'shape' });
  assert.deepEqual(checkNewPassword('x'.repeat(129), 'carl@alpha.test'), { ok: false, reason: 'shape' });
  assert.deepEqual(checkNewPassword('Zq7-'.repeat(32), 'carl@alpha.test'), { ok: true }, '128 characters');
});

test('the address itself and its local part → is_address, case-insensitive', () => {
  assert.deepEqual(checkNewPassword('Carl.Meier@Alpha.test', 'carl.meier@alpha.test'), { ok: false, reason: 'is_address' });
  assert.deepEqual(checkNewPassword('MailboxOwner', 'mailboxowner@alpha.test'), { ok: false, reason: 'is_address' });
  assert.deepEqual(checkNewPassword('mailboxowner', 'MailboxOwner@Alpha.Test'), { ok: false, reason: 'is_address' });
});

test('an entry of the built-in list in mixed case → common', () => {
  assert.ok(commonPasswordCount() >= 1000);
  assert.deepEqual(checkNewPassword('QwertyQwerty', 'carl@alpha.test'), { ok: false, reason: 'common' });
  assert.deepEqual(checkNewPassword('1QAZ2wsx3EDC', 'carl@alpha.test'), { ok: false, reason: 'common' });
});

test('"correct horse battery" is fine; no composition rules', () => {
  assert.deepEqual(checkNewPassword('correct horse battery', 'carl@alpha.test'), { ok: true });
  assert.deepEqual(checkNewPassword('alllowercaseletters', 'carl@alpha.test'), { ok: true });
});
