/**
 * `node dist/lib/run-suite.js <suite>` — runs one suite with node:test, one file at a
 * time (they share one mailserver), with the spec reporter on stdout and the JSON
 * reporter into RESULTS_DIR/<suite>.json.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ENV } from './env.js';

const DIST = path.resolve(__dirname, '..');

const SUITES: Record<string, (f: string) => boolean> = {
  stack: (f) => /^contract\/0\d-.*\.test\.js$/.test(f),
  contract: (f) => /^contract\/[1-9]\d-.*\.test\.js$/.test(f),
  matrix: (f) => /^matrix\/.*\.test\.js$/.test(f),
  security: (f) => /^security\/.*\.test\.js$/.test(f),
};

function listFiles(dir: string, base = DIST): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? listFiles(p, base) : [path.relative(base, p).split(path.sep).join('/')];
  });
}

function main(): number {
  const suite = process.argv[2] ?? 'stack';
  const only = process.argv.slice(3);
  const pick = SUITES[suite];
  if (!pick) {
    console.error(`unknown suite ${suite}; known: ${Object.keys(SUITES).join(', ')}`);
    return 2;
  }
  let files = listFiles(DIST).filter(pick).sort();
  if (only.length) files = files.filter((f) => only.some((o) => f.includes(o)));
  if (files.length === 0) {
    console.error(`suite ${suite}: no test files`);
    return 2;
  }
  fs.mkdirSync(ENV.resultsDir, { recursive: true });
  const out = path.join(ENV.resultsDir, `${suite}.json`);
  const args = [
    '--test',
    '--test-concurrency=1',
    '--test-reporter=spec',
    '--test-reporter-destination=stdout',
    `--test-reporter=${path.join(DIST, 'lib', 'reporter.js')}`,
    `--test-reporter-destination=${out}`,
    ...files.map((f) => path.join(DIST, f)),
  ];
  console.log(`[run-suite] ${suite}: ${files.length} file(s)`);
  const r = spawnSync(process.execPath, args, { stdio: 'inherit', cwd: DIST });
  return r.status ?? 1;
}

process.exitCode = main();
