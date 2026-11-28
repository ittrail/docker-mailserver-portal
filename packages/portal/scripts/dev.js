#!/usr/bin/env node
// `npm run dev`: the portal with the fake worker, a printing mailer and a test sign-in, in
// node:24-alpine under the project label mailadmin-pdev, on https://localhost:38080 (the
// test sign-in on http://localhost:38081). `npm run dev -- stop` removes the container.
// DEV_PORT=38090 moves both (portal on DEV_PORT, sign-in on DEV_PORT + 1; 38000–38098) when
// 38080 is taken; DEV_MINIMAL=1 leaves the optional instance settings unset; DEV_NO_SIGNER=1
// lets the fake worker sign without reporting a signer.
'use strict';
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const repo = path.resolve(__dirname, '..', '..', '..');
const name = 'mailadmin-pdev-dev';
const env = { ...process.env, MSYS_NO_PATHCONV: '1' };
const docker = (args, opts = {}) => spawnSync('docker', args, { stdio: 'inherit', env, ...opts });

docker(['rm', '-f', name], { stdio: 'ignore' });
if (process.argv[2] === 'stop') process.exit(0);

const port = Number(process.env.DEV_PORT ?? '38080');
if (!Number.isInteger(port) || port < 38000 || port > 38098) {
  console.error('DEV_PORT must be a whole number from 38000 to 38098');
  process.exit(1);
}
const portal = `https://localhost:${port}`;
const signin = `http://localhost:${port + 1}`;

const result = docker([
  'run', '-d', '--name', name,
  '--label', 'com.docker.compose.project=mailadmin-pdev',
  '-p', `127.0.0.1:${port}:8080`,
  '-p', `127.0.0.1:${port + 1}:8081`,
  '-e', `DEV_PUBLIC_URL=${portal}`,
  '-e', `DEV_SIGNIN_URL=${signin}`,
  ...(process.env.DEV_MINIMAL === '1' ? ['-e', 'DEV_MINIMAL=1'] : []),
  ...(process.env.DEV_NO_SIGNER === '1' ? ['-e', 'DEV_NO_SIGNER=1'] : []),
  '-v', `${repo}:/src:ro`,
  '-v', 'mailadmin-pdev-npm-cache:/root/.npm',
  'node:24-alpine',
  'sh', '/src/packages/portal/scripts/dev-in-container.sh',
]);
if (result.status !== 0) process.exit(result.status ?? 1);
console.log(`started ${name}; it installs and builds first (about a minute).`);
console.log(`follow it with: docker logs -f ${name}`);
console.log(`then open ${portal} (self-signed certificate). Stop with: npm run dev -- stop`);
