/**
 * Writes RESULTS_DIR/browser.json in the format of the other suites (lib/run-suite.ts), for
 * the summary table, and prints one line per test. Links, tokens and every secret a test
 * noted are cut out of error texts before they are printed or written.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import { ENV } from '../lib/env.js';
import { secretsSeen } from '../lib/secrets.js';

interface Entry {
  file: string;
  name: string;
  outcome: 'pass' | 'fail' | 'skip' | 'todo';
  reason?: string;
  error?: string;
  ms: number;
}

const ANSI = /\u001b\[[0-9;]*m/g;

function redact(text: string): string {
  let out = text.replace(ANSI, '').replace(/(\/(?:reset|recovery\/confirm)\/)[A-Za-z0-9_-]{8,}/g, '$1[token]');
  for (const s of secretsSeen()) if (s.length >= 8) out = out.split(s).join('[secret]');
  return out;
}

class EntryReporter implements Reporter {
  private readonly entries: Entry[] = [];

  printsToStdio(): boolean {
    return true;
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const project = test.parent.project()?.name ?? '';
    const titles = test.titlePath().filter(Boolean);
    // titlePath: project, file, describe…, title
    const name = `[${project}] ${titles.slice(2).join(' › ')}`;
    const file = path.relative(path.join(__dirname, '..'), test.location.file).replace(/\\/g, '/');
    const outcome: Entry['outcome'] = result.status === 'passed' ? 'pass' : result.status === 'skipped' ? 'skip' : 'fail';
    const entry: Entry = { file, name, outcome, ms: Math.round(result.duration) };
    if (outcome === 'skip') entry.reason = test.annotations.find((a) => a.type === 'skip' || a.type === 'fixme')?.description ?? '';
    if (outcome === 'fail') entry.error = redact(result.error?.message ?? result.status);
    this.entries.push(entry);
    const mark = outcome === 'pass' ? '✔' : outcome === 'skip' ? '﹣' : '✖';
    console.log(`${mark} ${name} (${(result.duration / 1000).toFixed(1)} s)`);
    if (entry.error) console.log(`    ${entry.error.split('\n').slice(0, 12).join('\n    ')}`);
  }

  onEnd(result: FullResult): void {
    fs.mkdirSync(ENV.resultsDir, { recursive: true });
    fs.writeFileSync(path.join(ENV.resultsDir, 'browser.json'), JSON.stringify({ finishedAt: new Date().toISOString(), status: result.status, entries: this.entries }, null, 1));
    const n = (o: Entry['outcome']) => this.entries.filter((e) => e.outcome === o).length;
    console.log(`\nbrowser: ${n('pass')} passed, ${n('fail')} failed, ${n('skip')} skipped (${result.status})`);
  }
}

export default EntryReporter;
