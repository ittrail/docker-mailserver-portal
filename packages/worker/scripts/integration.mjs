#!/usr/bin/env node
// Integration tests against the pinned docker-mailserver image.
//   1. starts a fresh mailadmin-wdev stack (seed → mailserver, invented .test data),
//   2. runs test/integration in node:24-alpine next to it (runner service),
//   3. removes the stack with its volumes again.
// INTEGRATION_FILTER=<part of a file name> runs a subset; KEEP_STACK=1 keeps the stack up
// afterwards and reuses a running one. Everything carries the project name mailadmin-wdev.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const composeFile = path.resolve(here, '..', 'test', 'integration', 'stack', 'compose.yaml');
const compose = ['compose', '-p', 'mailadmin-wdev', '-f', composeFile];
const env = { ...process.env, MSYS_NO_PATHCONV: '1', INTEGRATION_FILTER: process.env.INTEGRATION_FILTER ?? '' };
const keep = process.env.KEEP_STACK === '1';

function docker(args) {
  const r = spawnSync('docker', args, { stdio: 'inherit', env });
  if (r.error) throw r.error;
  return r.status ?? 1;
}

let status = 1;
try {
  if (!keep) docker([...compose, 'down', '-v', '--remove-orphans']);
  if (docker([...compose, 'up', '-d', '--wait', '--wait-timeout', '300', 'mailserver']) !== 0) throw new Error('the mailserver did not become healthy');
  status = docker([...compose, 'run', '--rm', 'runner']);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
} finally {
  if (!keep) docker([...compose, '--profile', 'runner', 'down', '-v', '--remove-orphans']);
}
process.exit(status);
