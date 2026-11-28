/**
 * `node dist/lib/summary.js <suite>…` — one table over the JSON results of the given
 * suites, then the known limitations of the image, every failure, every "not verified
 * here" item with its reason and every check that ran on a substitute. Exit code 1 when
 * anything failed or a suite left no result.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ENV } from './env.js';

interface Entry {
  file: string;
  name: string;
  outcome: 'pass' | 'fail' | 'skip' | 'todo';
  reason?: string;
  error?: string;
}

/** What no test here can show, with the reason. */
const NOT_VERIFIED_HERE = [
  'real client addresses (what fail2ban bans behind a router that forwards the ports): here clients share the Docker network',
  "the files of a real server as they are today: the seed imitates their shapes, no test reads a server",
  'the real sign-in stack (Keycloak, gateway, platform API): only the documented subset is rebuilt',
  'real DNS: the portal asks the stand-in (DNS_SERVER_OVERRIDE); nameserver discovery and fallback are not exercised',
  "NPM itself: the edge sets the headers NPM is documented to set",
  "the kernel: fail2ban's nftables drop ran on Docker Desktop's WSL2 kernel, not on a server's",
  'ClamAV/Amavis content filtering (off here)',
  'scale: paging is tested; the time a page takes with several hundred bans is not',
  'mail to real outside receivers (SPF/DKIM/DMARC as judged by others)',
  'the example stack of deploy/ on a real host (pulling the images, starting it, a certificate): here it is only rendered with `docker compose config`',
  'browsers other than Chromium; the look of the pages (judged by eye from the screenshots)',
];

function pad(s: string | number, n: number): string {
  const t = String(s);
  return t.length >= n ? t : t + ' '.repeat(n - t.length);
}

function main(): number {
  const suites = process.argv.slice(2);
  let bad = false;
  const rows: string[] = [];
  const failures: string[] = [];
  const notVerified: string[] = [];
  const substitutes: string[] = [];
  const limitations: string[] = [];
  for (const suite of suites) {
    const file = path.join(ENV.resultsDir, `${suite}.json`);
    if (!fs.existsSync(file)) {
      rows.push(`${pad(suite, 10)} ${pad('-', 6)} ${pad('-', 6)} ${pad('-', 8)} ${pad('-', 13)} NO RESULT (suite did not run)`);
      bad = true;
      continue;
    }
    const { entries } = JSON.parse(fs.readFileSync(file, 'utf8')) as { entries: Entry[] };
    const count = (o: Entry['outcome']) => entries.filter((e) => e.outcome === o).length;
    const nv = entries.filter((e) => e.outcome === 'skip' && /NOT VERIFIED HERE/i.test(e.reason ?? ''));
    rows.push(`${pad(suite, 10)} ${pad(count('pass'), 6)} ${pad(count('fail'), 6)} ${pad(count('skip') + count('todo'), 8)} ${pad(nv.length, 13)}`);
    if (count('fail') > 0) bad = true;
    for (const e of entries) {
      if (e.outcome === 'fail') failures.push(`  [${suite}] ${e.file} › ${e.name}\n      ${(e.error ?? '').split('\n')[0]}`);
      if (e.outcome === 'skip' || e.outcome === 'todo') notVerified.push(`  [${suite}] ${e.name}: ${e.reason ?? ''}`);
      if (/\[substitute\]/i.test(e.name) && e.outcome !== 'skip') substitutes.push(`  [${suite}] ${e.name} (${e.outcome})`);
      // A test named "[known limitation] …" pins a defect of the mailserver image that we flag,
      // not fix. It passes while the defect is there; when it fails, the image has changed.
      if (/\[known limitation\]/i.test(e.name)) {
        const state = e.outcome === 'pass' ? 'still present' : e.outcome === 'fail' ? 'GONE? the pinned behaviour changed, see FAILED' : e.outcome;
        limitations.push(`  [${suite}] ${e.name.replace(/\[known limitation\]\s*/i, '')} (${state})`);
      }
    }
  }
  console.log('');
  console.log(`${pad('suite', 10)} ${pad('pass', 6)} ${pad('fail', 6)} ${pad('skipped', 8)} ${pad('not verified', 13)}`);
  console.log('-'.repeat(48));
  for (const r of rows) console.log(r);
  if (limitations.length) console.log(`\nKNOWN LIMITATIONS OF THE IMAGE (flagged, not fixed; docs/dms-notes.md):\n${limitations.join('\n')}`);
  if (failures.length) console.log(`\nFAILED:\n${failures.join('\n')}`);
  if (notVerified.length) console.log(`\nNOT VERIFIED HERE / SKIPPED (with reason):\n${notVerified.join('\n')}`);
  if (substitutes.length) console.log(`\nRAN ON A SUBSTITUTE (closest to the real thing that works here):\n${substitutes.join('\n')}`);
  console.log(`\nNOT VERIFIED HERE (by the nature of this environment):\n${NOT_VERIFIED_HERE.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}`);
  console.log('');
  return bad ? 1 : 0;
}

process.exitCode = main();
