import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate, createPrivateKey, createPublicKey } from 'node:crypto';
import { selfSigned } from '../dev-cert.js';

test('dev certificate: self-signed for localhost and 127.0.0.1, valid now, key matches', () => {
  const { key, cert } = selfSigned('localhost');
  const x = new X509Certificate(cert);
  assert.equal(x.checkHost('localhost'), 'localhost');
  assert.equal(x.checkIP('127.0.0.1'), '127.0.0.1');
  assert.match(x.subject, /CN=localhost/);
  assert.ok(x.verify(createPublicKey(createPrivateKey(key))), 'signed by its own key');
  assert.ok(Date.parse(x.validFrom) <= Date.now() && Date.now() < Date.parse(x.validTo));
  assert.equal(x.ca, false);
});
