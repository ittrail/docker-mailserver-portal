import { test } from 'node:test';
import assert from 'node:assert/strict';
import { maskAddress } from '../../src/flows/selfservice.js';

test('maskAddress shows the first and last character of the local part and of the domain name', () => {
  assert.equal(maskAddress('carl.private@example.test'), 'c…e@e…e.test');
  assert.equal(maskAddress('Anna@Example.At'), 'a…a@e…e.at');
  assert.equal(maskAddress('a@b.test'), 'a…@b….test');
  assert.equal(maskAddress('ab@mail.example.co.uk'), 'a…b@m…o.uk');
  assert.equal(maskAddress('not an address'), '…');
});
