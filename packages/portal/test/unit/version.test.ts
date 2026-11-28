import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PORTAL_VERSION } from '../../src/version.js';

const ROOT = path.resolve(__dirname, '../../..');
const json = (file: string) => JSON.parse(readFileSync(path.join(ROOT, file), 'utf8'));

test('the portal states one version: package.json and both places in the lock file', () => {
  const pkg = json('package.json');
  const lock = json('package-lock.json');
  // The number itself is checked at release: scripts/build-images.sh builds an image only when
  // package.json says the version of the tag.
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.version, pkg.version, 'package-lock.json version');
  assert.equal(lock.packages[''].version, pkg.version, 'package-lock.json packages[""].version');
});

test('the running portal reports the version of its package.json (shown on the overview)', () => {
  assert.equal(PORTAL_VERSION, json('package.json').version);
});
