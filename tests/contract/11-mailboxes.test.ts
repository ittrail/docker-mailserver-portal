/**
 * Worker contract: mailbox.create, mailbox.deactivate, mailbox.reactivate — with proof at
 * the mailserver (IMAP/SMTP logins, delivered mail, Maildir content, byte-level file diffs).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor, DomainAdminActor } from '@mailadmin/contract';
import { freshLocal, MS, passwordOf } from '../lib/fixtures.js';
import { deliver, imapLogin, readMailbox, smtpAuth, submit, waitForMail } from '../lib/probes.js';
import { doveadmLogin, exists, must, readText, run, setup, waitUntilApplied, writeInPlace } from '../lib/mailserver.js';
import {
  annaAlphaBeta,
  applied,
  assertFinalNewline,
  assertOnlyChanged,
  benGamma,
  callWorker,
  err,
  mailboxOf,
  ok,
  serverAdmin,
  snapshot,
  startsWith,
  withBudgetField,
} from '../lib/worker.js';

const pw = (local: string, n = 1) => `Dummy-${local}-pw-${String(n).padStart(4, '0')}`;
const subjectFor = (s: string) => `${s} ${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

async function created(domain: string, actor: Actor = serverAdmin): Promise<{ address: string; password: string; local: string }> {
  const local = freshLocal('mb');
  const address = `${local}@${domain}`;
  ok(await callWorker('mailbox.create', actor, withBudgetField(actor, { address, password: pw(local) })));
  await applied();
  return { address, password: pw(local), local };
}

test('mailbox.create (server_admin): IMAP and SMTP AUTH work; exactly one accounts line added; virtual untouched', async () => {
  const before = await snapshot();
  const local = freshLocal('mb');
  const address = `${local}@alpha.test`;
  const info = ok(await callWorker('mailbox.create', serverAdmin, { address, password: pw(local) }));
  assert.equal(info.address, address);
  assert.equal(info.domain, 'alpha.test');
  assert.equal(info.status, 'active');
  assert.equal(info.redirectedTo, null, 'alpha.test has no catch-all: the mailbox receives its own mail');
  await applied();
  await assertOnlyChanged(before, { accounts: { added: [(l) => new RegExp(`^${local}@alpha\\.test\\|\\{SHA512-CRYPT\\}\\$6\\$[^$]{1,16}\\$[A-Za-z0-9./]{86}$`).test(l)] } });
  assert.equal(await imapLogin(address, pw(local)), true);
  assert.equal(await smtpAuth(address, pw(local)), true);
  assert.equal(await imapLogin(address, 'Wrong-password-0000'), false);
  const s = subjectFor('create');
  assert.equal((await deliver('probe@outside.test', address, s)).accepted, true);
  await waitForMail(address, (m) => m.subject === s);
  // the accounts file still ends with exactly one newline (docs/dms-notes.md F2/F9)
  const acc = (await snapshot()).accounts;
  assert.equal(acc.endsWith('\n') && !acc.endsWith('\n\n'), true);
});

test('mailbox.create (domain_admin) in a catch-all domain: works, adds no alias line, redirectedTo = the catch-all, and its mail goes there (F5)', async () => {
  const before = await snapshot();
  const local = freshLocal('mb');
  const address = `${local}@beta.test`;
  const info = ok(await callWorker('mailbox.create', annaAlphaBeta, withBudgetField(annaAlphaBeta, { address, password: pw(local) })));
  assert.deepEqual(info.redirectedTo, ['dora@beta.test']);
  await applied();
  await assertOnlyChanged(before, { accounts: { added: [startsWith(`${address}|`)] } });
  assert.equal(await imapLogin(address, pw(local)), true);
  const s = subjectFor('create catch-all');
  assert.equal((await deliver('probe@outside.test', address, s)).accepted, true);
  await waitForMail('dora@beta.test', (m) => m.subject === s);
  assert.equal((await readMailbox(address)).some((m) => m.subject === s), false);
});

test('mailbox.create: CONFLICT for an existing mailbox, an existing alias, a mailbox+alias address', async () => {
  const before = await snapshot();
  err(await callWorker('mailbox.create', serverAdmin, { address: 'carl@alpha.test', password: pw('x') }), 'CONFLICT');
  err(await callWorker('mailbox.create', serverAdmin, { address: 'team@alpha.test', password: pw('x') }), 'CONFLICT');
  err(await callWorker('mailbox.create', serverAdmin, { address: 'frida@beta.test', password: pw('x') }), 'CONFLICT');
  err(await callWorker('mailbox.create', serverAdmin, { address: 'info@zeta.test', password: pw('x') }), 'CONFLICT');
  await assertOnlyChanged(before, {});
});

/** A mailbox removed by hand: its account line goes, its Maildir stays. */
async function removeAccountLineByHand(address: string): Promise<void> {
  const text = await readText(MS.accounts);
  await writeInPlace(MS.accounts, text.split('\n').filter((l) => !l.startsWith(`${address}|`)).join('\n'));
  await waitUntilApplied(MS.accounts);
}

async function messageFiles(dir: string): Promise<number> {
  const out = await must(['find', dir, '-type', 'f', '(', '-path', '*/cur/*', '-o', '-path', '*/new/*', ')']);
  return out.split('\n').filter(Boolean).length;
}

test('mailbox.create: a leftover Maildir WITH mail and no account → CONFLICT (details.conflict = maildir), nothing changed; an EMPTY leftover Maildir → create works', async () => {
  // contract tasks.ts mailbox.create: "… or when a mail directory that holds mail is left over …
  // (details.conflict = 'maildir'): a new mailbox starts empty and never opens old mail."
  const full = await created('gamma.test');
  const s = subjectFor('leftover');
  assert.equal((await deliver('probe@outside.test', full.address, s)).accepted, true);
  await waitForMail(full.address, (m) => m.subject === s);
  await removeAccountLineByHand(full.address);
  assert.equal(await imapLogin(full.address, full.password), false, 'the account is gone');
  const fullDir = `${MS.mailDir}/gamma.test/${full.local}`;
  const mailBefore = await messageFiles(fullDir);
  assert.ok(mailBefore >= 1, 'the leftover Maildir holds the message');
  const before = await snapshot();
  err(await callWorker('mailbox.create', serverAdmin, { address: full.address, password: pw(full.local, 2) }), 'CONFLICT', { conflict: 'maildir' });
  await assertOnlyChanged(before, {});
  assert.equal(await messageFiles(fullDir), mailBefore, 'the worker does not move or delete the leftover Maildir');
  assert.equal(await imapLogin(full.address, pw(full.local, 2)), false);

  // an empty leftover: no conflict, the new mailbox starts empty
  const empty = await created('gamma.test');
  const emptyDir = `${MS.mailDir}/gamma.test/${empty.local}`;
  assert.equal(await imapLogin(empty.address, empty.password), true);
  await must(['sh', '-c', 'mkdir -p "$1/cur" "$1/new" "$1/tmp" && chown -R docker:docker "$1"', 'sh', emptyDir]);
  await removeAccountLineByHand(empty.address);
  assert.equal(await messageFiles(emptyDir), 0);
  const before2 = await snapshot();
  ok(await callWorker('mailbox.create', serverAdmin, { address: empty.address, password: pw(empty.local, 2) }));
  await applied();
  await assertOnlyChanged(before2, { accounts: { added: [startsWith(`${empty.address}|`)] } });
  assert.equal(await imapLogin(empty.address, pw(empty.local, 2)), true);
  assert.equal(await imapLogin(empty.address, empty.password), false);
  assert.equal((await readMailbox(empty.address)).length, 0, 'the new mailbox starts empty');
});

test('mailbox.create: INVALID_INPUT for bad addresses and passwords; nothing written', async () => {
  const before = await snapshot();
  const local = freshLocal('mb');
  for (const address of ['-lead@alpha.test', 'trail-@alpha.test', 'a..b@alpha.test', `${local}@alpha`, '@alpha.test', `${local}@alpha.test@x.test`, `${local} @alpha.test`]) {
    err(await callWorker('mailbox.create', serverAdmin, { address, password: pw(local) }), 'INVALID_INPUT');
  }
  for (const password of ['short', ' Dummy-leading-space-0001', 'Dummy-trailing-space-0001 ', 'Dummy-new\nline-0001', 'Dummy-ümlaut-0001', 'x'.repeat(129)]) {
    err(await callWorker('mailbox.create', serverAdmin, { address: `${local}@alpha.test`, password }), 'INVALID_INPUT', { field: 'password' });
  }
  await assertOnlyChanged(before, {});
});

test('mailbox.create: scope — other domain, protected address, mailbox actor', async () => {
  const local = freshLocal('mb');
  err(await callWorker('mailbox.create', annaAlphaBeta, { address: `${local}@gamma.test`, password: pw(local) }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  const guarded: DomainAdminActor = { ...annaAlphaBeta, protectedAddresses: [...annaAlphaBeta.protectedAddresses, `${local}@alpha.test`] };
  err(await callWorker('mailbox.create', guarded, { address: `${local}@alpha.test`, password: pw(local) }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  err(await callWorker('mailbox.create', mailboxOf('carl@alpha.test'), { address: `${local}@alpha.test`, password: pw(local) }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
});

test('writes keep lines added in between with the image\'s own `setup` tool byte-identical', async () => {
  const a = await created('gamma.test', benGamma);
  const handLocal = freshLocal('hand');
  assert.equal((await setup(['email', 'add', `${handLocal}@gamma.test`, pw(handLocal)])).exitCode, 0);
  assert.equal((await setup(['alias', 'add', `${handLocal}-al@gamma.test`, 'ben@gamma.test'])).exitCode, 0);
  await applied();
  const before = await snapshot();
  const b = await created('gamma.test', benGamma);
  await assertOnlyChanged(before, { accounts: { added: [startsWith(`${b.address}|`)] } });
  const mid = await snapshot();
  ok(await callWorker('mailbox.deactivate', benGamma, { address: a.address }));
  await applied();
  await assertOnlyChanged(mid, { accounts: { removed: [startsWith(`${a.address}|`)] } });
  assert.equal(await imapLogin(`${handLocal}@gamma.test`, pw(handLocal)), true);
});

test('mailbox.deactivate: login and SMTP AUTH fail, port 25 rejected, Maildir kept; reactivate restores the old password and the mail', async () => {
  const m = await created('gamma.test');
  const s = subjectFor('before deactivate');
  assert.equal((await deliver('probe@outside.test', m.address, s)).accepted, true);
  await waitForMail(m.address, (x) => x.subject === s);
  const before = await snapshot();

  const info = ok(await callWorker('mailbox.deactivate', serverAdmin, { address: m.address }));
  assert.equal(info.status, 'deactivated');
  await applied();
  await assertOnlyChanged(before, { accounts: { removed: [startsWith(`${m.address}|`)] } });
  assert.equal(await imapLogin(m.address, m.password), false);
  assert.equal(await smtpAuth(m.address, m.password), false);
  const r = await deliver('probe@outside.test', m.address, subjectFor('while deactivated'));
  assert.equal(r.accepted, false);
  assert.match(r.reply, /^5\d\d /m);
  assert.ok((await readMailbox(m.address)).some((x) => x.subject === s), 'old mail gone');
  assert.equal(ok(await callWorker('mailbox.get', serverAdmin, { address: m.address })).status, 'deactivated');
  assert.ok(ok(await callWorker('mailboxes.list', serverAdmin, { domain: 'gamma.test' })).some((x) => x.address === m.address && x.status === 'deactivated'));
  assert.equal(ok(await callWorker('mailbox.verifyPassword', mailboxOf(m.address), { address: m.address, password: m.password })).valid, false);
  err(await callWorker('mailbox.deactivate', serverAdmin, { address: m.address }), 'CONFLICT');
  err(await callWorker('mailbox.setPassword', serverAdmin, { address: m.address, password: pw(m.local, 2) }), 'CONFLICT');
  err(await callWorker('mailbox.create', serverAdmin, { address: m.address, password: pw(m.local, 3) }), 'CONFLICT');

  const back = ok(await callWorker('mailbox.reactivate', serverAdmin, { address: m.address }));
  assert.equal(back.status, 'active');
  await applied();
  const after = await snapshot();
  assert.ok(after.accounts.split('\n').some((l) => l.startsWith(`${m.address}|`)));
  // the restored line is the original line, hash included
  assert.equal(
    after.accounts.split('\n').find((l) => l.startsWith(`${m.address}|`)),
    before.accounts.split('\n').find((l) => l.startsWith(`${m.address}|`)),
  );
  assert.equal(await imapLogin(m.address, m.password), true);
  assert.ok((await readMailbox(m.address)).some((x) => x.subject === s));
  err(await callWorker('mailbox.reactivate', serverAdmin, { address: m.address }), 'CONFLICT');
});

test('mailbox.deactivate closes every login into the Maildir: its own and an ordinary alias login (no substring pair)', async () => {
  const m = await created('gamma.test');
  const alias = `${m.local}-al@gamma.test`;
  ok(await callWorker('alias.addTarget', serverAdmin, { alias, target: m.address }));
  await applied();
  try {
    // with ENABLE_QUOTAS=1 the alias is a login name for its target (F11), with the target's own password
    const listed = ok(await callWorker('aliases.list', serverAdmin, { domain: 'gamma.test' })).find((a) => a.alias === alias);
    assert.equal(listed?.loginPasswordOf, null, 'an ordinary alias login uses the target\'s own password');
    assert.equal(await imapLogin(alias, m.password), true, 'precondition: the alias logs in before deactivation');
    ok(await callWorker('mailbox.deactivate', serverAdmin, { address: m.address }));
    await applied();
    assert.equal(await imapLogin(m.address, m.password), false, 'own IMAP login');
    assert.equal(await smtpAuth(m.address, m.password), false, 'own SMTP AUTH');
    assert.equal(await imapLogin(alias, m.password), false, 'IMAP login through the alias');
    assert.equal(await smtpAuth(alias, m.password), false, 'SMTP AUTH through the alias');
    assert.equal((await doveadmLogin(alias, m.password)).ok, false, 'doveadm auth login through the alias');
    ok(await callWorker('mailbox.reactivate', serverAdmin, { address: m.address }));
    await applied();
    assert.equal(await imapLogin(m.address, m.password), true);
    assert.equal(await imapLogin(alias, m.password), true);
  } finally {
    await callWorker('alias.removeTarget', serverAdmin, { alias, target: m.address });
  }
});

test('[known limitation] F11 substring pair: aliases.list flags it with loginPasswordOf; the alias login with the OTHER mailbox\'s password still opens the deactivated Maildir', async () => {
  // Seed: info@beta.test → ida@beta.test, and "ida@beta.test" is a substring of frida's earlier
  // account line, so the image gives the alias login frida's hash with ida's home (docs/dms-notes.md
  // F11). A defect of the image that we flag, not fix: deactivation never changes aliases
  // and the hole exists before deactivation too. If this test fails, the image
  // (or the seed) changed — re-check F11.
  const flagged = () =>
    callWorker('aliases.list', serverAdmin, { domain: 'beta.test' }).then((r) => ok(r).find((a) => a.alias === 'info@beta.test')?.loginPasswordOf);
  assert.equal(await flagged(), 'frida@beta.test');
  const before = await doveadmLogin('info@beta.test', passwordOf('frida@beta.test'));
  assert.deepEqual(before, { ok: true, home: '/var/mail/beta.test/ida/home' });
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: 'ida@beta.test' }));
  try {
    await applied();
    assert.equal(await imapLogin('ida@beta.test', passwordOf('ida@beta.test')), false, 'ida herself is closed');
    assert.equal(await imapLogin('info@beta.test', passwordOf('ida@beta.test')), false, 'the alias with ida\'s password is closed');
    assert.equal(await flagged(), 'frida@beta.test', 'still flagged while ida is deactivated');
    // the pinned image behaviour:
    assert.equal(await imapLogin('info@beta.test', passwordOf('frida@beta.test')), true, 'image changed: frida\'s password no longer opens ida\'s Maildir via info@');
    assert.equal((await doveadmLogin('info@beta.test', passwordOf('frida@beta.test'))).home, '/var/mail/beta.test/ida/home');
  } finally {
    ok(await callWorker('mailbox.reactivate', serverAdmin, { address: 'ida@beta.test' }));
    await applied();
  }
  assert.equal(await imapLogin('ida@beta.test', passwordOf('ida@beta.test')), true);
});

test('compare-and-swap: the image\'s own `setup email add` in a loop against concurrent worker writes — no account line lost, none glued', async (t) => {
  const prefix = freshLocal('cas');
  const N = 10;
  const before = await snapshot();
  // the operator's tool, in one exec, as fast as it goes; values are arguments, not script text
  const hand = run(
    ['sh', '-c', 'i=1; while [ "$i" -le "$1" ]; do setup email add "$2-hand$i@gamma.test" "Dummy-$2-hand$i-pw01" >/dev/null 2>&1 || echo "FAIL $i"; i=$((i+1)); done', 'sh', String(N), prefix],
    { timeoutMs: 300_000 },
  );
  const results: Array<{ address: string; ok: boolean; detail: string }> = [];
  for (let i = 1; i <= N; i++) {
    const address = `${prefix}-api${i}@gamma.test`;
    const r = await callWorker('mailbox.create', serverAdmin, { address, password: `Dummy-${prefix}-api${i}-pw01` }, { timeoutMs: 180_000 });
    if (r.ok) results.push({ address, ok: true, detail: '' });
    else {
      // allowed: an honest refusal after the re-applies (applied: 'no'); never a silent loss
      assert.equal(r.error.code, 'COMMAND_FAILED', `${address}: ${r.error.code} ${r.error.message}`);
      assert.equal(r.error.details?.applied, 'no', `${address}: ${JSON.stringify(r.error.details)}`);
      results.push({ address, ok: false, detail: r.error.message });
    }
  }
  const handOut = await hand;
  assert.equal(handOut.exitCode, 0);
  assert.equal(handOut.stdout.toString().trim(), '', `setup email add failed: ${handOut.stdout.toString()}`);
  await applied();
  const after = await snapshot();
  const lines = after.accounts.replace(/\n$/, '').split('\n');
  const LINE = /^[a-z0-9._-]+@[a-z0-9.-]+\|\{SHA512-CRYPT\}\$6\$(rounds=\d+\$)?[^$|]{1,16}\$[A-Za-z0-9./]{86}$/;
  for (const l of lines) assert.match(l, LINE, `malformed or glued line: ${l.replace(/\|.*$/, '|<hash>')}…`);
  const count = (a: string) => lines.filter((l) => l.startsWith(`${a}|`)).length;
  for (let i = 1; i <= N; i++) assert.equal(count(`${prefix}-hand${i}@gamma.test`), 1, `setup's line hand${i} lost or doubled`);
  for (const r of results) assert.equal(count(r.address), r.ok ? 1 : 0, `${r.address} (worker said ${r.ok ? 'ok' : 'COMMAND_FAILED'})`);
  // every line that was there before is still there, in order
  const was = before.accounts.replace(/\n$/, '').split('\n');
  assert.deepEqual(lines.filter((l) => was.includes(l)), was, 'a pre-existing line was lost or moved');
  assertFinalNewline('postfix-accounts.cf', after.accounts);
  t.diagnostic(`CAS: ${N} setup adds, ${results.filter((r) => r.ok).length}/${N} worker creates ok, ${results.filter((r) => !r.ok).length} refused`);
  assert.equal(await imapLogin(`${prefix}-hand${N}@gamma.test`, `Dummy-${prefix}-hand${N}-pw01`), true);
  const firstOk = results.find((r) => r.ok);
  if (firstOk) assert.equal(await imapLogin(firstOk.address, `Dummy-${firstOk.address.split('@')[0]}-pw01`), true);
});

test('a write to an accounts file that lost its final newline: the old last line stays intact, the file ends with \\n', async () => {
  const before = await snapshot();
  const last = before.accounts.replace(/\n$/, '').split('\n').at(-1) ?? '';
  // F2: the image puts the newline back within ~2 s; the worker call follows at once
  await must(['sh', '-c', 'f=/tmp/docker-mailserver/postfix-accounts.cf; [ "$(tail -c1 "$f" | od -An -c | tr -d " ")" = "\\n" ] && truncate -s -1 "$f"; true']);
  const local = freshLocal('nl');
  ok(await callWorker('mailbox.create', serverAdmin, { address: `${local}@gamma.test`, password: pw(local) }));
  await applied();
  const after = await snapshot();
  const lines = after.accounts.replace(/\n$/, '').split('\n');
  assert.ok(lines.includes(last), 'the former last line was changed (glued?)');
  assert.equal(lines.filter((l) => l.startsWith(`${local}@gamma.test|`)).length, 1);
  assertFinalNewline('postfix-accounts.cf', after.accounts);
  assert.equal(await imapLogin(`${local}@gamma.test`, pw(local)), true);
});

test('mailbox.deactivate in a catch-all domain: mail goes to the catch-all target, not rejected', async () => {
  const m = await created('kappa.test');
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: m.address }));
  await applied();
  const s = subjectFor('deactivated catch-all');
  assert.equal((await deliver('probe@outside.test', m.address, s)).accepted, true);
  await waitForMail('first@kappa.test', (x) => x.subject === s);
  ok(await callWorker('mailbox.reactivate', serverAdmin, { address: m.address }));
});

test('mailbox.deactivate/reactivate change no alias, also not one pointing to the mailbox', async () => {
  const m = await created('alpha.test');
  ok(await callWorker('alias.addTarget', serverAdmin, { alias: `${m.local}-fw@alpha.test`, target: m.address }));
  await applied();
  const before = await snapshot();
  ok(await callWorker('mailbox.deactivate', annaAlphaBeta, { address: m.address }));
  await applied();
  const mid = await snapshot();
  assert.equal(mid.virtual, before.virtual, 'postfix-virtual.cf changed by deactivate');
  ok(await callWorker('mailbox.reactivate', annaAlphaBeta, { address: m.address }));
  await applied();
  assert.equal((await snapshot()).virtual, before.virtual, 'postfix-virtual.cf changed by reactivate');
});

test('mailbox.reactivate: CONFLICT when the address became an alias meanwhile', async () => {
  const m = await created('alpha.test');
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: m.address }));
  await applied();
  ok(await callWorker('alias.addTarget', serverAdmin, { alias: m.address, target: 'carl@alpha.test' }));
  await applied();
  err(await callWorker('mailbox.reactivate', serverAdmin, { address: m.address }), 'CONFLICT');
  ok(await callWorker('alias.removeTarget', serverAdmin, { alias: m.address, target: 'carl@alpha.test' }));
});

test('deactivate/reactivate: scope and input errors', async () => {
  err(await callWorker('mailbox.deactivate', annaAlphaBeta, { address: 'boss@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'protected' });
  err(await callWorker('mailbox.deactivate', annaAlphaBeta, { address: 'ben@gamma.test' }), 'FORBIDDEN_SCOPE', { reason: 'domain' });
  err(await callWorker('mailbox.deactivate', mailboxOf('carl@alpha.test'), { address: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('mailbox.reactivate', mailboxOf('carl@alpha.test'), { address: 'carl@alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('mailbox.deactivate', serverAdmin, { address: 'nobody@alpha.test' }), 'NOT_FOUND');
  err(await callWorker('mailbox.reactivate', serverAdmin, { address: 'nobody@alpha.test' }), 'NOT_FOUND');
  err(await callWorker('mailbox.reactivate', serverAdmin, { address: 'carl@alpha.test' }), 'CONFLICT');
  err(await callWorker('mailbox.deactivate', serverAdmin, { address: 'carl@alpha.test\n' }), 'INVALID_INPUT');
});

test('the deactivated state lives on the mailserver (config volume), not only in the worker', async () => {
  const m = await created('gamma.test');
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: m.address }));
  await applied();
  assert.equal(await exists('/tmp/docker-mailserver/mailadmin/deactivated.cf'), true);
  ok(await callWorker('mailbox.reactivate', serverAdmin, { address: m.address }));
  await waitUntilApplied(MS.accounts);
});

test('a submitted message from a re-activated mailbox is accepted again (SMTP path)', async () => {
  const m = await created('gamma.test');
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: m.address }));
  await applied();
  assert.equal((await submit(m.address, m.password, 'ben@gamma.test', subjectFor('x'))).accepted, false);
  ok(await callWorker('mailbox.reactivate', serverAdmin, { address: m.address }));
  await applied();
  const s = subjectFor('after reactivate');
  assert.equal((await submit(m.address, m.password, 'ben@gamma.test', s)).accepted, true);
  await waitForMail('ben@gamma.test', (x) => x.subject === s);
});
