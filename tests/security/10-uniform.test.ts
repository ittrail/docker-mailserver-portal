/**
 * Uniform answers: "Passwort vergessen" and the mailbox sign-in answer the
 * same way whether the address exists, has a recovery address, is deactivated or is not an
 * address at all — in status, body and time. 30 requests per case, interleaved; the medians
 * must lie within 100 ms of each other, and no answer comes faster than the
 * floor LOGIN_MIN_RESPONSE_MS (500 ms).
 *
 * Runs on the main portal, whose rate limits are raised (compose.yaml): the limiter's path is
 * covered in 20-ratelimits on portal-alt.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freshLocal, passwordOf } from '../lib/fixtures.js';
import { callWorker, ok, serverAdmin } from '../lib/worker.js';
import { newSession } from '../lib/signin.js';
import { ensureAdmins, has } from '../lib/portal.js';
import { recordSecret } from '../lib/secrets.js';

const N = 30;
const FLOOR_MS = 500;
let deactivated = '';
let deactivatedPw = '';

before(async () => {
  const root = await ensureAdmins();
  const r = await root.post('/admin/domains/beta.test/mailboxes/kim%40beta.test/recovery', { address: 'recovery1@portal.test' }, { csrfPage: '/admin/domains/beta.test/mailboxes/kim%40beta.test' });
  assert.ok(has(r.body, 'flash-recovery-set'), `setting kim's recovery address: status ${r.status}`);
  const local = freshLocal('uni');
  deactivated = `${local}@gamma.test`;
  deactivatedPw = `Dummy-${local}-0001`;
  recordSecret(deactivatedPw);
  ok(await callWorker('mailbox.create', serverAdmin, { address: deactivated, password: deactivatedPw }));
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: deactivated }));
});

/** The body without what differs per request by design (CSRF field, CSP nonce). */
function normalized(body: string): string {
  return body.replace(/(name="_csrf"\s+value=")[^"]*"/g, '$1"').replace(/nonce="[^"]*"/g, 'nonce=""').replace(/'nonce-[^']*'/g, "'nonce-'");
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
}

interface Sample { status: number; hash: string; ms: number }

async function measure(path: string, cases: Record<string, Record<string, string>>): Promise<Map<string, Sample[]>> {
  const s = newSession();
  const token = await s.csrf(path);
  const out = new Map<string, Sample[]>(Object.keys(cases).map((k) => [k, []]));
  for (let i = 0; i < N; i++) {
    for (const [name, form] of Object.entries(cases)) {
      const t0 = performance.now();
      const r = await s.client.postForm(path, { ...form, _csrf: token }, { follow: false });
      const ms = performance.now() - t0;
      out.get(name)!.push({ status: r.status, hash: createHash('sha256').update(normalized(r.body)).digest('hex').slice(0, 16), ms });
    }
  }
  return out;
}

function judge(t: { diagnostic(m: string): void }, label: string, samples: Map<string, Sample[]>): void {
  const rows: string[] = [];
  const statuses = new Set<number>();
  const hashes = new Set<string>();
  const medians: number[] = [];
  for (const [name, list] of samples) {
    for (const x of list) {
      statuses.add(x.status);
      hashes.add(x.hash);
    }
    const ms = list.map((x) => x.ms);
    medians.push(median(ms));
    rows.push(`${name}: median ${median(ms).toFixed(0)} ms, min ${Math.min(...ms).toFixed(0)}, max ${Math.max(...ms).toFixed(0)}`);
    assert.ok(Math.min(...ms) >= FLOOR_MS - 5, `${label} ${name}: an answer came after ${Math.min(...ms).toFixed(0)} ms, below the ${FLOOR_MS} ms floor`);
  }
  t.diagnostic(`${label}: ${rows.join(' · ')}`);
  assert.equal(statuses.size, 1, `${label}: different status codes ${[...statuses].join(', ')}`);
  assert.equal(hashes.size, 1, `${label}: ${hashes.size} different bodies`);
  const spread = Math.max(...medians) - Math.min(...medians);
  assert.ok(spread < 100, `${label}: the medians differ by ${spread.toFixed(0)} ms (limit 100)`);
}

test('/forgot: one answer — unknown address, mailbox without recovery, with a confirmed recovery address, deactivated, not an address', async (t) => {
  const samples = await measure('/forgot', {
    unknown: { address: 'nobody-uniform@alpha.test' },
    'no recovery': { address: 'dana@alpha.test' },
    'with recovery': { address: 'kim@beta.test' },
    deactivated: { address: deactivated },
    'not an address': { address: 'not an address' },
  });
  judge(t, '/forgot', samples);
  assert.equal([...samples.values()][0]![0]!.status, 200);
});

test('/mailbox/login: one answer — wrong password, unknown address, deactivated mailbox with its right password, not an address', async (t) => {
  const samples = await measure('/mailbox/login', {
    'wrong password': { address: 'dana@alpha.test', password: 'Wrong-uniform-pass-01' },
    unknown: { address: 'nobody-uniform@alpha.test', password: 'Wrong-uniform-pass-01' },
    deactivated: { address: deactivated, password: deactivatedPw },
    'not an address': { address: 'not an address', password: 'Wrong-uniform-pass-01' },
  });
  judge(t, '/mailbox/login', samples);
  assert.equal([...samples.values()][0]![0]!.status, 401);
  // and the right password still works (no lock-out on this instance)
  const s = newSession();
  const r = await s.post('/mailbox/login', { address: 'dana@alpha.test', password: passwordOf('dana@alpha.test') });
  assert.ok(has(r.body, 'mailbox-signed-in'));
});
