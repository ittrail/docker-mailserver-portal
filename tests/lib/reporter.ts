/**
 * node:test reporter that writes one JSON document: every test with its outcome, and
 * for skipped tests the reason. The summary table (lib/summary.ts) reads it.
 *
 * Convention: a check that cannot run in this environment is skipped with a reason
 * starting "NOT VERIFIED HERE:"; a check that runs on a stand-in for the real thing has
 * "[substitute]" in its name. Both are listed in the summary, never dropped.
 */
interface Entry {
  file: string;
  name: string;
  outcome: 'pass' | 'fail' | 'skip' | 'todo';
  reason?: string;
  ms?: number;
  error?: string;
}

interface TestEventData {
  name: string;
  file?: string;
  skip?: string | boolean;
  todo?: string | boolean;
  details?: { duration_ms?: number; type?: string; error?: { message?: string; cause?: unknown } };
}

async function* jsonReporter(source: AsyncIterable<{ type: string; data: TestEventData }>) {
  const entries: Entry[] = [];
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const d = event.data;
    if (d.details?.type === 'suite') continue;
    const base = { file: (d.file ?? '').replace(/^.*\/dist\//, ''), name: d.name, ms: Math.round(d.details?.duration_ms ?? 0) };
    if (d.skip !== undefined && d.skip !== false) {
      entries.push({ ...base, outcome: 'skip', reason: typeof d.skip === 'string' ? d.skip : '' });
    } else if (d.todo !== undefined && d.todo !== false) {
      entries.push({ ...base, outcome: 'todo', reason: typeof d.todo === 'string' ? d.todo : '' });
    } else if (event.type === 'test:pass') {
      entries.push({ ...base, outcome: 'pass' });
    } else {
      const err = d.details?.error;
      const cause = err?.cause instanceof Error ? err.cause.message : err?.cause !== undefined ? String(err.cause) : '';
      entries.push({ ...base, outcome: 'fail', error: (cause || err?.message || 'failed').slice(0, 2000) });
    }
  }
  yield `${JSON.stringify({ finishedAt: new Date().toISOString(), entries }, null, 2)}\n`;
}

// node --test-reporter loads this file as a module whose export IS the reporter.
export = jsonReporter;
