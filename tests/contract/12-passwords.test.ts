/**
 * Worker contract: mailbox.setPassword and mailbox.verifyPassword. Passwords with awkward
 * characters; proof by IMAP and SMTP AUTH; no trace in the mail log or in `ps`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshLocal } from '../lib/fixtures.js';
import { imapLogin, smtpAuth } from '../lib/probes.js';
import { logSince, logSize, run } from '../lib/mailserver.js';
import {
  annaAlphaBeta,
  applied,
  assertOnlyChanged,
  AWKWARD_PASSWORDS,
  benGamma,
  callWorker,
  err,
  mailboxOf,
  ok,
  serverAdmin,
  snapshot,
  startsWith,
  system,
} from '../lib/worker.js';

async function fresh(domain = 'gamma.test') {
  const local = freshLocal('pw');
  const address = `${local}@${domain}`;
  const password = `Dummy-${local}-start-0001`;
  ok(await callWorker('mailbox.create', serverAdmin, { address, password }));
  await applied();
  return { address, password };
}

/** Samples `ps -eo args` in the mailserver every ~50 ms while `work` runs. */
async function sampledPs<T>(work: () => Promise<T>): Promise<{ result: T; samples: string[] }> {
  const samples: string[] = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      const r = await run(['ps', '-eo', 'args']);
      samples.push(r.stdout.toString('utf8'));
      await new Promise((res) => setTimeout(res, 50));
    }
  })();
  try {
    return { result: await work(), samples };
  } finally {
    running = false;
    await loop;
  }
}

/**
 * The image's change detector rebuilds /etc/dovecot/userdb with one `grep -qF "<login>:<hash>:…"`
 * (aliases: `grep -qixF`) per account (helpers/accounts.sh), so while it runs, hashes are in
 * `ps` (docs/dms-notes.md F14). Those processes belong to the image, not to the worker (which never
 * runs grep); they are left out of the hash check and counted. Plain passwords are checked in
 * every line.
 */
const IMAGE_USERDB_GREP = /^grep -q[ix]*F \S+:\{SHA512-CRYPT\}\$6\$/;

for (const [i, newPassword] of AWKWARD_PASSWORDS.entries()) {
  test(`mailbox.setPassword (#${i + 1} awkward characters): old fails, new works over IMAP and SMTP; only that line changed; not in ps`, async (t) => {
    const m = await fresh();
    const before = await snapshot();
    const { samples } = await sampledPs(async () => ok(await callWorker('mailbox.setPassword', serverAdmin, { address: m.address, password: newPassword })));
    await applied();
    await assertOnlyChanged(before, { accounts: { removed: [startsWith(`${m.address}|`)], added: [startsWith(`${m.address}|{SHA512-CRYPT}$6$`)] } });
    assert.equal(await imapLogin(m.address, m.password), false);
    assert.equal(await imapLogin(m.address, newPassword), true);
    assert.equal(await smtpAuth(m.address, newPassword), true);
    assert.ok(samples.length > 0);
    let imageGreps = 0;
    for (const s of samples) {
      assert.equal(s.includes(newPassword), false, 'new password visible in ps');
      assert.equal(s.includes(m.password), false, 'old password visible in ps');
      const lines = s.split('\n');
      imageGreps += lines.filter((l) => IMAGE_USERDB_GREP.test(l.trim())).length;
      const others = lines.filter((l) => !IMAGE_USERDB_GREP.test(l.trim()));
      assert.equal(others.some((l) => /\$6\$/.test(l)), false, 'a SHA512-CRYPT hash visible in ps (not the image’s userdb rebuild)');
    }
    t.diagnostic(`${samples.length} ps samples; image userdb-rebuild greps with a hash seen: ${imageGreps} (F14)`);
  });
}

test('mailbox.setPassword by the domain admin and by the mailbox itself', async () => {
  const m = await fresh('beta.test');
  ok(await callWorker('mailbox.setPassword', annaAlphaBeta, { address: m.address, password: 'Dummy-by-anna-0002' }));
  await applied();
  assert.equal(await imapLogin(m.address, 'Dummy-by-anna-0002'), true);
  ok(await callWorker('mailbox.setPassword', mailboxOf(m.address), { address: m.address, password: 'Dummy-by-self-0003' }));
  await applied();
  assert.equal(await imapLogin(m.address, 'Dummy-by-self-0003'), true);
});

test('mailbox.setPassword: errors', async () => {
  const before = await snapshot();
  err(await callWorker('mailbox.setPassword', serverAdmin, { address: 'nobody@alpha.test', password: 'Dummy-nobody-0001' }), 'NOT_FOUND');
  err(await callWorker('mailbox.setPassword', mailboxOf('dana@alpha.test'), { address: 'carl@alpha.test', password: 'Dummy-not-self-0001' }), 'FORBIDDEN_SCOPE', { reason: 'not_self' });
  err(await callWorker('mailbox.setPassword', annaAlphaBeta, { address: 'boss@alpha.test', password: 'Dummy-protected-0001' }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  err(await callWorker('mailbox.setPassword', benGamma, { address: 'carl@alpha.test', password: 'Dummy-otherdom-0001' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  err(await callWorker('mailbox.setPassword', system, { address: 'carl@alpha.test', password: 'Dummy-system-0001' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('mailbox.setPassword', serverAdmin, { address: 'carl@alpha.test', password: 'short' }), 'INVALID_INPUT', { field: 'password' });
  err(await callWorker('mailbox.setPassword', serverAdmin, { address: 'carl@alpha.test', password: 'Dummy-with\nnewline-01' }), 'INVALID_INPUT');
  // an alias is not a mailbox
  err(await callWorker('mailbox.setPassword', serverAdmin, { address: 'team@alpha.test', password: 'Dummy-alias-0001' }), 'NOT_FOUND');
  await assertOnlyChanged(before, {});
});

test('mailbox.verifyPassword: true for the right password, false for a wrong one, an unknown address — and no failed-login line in the mail log', async () => {
  const m = await fresh();
  const start = await logSize();
  assert.equal(ok(await callWorker('mailbox.verifyPassword', mailboxOf(m.address), { address: m.address, password: m.password })).valid, true);
  assert.equal(ok(await callWorker('mailbox.verifyPassword', mailboxOf(m.address), { address: m.address, password: 'Wrong-password-0000' })).valid, false);
  assert.equal(ok(await callWorker('mailbox.verifyPassword', mailboxOf('nobody@gamma.test'), { address: 'nobody@gamma.test', password: 'Wrong-password-0000' })).valid, false);
  for (const p of AWKWARD_PASSWORDS) {
    assert.equal(ok(await callWorker('mailbox.verifyPassword', mailboxOf(m.address), { address: m.address, password: p })).valid, false);
  }
  await new Promise((r) => setTimeout(r, 2000));
  const log = await logSince(start);
  assert.equal(/auth failed|Password mismatch|authentication failed/i.test(log), false, 'verifyPassword left a failed-login line (fail2ban would count it)');
  assert.equal(log.includes(m.address), false, 'verifyPassword touched the mailserver\'s login path');
});

test('mailbox.verifyPassword: a hash made by the image\'s own `setup email add` verifies', async () => {
  const local = freshLocal('img');
  const address = `${local}@gamma.test`;
  const r = await run(['setup', 'email', 'add', address, `Dummy-${local}-0001`]);
  assert.equal(r.exitCode, 0);
  await applied();
  assert.equal(ok(await callWorker('mailbox.verifyPassword', mailboxOf(address), { address, password: `Dummy-${local}-0001` })).valid, true);
  assert.equal(ok(await callWorker('mailbox.verifyPassword', mailboxOf(address), { address, password: `Dummy-${local}-0002` })).valid, false);
});

test('mailbox.verifyPassword: same time for wrong password, unknown address and deactivated mailbox (within 300 ms of each other)', async () => {
  const m = await fresh();
  const d = await fresh();
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: d.address }));
  await applied();
  const time = async (address: string, password: string) => {
    const t0 = performance.now();
    assert.equal(ok(await callWorker('mailbox.verifyPassword', mailboxOf(address), { address, password })).valid, false);
    return performance.now() - t0;
  };
  // interleaved, so that a burst of load on the machine hits all three cases alike
  const xs: Record<'wrong' | 'unknown' | 'deact', number[]> = { wrong: [], unknown: [], deact: [] };
  for (let i = 0; i < 7; i++) {
    xs.wrong.push(await time(m.address, 'Wrong-password-0000'));
    xs.unknown.push(await time('nobody@gamma.test', 'Wrong-password-0000'));
    xs.deact.push(await time(d.address, d.password));
  }
  const med = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)] ?? 0;
  const wrong = med(xs.wrong);
  const unknown = med(xs.unknown);
  const deact = med(xs.deact);
  const spread = Math.max(wrong, unknown, deact) - Math.min(wrong, unknown, deact);
  assert.ok(spread < 300, `wrong ${wrong.toFixed(0)} ms, unknown ${unknown.toFixed(0)} ms, deactivated ${deact.toFixed(0)} ms`);
});

test('mailbox.verifyPassword: only the mailbox kind may call it, and only for itself', async () => {
  err(await callWorker('mailbox.verifyPassword', serverAdmin, { address: 'carl@alpha.test', password: 'Wrong-password-0000' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('mailbox.verifyPassword', annaAlphaBeta, { address: 'carl@alpha.test', password: 'Wrong-password-0000' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('mailbox.verifyPassword', system, { address: 'carl@alpha.test', password: 'Wrong-password-0000' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('mailbox.verifyPassword', mailboxOf('dana@alpha.test'), { address: 'carl@alpha.test', password: 'Wrong-password-0000' }), 'FORBIDDEN_SCOPE', { reason: 'not_self' });
});
