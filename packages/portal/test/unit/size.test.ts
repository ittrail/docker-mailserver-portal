/**
 * The size input of a quota (whole MB from 10 MB to 1 TB, 1 GB =
 * 1024 MB as on the mailserver) and how a usage reads. Every input in the
 * wild gets a reason, never an exception.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LIMITS } from '@mailadmin/contract';
import { parseSize, sizeForInput, usageLevel, usageText } from '../../src/views/size.js';

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const TiB = 1024 * GiB;

test('parseSize: plain examples', () => {
  assert.deepEqual(parseSize('5', 'GB'), { ok: true, bytes: 5368709120 });
  assert.deepEqual(parseSize('5,5', 'GB'), { ok: true, bytes: 5905580032 });
  assert.deepEqual(parseSize('5.5', 'GB'), { ok: true, bytes: 5905580032 });
  assert.deepEqual(parseSize('512', 'MB'), { ok: true, bytes: 536870912 });
});

test('parseSize: every input in the wild has its reason', () => {
  const cases: Array<[string, 'MB' | 'GB', string]> = [
    ['', 'GB', 'empty'],
    ['   ', 'MB', 'empty'],
    ['0', 'GB', 'too_small'],
    ['0', 'MB', 'too_small'],
    ['-5', 'GB', 'not_a_number'],
    ['-0', 'MB', 'not_a_number'],
    ['1e3', 'MB', 'not_a_number'],
    ['5 GB', 'GB', 'not_a_number'],
    ['5,5,5', 'GB', 'not_a_number'],
    ['5.', 'GB', 'not_a_number'],
    [',5', 'GB', 'not_a_number'],
    ['0x10', 'MB', 'not_a_number'],
    ['Infinity', 'GB', 'not_a_number'],
    ['NaN', 'GB', 'not_a_number'],
    ['٥', 'GB', 'not_a_number'],
    ['5.5', 'MB', 'not_whole_mb'],
    ['0,0001', 'GB', 'not_whole_mb'],
    ['9', 'MB', 'too_small'],
    // MB mistaken for GB, and the other way round
    ['5', 'MB', 'too_small'],
    ['5000', 'GB', 'too_large'],
    ['1025', 'GB', 'too_large'],
    ['99999999999999999999999', 'MB', 'too_large'],
  ];
  for (const [text, unit, reason] of cases) {
    assert.deepEqual(parseSize(text, unit), { ok: false, reason }, `${JSON.stringify(text)} ${unit}`);
  }
});

test('parseSize: the limits themselves, spaces around the number and leading zeros are fine', () => {
  assert.deepEqual(parseSize('10', 'MB'), { ok: true, bytes: LIMITS.QUOTA_MIN_BYTES });
  assert.deepEqual(parseSize('1024', 'GB'), { ok: true, bytes: LIMITS.QUOTA_MAX_BYTES });
  assert.deepEqual(parseSize(' 2 ', 'GB'), { ok: true, bytes: 2 * GiB });
  assert.deepEqual(parseSize('0010', 'MB'), { ok: true, bytes: 10 * MiB });
  assert.deepEqual(parseSize('0,5', 'GB'), { ok: true, bytes: 512 * MiB });
  assert.deepEqual(parseSize('1.25', 'GB'), { ok: true, bytes: 1280 * MiB });
});

test('parseSize with the limits of a budget: up to 1024 TB', () => {
  const budget = { minBytes: LIMITS.BUDGET_MIN_BYTES, maxBytes: LIMITS.BUDGET_MAX_BYTES };
  assert.deepEqual(parseSize('2048', 'GB', budget), { ok: true, bytes: 2 * TiB });
  assert.deepEqual(parseSize(String(1024 * 1024), 'GB', budget), { ok: true, bytes: LIMITS.BUDGET_MAX_BYTES });
  assert.deepEqual(parseSize(String(1024 * 1024 + 1), 'GB', budget), { ok: false, reason: 'too_large' });
  assert.deepEqual(parseSize('9', 'MB', budget), { ok: false, reason: 'too_small' });
});

test('a separator with exactly three digits after it is refused as ambiguous (50.000 is not saved as 50); other fractions stay valid', () => {
  const budget = { minBytes: LIMITS.BUDGET_MIN_BYTES, maxBytes: LIMITS.BUDGET_MAX_BYTES };
  for (const [text, unit] of [
    ['50.000', 'GB'],
    ['50,000', 'GB'],
    ['1.024', 'MB'],
    ['5.120', 'MB'],
    ['2,500', 'GB'],
    ['999.999', 'MB'],
    [' 10.240 ', 'MB'],
  ] as const) {
    assert.deepEqual(parseSize(text, unit), { ok: false, reason: 'ambiguous' }, `${JSON.stringify(text)} ${unit}`);
  }
  // a budget the same way, also where the number would be within its limits either way
  assert.deepEqual(parseSize('50.000', 'GB', budget), { ok: false, reason: 'ambiguous' });
  assert.deepEqual(parseSize('1,500', 'GB', budget), { ok: false, reason: 'ambiguous' });
  // what stays valid
  assert.deepEqual(parseSize('5.5', 'GB'), { ok: true, bytes: 5632 * MiB });
  assert.deepEqual(parseSize('5,5', 'GB'), { ok: true, bytes: 5632 * MiB });
  assert.deepEqual(parseSize('0,25', 'GB'), { ok: true, bytes: 256 * MiB });
  assert.deepEqual(parseSize('1,0625', 'GB'), { ok: true, bytes: 1088 * MiB });
  assert.deepEqual(parseSize('50000', 'MB'), { ok: true, bytes: 50000 * MiB });
  assert.deepEqual(parseSize('50000', 'GB', budget), { ok: true, bytes: 50000 * GiB });
  // a whole part 0 is no group of thousands: 0,125 GB is 128 MB
  assert.deepEqual(parseSize('0,125', 'GB'), { ok: true, bytes: 128 * MiB });
  // three digits without a separator are a plain number
  assert.deepEqual(parseSize('500', 'MB'), { ok: true, bytes: 500 * MiB });
});

test('sizeForInput: the largest unit that shows the value without a fraction', () => {
  assert.deepEqual(sizeForInput(5368709120), { text: '5', unit: 'GB' });
  assert.deepEqual(sizeForInput(536870912), { text: '512', unit: 'MB' });
  assert.deepEqual(sizeForInput(5905580032), { text: '5632', unit: 'MB' });
  assert.deepEqual(sizeForInput(TiB), { text: '1024', unit: 'GB' });
  // a limit set by hand in K (not whole MiB) rounds up to the next MB
  assert.deepEqual(sizeForInput(10 * MiB + 1), { text: '11', unit: 'MB' });
});

test('usageText: "3,2 von 5 GB"; a smaller unit for the usage keeps its own', () => {
  assert.equal(usageText('de', Math.round(3.2 * GiB), 5 * GiB), '3,2 von 5 GB');
  assert.equal(usageText('en', Math.round(3.2 * GiB), 5 * GiB), '3.2 of 5 GB');
  assert.equal(usageText('de', 200 * MiB, 5 * GiB), '200 MB von 5 GB');
  assert.equal(usageText('en', null, 5 * GiB), '– of 5 GB');
});

test('usageLevel: nearly full from 90 %, full from 100 %, nothing without a limit or a usage', () => {
  assert.equal(usageLevel(Math.round(0.89 * GiB), GiB), 'ok');
  assert.equal(usageLevel(Math.round(0.9 * GiB), GiB), 'nearly_full');
  assert.equal(usageLevel(GiB - 1, GiB), 'nearly_full');
  assert.equal(usageLevel(GiB, GiB), 'full');
  assert.equal(usageLevel(2 * GiB, GiB), 'full');
  assert.equal(usageLevel(GiB, null), null);
  assert.equal(usageLevel(null, GiB), null);
});
