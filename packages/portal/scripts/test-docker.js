#!/usr/bin/env node
// Runs the portal's whole test suite inside node:24-alpine, the runtime the product
// targets. The repository is mounted read-only and copied without node_modules/dist,
// so the run installs from the lockfiles and builds from scratch.
'use strict';
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const repo = path.resolve(__dirname, '..', '..', '..');
const name = `mailadmin-pdev-test-${process.pid}`;
const args = [
  'run', '--rm', '--name', name,
  '--label', 'com.docker.compose.project=mailadmin-pdev',
  '-e', 'CI=1',
  '-v', `${repo}:/src:ro`,
  '-v', 'mailadmin-pdev-npm-cache:/root/.npm',
  'node:24-alpine',
  'sh', '/src/packages/portal/scripts/test-in-container.sh', ...process.argv.slice(2),
];
const result = spawnSync('docker', args, { stdio: 'inherit', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
