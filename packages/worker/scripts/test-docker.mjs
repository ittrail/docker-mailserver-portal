#!/usr/bin/env node
// Runs the worker's unit tests inside node:24-alpine, the runtime the product targets.
// The repository is mounted read-only; sources are copied into the container (without
// node_modules and dist), installed from the lockfiles and built there, so nothing on
// the host is touched. Docker hygiene: every resource carries the prefix mailadmin-wdev.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const name = `mailadmin-wdev-unit-${randomBytes(4).toString('hex')}`;

const script = [
  'set -eu',
  'node --version',
  'mkdir -p /work',
  'tar -C /src --exclude=node_modules --exclude=dist -cf - tsconfig.base.json packages/contract packages/worker | tar -C /work -xf -',
  'cd /work/packages/contract && npm ci --no-audit --no-fund --loglevel=error && npm run build --silent',
  'cd /work/packages/worker && npm ci --no-audit --no-fund --loglevel=error',
  'npm test',
].join('\n');

const args = [
  'run', '--rm', '--name', name,
  '--label', 'com.docker.compose.project=mailadmin-wdev',
  '-v', `${repoRoot}:/src:ro`,
  '-v', 'mailadmin-wdev-npm-cache:/root/.npm',
  'node:24-alpine', 'sh', '-c', script,
];

const result = spawnSync('docker', args, { stdio: 'inherit', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
