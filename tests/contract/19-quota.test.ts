/**
 * Quota against the real image, through the worker's HTTP API (contract 1.3.0,
 * `mailbox.setQuota` and `mailbox.create` with `quotaBytes`). Every check is read at the
 * mailserver: the quota file, Dovecot (`doveadm quota get`), real SMTP from outside the
 * mailserver's networks (the runner; PERMIT_DOCKER=none), and the image's own
 * `_add_attribute_dovecot_quota` as the judge of what the file means (docs/dms-notes.md F16, F17).
 *
 * The test stack has no default limit (POSTFIX_MAILBOX_SIZE_LIMIT empty), so a mailbox without
 * a quota of its own has no limit, and a protective line of the worker carries `0`.
 *
 * It leaves the stack as it found it: every quota it sets is taken out again, and the last test
 * asserts that the quota file is empty (the seed writes it empty).
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor, MailboxInfo } from '@mailadmin/contract';
import { ENV } from '../lib/env.js';
import { freshLocal } from '../lib/fixtures.js';
import { logSince, logSize, recreateMailserver, restartMailserver } from '../lib/mailserver.js';
import { deliver, deliverAnnounced, readMailbox, waitForMail } from '../lib/probes.js';
import {
  GiB,
  MiB,
  allAccounts,
  dovecotGrace,
  dovecotQuota,
  fill,
  judgeEverybody,
  judgedAs,
  kib,
  quotaFile,
  quotaLines,
  quotaValue,
  unfill,
} from '../lib/quota.js';
import { benGamma, callWorker, err, ok, serverAdmin } from '../lib/worker.js';

const DOMAIN = 'gamma.test';
const PW = 'Dummy-quota-test-0001';

/** Own quotas this file has set and not yet taken out: address → bytes (active and deactivated). */
const own = new Map<string, number>();
/** Mailboxes this file created (so the clean-up knows them). */
const created = new Set<string>();

function fresh(prefix = 'q'): string {
  return `${freshLocal(prefix)}@${DOMAIN}`;
}

async function setQuota(actor: Actor, address: string, quotaBytes: number | null, budgetBytes?: number | null) {
  const params = budgetBytes === undefined ? { address, quotaBytes } : { address, quotaBytes, budgetBytes };
  const r = await callWorker('mailbox.setQuota', actor, params);
  if (r.ok) {
    if (quotaBytes === null) own.delete(address);
    else own.set(address, quotaBytes);
  }
  return r;
}

async function create(address: string, quotaBytes?: number, actor: Actor = serverAdmin, budgetBytes?: number | null) {
  const params: { address: string; password: string; quotaBytes?: number; budgetBytes?: number | null } = { address, password: PW };
  if (quotaBytes !== undefined) params.quotaBytes = quotaBytes;
  if (budgetBytes !== undefined) params.budgetBytes = budgetBytes;
  const r = await callWorker('mailbox.create', actor, params);
  if (r.ok) {
    created.add(address);
    if (quotaBytes !== undefined) own.set(address, quotaBytes);
  }
  return r;
}

async function get(address: string): Promise<MailboxInfo> {
  return ok(await callWorker('mailbox.get', serverAdmin, { address }));
}

/** The file's lines for one address (exact, case as written). */
async function linesOf(address: string): Promise<string[]> {
  return quotaLines(await quotaFile())
    .filter((l) => l.address.toLowerCase() === address.toLowerCase())
    .map((l) => `${l.address}:${l.value}`);
}

/**
 * Rule 6, seen by the image: every active account gets exactly the limit intended for it
 * (`own`, else none). Returns the accounts that do not.
 */
async function nobodyElseMoved(): Promise<string[]> {
  const verdict = await judgeEverybody();
  const wrong: string[] = [];
  for (const [account, v] of verdict) {
    const intended = own.get(account) ?? null;
    if (!judgedAs(v, intended)) wrong.push(`${account}: the image gives ${v ?? 'no limit'}, intended ${intended === null ? 'no limit' : quotaValue(intended)}`);
  }
  return wrong;
}

/** Dovecot's limit equals the intended one, for the given accounts. */
async function dovecotAgrees(accounts: readonly string[]): Promise<string[]> {
  const wrong: string[] = [];
  for (const a of accounts) {
    const want = kib(own.get(a) ?? null);
    const got = (await dovecotQuota(a)).limitKiB;
    if (got !== want) wrong.push(`${a}: Dovecot ${got ?? '-'} KiB, intended ${want ?? '-'}`);
  }
  return wrong;
}

/** Best effort if a test stopped half-way; the last test asserts the real result. */
after(async () => {
  for (const address of [...own.keys()]) {
    await callWorker('mailbox.reactivate', serverAdmin, { address }).catch(() => undefined);
    await setQuota(serverAdmin, address, null).catch(() => undefined);
  }
});

/* ------------------------------------------------------------------ reading */

test('status.get: the mailserver enforces quotas, and this stack has no default limit', async () => {
  const st = ok(await callWorker('status.get', serverAdmin, {}));
  assert.deepEqual(st.mailserver.quota, { enabled: true, defaultBytes: null });
});

test('set, read back, change, remove: the file, Dovecot and the answer agree; quotaSource follows', async () => {
  const m = fresh();
  const made = ok(await create(m));
  assert.equal(made.quotaBytes, null);
  assert.equal(made.quotaSource, 'default');
  assert.deepEqual(await linesOf(m), []);

  const set = ok(await setQuota(serverAdmin, m, 10 * MiB));
  // rule 7: the answer is read after the change is applied
  assert.equal(set.quotaBytes, 10 * MiB);
  assert.equal(set.quotaSource, 'own');
  assert.deepEqual(await linesOf(m), [`${m}:10M`]);
  assert.equal((await dovecotQuota(m)).limitKiB, 10240);
  assert.deepEqual({ q: (await get(m)).quotaBytes, s: (await get(m)).quotaSource }, { q: 10 * MiB, s: 'own' });

  const changed = ok(await setQuota(serverAdmin, m, 20 * MiB));
  assert.equal(changed.quotaBytes, 20 * MiB);
  assert.deepEqual(await linesOf(m), [`${m}:20M`], 'one line per mailbox, changed in place');
  assert.equal((await dovecotQuota(m)).limitKiB, 20480);

  const removed = ok(await setQuota(serverAdmin, m, null));
  assert.equal(removed.quotaBytes, null);
  assert.equal(removed.quotaSource, 'default');
  assert.deepEqual(await linesOf(m), [], 'nothing needs protecting here, so no line is left');
  assert.equal((await dovecotQuota(m)).limitKiB, null);
  // rule 5: removing a quota that is not there is not an error
  assert.equal(ok(await setQuota(serverAdmin, m, null)).quotaBytes, null);
  assert.deepEqual(await nobodyElseMoved(), []);
});

test('mailbox.create with quotaBytes: mailbox and quota come into being together; the domain sums it', async () => {
  const m = fresh();
  const before = ok(await callWorker('domains.list', serverAdmin, {})).find((d) => d.name === DOMAIN);
  assert.ok(before);
  const made = ok(await create(m, 15 * MiB));
  assert.equal(made.quotaBytes, 15 * MiB);
  assert.equal(made.quotaSource, 'own');
  assert.deepEqual(await linesOf(m), [`${m}:15M`]);
  assert.equal((await dovecotQuota(m)).limitKiB, 15360);
  const after = ok(await callWorker('domains.list', serverAdmin, {})).find((d) => d.name === DOMAIN);
  assert.ok(after);
  assert.equal(after.quotaAssignedBytes, (before.quotaAssignedBytes ?? 0) + 15 * MiB);
  assert.equal(after.unlimitedMailboxes, before.unlimitedMailboxes, 'a mailbox with a quota does not count as unlimited');
  ok(await setQuota(serverAdmin, m, null));
  const later = ok(await callWorker('domains.list', serverAdmin, {})).find((d) => d.name === DOMAIN);
  assert.equal(later?.unlimitedMailboxes, (before.unlimitedMailboxes ?? 0) + 1);
});

test('rule 1: values outside whole MiB from 10 MiB to 1 TiB are INVALID_INPUT naming the field; both ends are allowed', async () => {
  const m = fresh();
  ok(await create(m));
  const file = await quotaFile();
  for (const bad of [0, 1, 10 * MiB - MiB, 10 * MiB + 1, 1024 * GiB + MiB, -10 * MiB, 10.5 * MiB, '10M', true, {}]) {
    err(await callWorker('mailbox.setQuota', serverAdmin, { address: m, quotaBytes: bad } as never), 'INVALID_INPUT', { field: 'quotaBytes' });
  }
  err(await callWorker('mailbox.setQuota', serverAdmin, { address: m } as never), 'INVALID_INPUT', { field: 'quotaBytes' });
  err(await callWorker('mailbox.create', serverAdmin, { address: fresh(), password: PW, quotaBytes: 5 * MiB }), 'INVALID_INPUT', { field: 'quotaBytes' });
  for (const bad of [5 * MiB, 10 * MiB + 1, 1024 * 1024 * GiB + MiB, 'none']) {
    err(await callWorker('mailbox.setQuota', benGamma, { address: m, quotaBytes: 10 * MiB, budgetBytes: bad } as never), 'INVALID_INPUT', { field: 'budgetBytes' });
  }
  assert.equal(await quotaFile(), file, 'a refused request changed the quota file');
  ok(await setQuota(serverAdmin, m, 10 * MiB));
  ok(await setQuota(serverAdmin, m, 1024 * GiB));
  assert.deepEqual(await linesOf(m), [`${m}:1048576M`]);
  assert.equal((await dovecotQuota(m)).limitKiB, 1024 * 1024 * 1024);
  ok(await setQuota(serverAdmin, m, null));
});

test('rule 5: an unknown mailbox is NOT_FOUND; a deactivated one is CONFLICT deactivated and keeps its quota, which still counts', async () => {
  err(await callWorker('mailbox.setQuota', serverAdmin, { address: `nobody-${freshLocal()}@${DOMAIN}`, quotaBytes: 10 * MiB }), 'NOT_FOUND');
  const m = fresh();
  ok(await create(m, 20 * MiB));
  const sum = async () => ok(await callWorker('domains.list', serverAdmin, {})).find((d) => d.name === DOMAIN)?.quotaAssignedBytes ?? 0;
  const before = await sum();
  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: m }));
  err(await setQuota(serverAdmin, m, 30 * MiB), 'CONFLICT', { conflict: 'deactivated' });
  err(await setQuota(serverAdmin, m, null), 'CONFLICT', { conflict: 'deactivated' });
  const info = await get(m);
  assert.equal(info.status, 'deactivated');
  assert.equal(info.quotaBytes, 20 * MiB, 'a deactivated mailbox shows the limit it will have again');
  assert.equal(info.quotaSource, 'own');
  assert.deepEqual(await linesOf(m), [`${m}:20M`], 'deactivating leaves the quota file alone');
  assert.equal(await sum(), before, 'a deactivated mailbox still counts toward the budget sum');
  ok(await callWorker('mailbox.reactivate', serverAdmin, { address: m }));
  assert.equal((await dovecotQuota(m)).limitKiB, 20480);
  assert.deepEqual(await nobodyElseMoved(), []);
  ok(await setQuota(serverAdmin, m, null));
});

/* ------------------------------------------------------------------ a full mailbox */

test('a full mailbox: with SIZE the mail is refused at RCPT (552); without, it is accepted and returned to the sender; after removal it arrives', async () => {
  const full = fresh('qf');
  const sender = fresh('qs');
  ok(await create(full, 10 * MiB));
  ok(await create(sender));
  assert.equal((await dovecotQuota(full)).limitKiB, 10240);
  // Round two (2026-11-28) measured what the quota service at RCPT does with the image's grace
  // (lib/quota.ts dovecotGrace): at or over the limit it refuses every mail, with SIZE or
  // without (a fill of 12 MiB, then of exactly 10 MiB: "552 5.2.2 … Mailbox is full" for the
  // mail without SIZE); below it, it refuses only when usage plus the announced size is above
  // limit plus grace. So the mailbox stays just below its limit, and both mails are bigger than
  // what is left plus the grace: the one with SIZE is refused at the door, the one without
  // gets through RCPT and fails at the delivery.
  const grace = await dovecotGrace(full);
  assert.equal(grace, 1 * MiB, 'the image no longer gives a 10M quota a grace of 1M (a tenth); the sizes below assume it');
  const left = 50_000;
  const file = await fill(full, 10 * MiB - left, freshLocal('fill'));
  const big = 2 * MiB; // > left + grace
  {
    assert.equal((await dovecotQuota(full)).usedKiB, Math.ceil((10 * MiB - left) / 1024), 'the fill did not count as written');

    // From outside the mailserver's networks, the size announced: refused at the door.
    const s1 = `quota with SIZE ${freshLocal()}`;
    const withSize = await deliverAnnounced('probe@outside.test', full, s1, { sizeBytes: big });
    assert.ok(withSize.advertisedSize !== null, 'the mailserver announces no SIZE extension');
    assert.equal(withSize.stage, 'rcpt', withSize.reply);
    assert.equal(withSize.code, 552, withSize.reply);
    assert.match(withSize.reply, /5\.2\.2/);
    assert.match(withSize.reply, /Mailbox is full/i);

    // Without a size: accepted, then the LMTP delivery fails and the sender gets it back.
    const s2 = `quota without SIZE ${freshLocal()}`;
    const from = await logSize();
    const noSize = await deliver(sender, full, s2, { body: `${'z'.repeat(76)}\n`.repeat(Math.ceil(big / 78)) });
    assert.equal(noSize.accepted, true, noSize.reply);
    const bounce = await waitForMail(sender, (m) => /Undelivered Mail Returned to Sender/i.test(m.subject) && m.body.includes(full), 90_000);
    assert.match(bounce.body, /quota|full/i);
    assert.equal((await readMailbox(full)).some((m) => m.subject === s2), false, 'the mail went into the full mailbox');
    assert.match(await logSince(from), new RegExp(`to=<${full.replace(/[.]/g, '\\.')}>.*status=bounced`));
  }

  // The quota removed: the same mail, with and without SIZE, arrives.
  ok(await setQuota(serverAdmin, full, null));
  assert.equal((await dovecotQuota(full)).limitKiB, null);
  const s3 = `quota removed, SIZE ${freshLocal()}`;
  const again = await deliverAnnounced('probe@outside.test', full, s3, { sizeBytes: 50_000 });
  assert.deepEqual([again.stage, again.code], ['data', 250], again.reply);
  const s4 = `quota removed, no SIZE ${freshLocal()}`;
  assert.equal((await deliver(sender, full, s4)).accepted, true);
  await waitForMail(full, (m) => m.subject === s3);
  await waitForMail(full, (m) => m.subject === s4);
  await unfill(full, file);
});

test('rule 3: a quota below what the mailbox holds is CONFLICT usage with usedBytes, for every actor', async () => {
  const m = fresh();
  ok(await create(m, 20 * MiB));
  const file = await fill(m, 12 * MiB, freshLocal('fill'));
  try {
    const r = await setQuota(serverAdmin, m, 11 * MiB);
    err(r, 'CONFLICT', { conflict: 'usage' });
    if (!r.ok) {
      const used = r.error.details?.usedBytes;
      assert.equal(typeof used, 'number');
      assert.ok((used as number) >= 12 * MiB, `usedBytes ${String(used)}`);
    }
    err(await setQuota(benGamma, m, 11 * MiB, null), 'CONFLICT', { conflict: 'usage' });
    assert.deepEqual(await linesOf(m), [`${m}:20M`], 'a refused change left the line as it was');
    ok(await setQuota(serverAdmin, m, 13 * MiB));
    assert.equal((await dovecotQuota(m)).limitKiB, 13 * 1024);
  } finally {
    await unfill(m, file);
  }
  ok(await setQuota(serverAdmin, m, null));
});

/* ------------------------------------------------------------------ F16: suffixes */

test('F16 frida/ida (seeded, beta.test), frida first: each gets its own limit, nobody else moves; removing frida leaves ida alone', async () => {
  const [frida, ida] = ['frida@beta.test', 'ida@beta.test'];
  ok(await setQuota(serverAdmin, frida, 20 * MiB));
  assert.deepEqual(await dovecotAgrees([frida, ida]), [], 'ida took over frida\'s line');
  assert.deepEqual(await nobodyElseMoved(), []);
  ok(await setQuota(serverAdmin, ida, 30 * MiB));
  assert.deepEqual(await dovecotAgrees([frida, ida]), []);
  assert.deepEqual(await nobodyElseMoved(), []);
  ok(await setQuota(serverAdmin, frida, null));
  assert.deepEqual(await dovecotAgrees([frida, ida]), []);
  assert.deepEqual(await nobodyElseMoved(), []);
  ok(await setQuota(serverAdmin, ida, null));
  assert.deepEqual(quotaLines(await quotaFile()).filter((l) => /ida@beta\.test$/i.test(l.address)), [], 'a protective line was left behind');
});

test('F16 frida/ida, ida first: the same', async () => {
  const [frida, ida] = ['frida@beta.test', 'ida@beta.test'];
  ok(await setQuota(serverAdmin, ida, 30 * MiB));
  assert.deepEqual(await dovecotAgrees([frida, ida]), []);
  ok(await setQuota(serverAdmin, frida, 20 * MiB));
  assert.deepEqual(await dovecotAgrees([frida, ida]), [], "ida's limit moved to frida's");
  assert.deepEqual(await nobodyElseMoved(), []);
  ok(await setQuota(serverAdmin, ida, null));
  assert.deepEqual(await dovecotAgrees([frida, ida]), [], 'ida took over frida\'s line after her own was removed');
  assert.deepEqual(await nobodyElseMoved(), []);
  ok(await setQuota(serverAdmin, frida, null));
  assert.deepEqual(await dovecotAgrees([frida, ida]), []);
});

test('F16: creating the shorter address after the longer one has a quota; then giving the shorter one its own', async () => {
  const short = fresh('s');
  const long = `fr${short}`;
  ok(await create(long, 20 * MiB));
  ok(await create(short));
  assert.deepEqual(await dovecotAgrees([long, short]), [], 'the new, shorter mailbox took over the longer one\'s line');
  assert.deepEqual(await nobodyElseMoved(), []);
  ok(await setQuota(serverAdmin, short, 30 * MiB));
  assert.deepEqual(await dovecotAgrees([long, short]), []);
  // and with the quota given at creation, the other way round
  const short2 = fresh('t');
  const long2 = `fr${short2}`;
  ok(await create(short2, 25 * MiB));
  ok(await create(long2));
  assert.deepEqual(await dovecotAgrees([long2, short2]), []);
  assert.deepEqual(await nobodyElseMoved(), []);
  for (const a of [long, short, short2]) ok(await setQuota(serverAdmin, a, null));
  assert.deepEqual(await nobodyElseMoved(), []);
});

test('F16 with the dot: b.a… and bxa… (the dot of a pattern stands for any character)', async () => {
  const tail = freshLocal('d');
  const dotted = `b.a${tail}@${DOMAIN}`;
  const plain = `bxa${tail}@${DOMAIN}`;
  ok(await create(plain, 20 * MiB));
  ok(await create(dotted));
  assert.deepEqual(await dovecotAgrees([plain, dotted]), [], "b.a… took over bxa…'s line");
  ok(await setQuota(serverAdmin, dotted, 30 * MiB));
  assert.deepEqual(await dovecotAgrees([plain, dotted]), []);
  assert.deepEqual(await nobodyElseMoved(), []);
  for (const a of [plain, dotted]) ok(await setQuota(serverAdmin, a, null));
});

test('F16: delete and restore keep the quota; deactivate and reactivate keep it; every other limit stays', async () => {
  const short = fresh('r');
  const long = `fr${short}`;
  ok(await create(short));
  ok(await create(long, 20 * MiB));
  ok(await setQuota(serverAdmin, short, 30 * MiB));

  const item = ok(await callWorker('mailbox.delete', serverAdmin, { address: long }));
  own.delete(long);
  assert.equal(item.quotaBytes, 20 * MiB, 'the trash item carries the quota');
  assert.deepEqual(await linesOf(long), [], 'the deleted mailbox\'s line is gone');
  assert.deepEqual(await dovecotAgrees([short]), []);
  assert.deepEqual(await nobodyElseMoved(), []);
  const listed = ok(await callWorker('trash.list', serverAdmin, { domain: DOMAIN })).find((t) => t.id === item.id);
  assert.equal(listed?.quotaBytes, 20 * MiB);

  const restored = ok(await callWorker('mailbox.restore', serverAdmin, { trashId: item.id, password: PW }));
  own.set(long, 20 * MiB);
  assert.equal(restored.quotaBytes, 20 * MiB);
  assert.equal(restored.quotaSource, 'own');
  assert.deepEqual(await dovecotAgrees([long, short]), []);
  assert.deepEqual(await nobodyElseMoved(), []);

  ok(await callWorker('mailbox.deactivate', serverAdmin, { address: short }));
  assert.deepEqual(await dovecotAgrees([long]), [], 'deactivating the shorter one changed the longer one');
  assert.deepEqual(await nobodyElseMoved(), []);
  ok(await callWorker('mailbox.reactivate', serverAdmin, { address: short }));
  assert.deepEqual(await dovecotAgrees([long, short]), []);
  assert.deepEqual(await nobodyElseMoved(), []);
  for (const a of [long, short]) ok(await setQuota(serverAdmin, a, null));
});

/* ------------------------------------------------------------------ the image as the judge */

/** A small deterministic generator, so a failing set can be run again (QUOTA_SEED). */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

test('the image as the judge: 20 generated sets of colliding addresses and quotas, set through the worker', async (t) => {
  const seed = Number(process.env.QUOTA_SEED ?? Date.now() % 1_000_000);
  t.diagnostic(`QUOTA_SEED=${seed}`);
  const rand = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
  // stems from a small alphabet, so that one ends another or matches it through a dot
  const STEMS = ['a', 'ba', 'aba', 'b.a', 'bxa', 'ab', 'b', 'bb', 'x.b', 'xab'];
  const problems: string[] = [];
  for (let set = 0; set < 20; set++) {
    const tail = `${freshLocal('j')}${set}`;
    const n = 2 + Math.floor(rand() * 4);
    const stems = [...new Set(Array.from({ length: n }, () => pick(STEMS)))];
    const members: string[] = [];
    for (const stem of stems) {
      const address = `${stem}${tail}@${DOMAIN}`;
      const quota = rand() < 0.65 ? (10 + Math.floor(rand() * 30)) * MiB : null;
      // half at creation, half afterwards
      if (quota !== null && rand() < 0.5) ok(await create(address, quota));
      else {
        ok(await create(address));
        if (quota !== null) ok(await setQuota(serverAdmin, address, quota));
      }
      members.push(address);
    }
    // a change in the middle of the set: one quota removed or changed
    const victim = pick(members);
    if (own.has(victim)) ok(await setQuota(serverAdmin, victim, rand() < 0.5 ? null : (10 + Math.floor(rand() * 30)) * MiB));
    for (const p of await nobodyElseMoved()) problems.push(`set ${set} (${stems.join(',')}): ${p}`);
    for (const p of await dovecotAgrees(members)) problems.push(`set ${set}: ${p}`);
    // take the set out again
    for (const a of members) {
      if (own.has(a)) ok(await setQuota(serverAdmin, a, null));
      ok(await callWorker('mailbox.delete', serverAdmin, { address: a }));
      created.delete(a);
    }
  }
  assert.deepEqual(problems, []);
});

test('an alias login name has its target\'s limit (F17)', async () => {
  const target = fresh('qa');
  const alias = fresh('al');
  ok(await create(target, 20 * MiB));
  ok(await callWorker('alias.addTarget', serverAdmin, { alias, target }));
  try {
    assert.equal((await dovecotQuota(alias)).limitKiB, 20480);
    ok(await setQuota(serverAdmin, target, 30 * MiB));
    assert.equal((await dovecotQuota(alias)).limitKiB, 30720, 'the alias login name did not follow its target');
  } finally {
    ok(await callWorker('alias.removeTarget', serverAdmin, { alias, target }));
  }
  ok(await setQuota(serverAdmin, target, null));
});

/* ------------------------------------------------------------------ restart and re-create */

test('docker restart and re-creating the mailserver keep every limit', async () => {
  const m = fresh('qr');
  ok(await create(m, 25 * MiB));
  ok(await setQuota(serverAdmin, 'frida@beta.test', 20 * MiB));
  ok(await setQuota(serverAdmin, 'ida@beta.test', 30 * MiB));
  const watched = [m, 'frida@beta.test', 'ida@beta.test'];
  const file = await quotaFile();
  assert.deepEqual(await dovecotAgrees(watched), []);

  await restartMailserver();
  assert.equal(await quotaFile(), file, 'the restart changed the quota file');
  assert.deepEqual(await dovecotAgrees(watched), [], 'after docker restart');
  assert.deepEqual(await nobodyElseMoved(), []);

  await recreateMailserver();
  assert.equal(await quotaFile(), file, 're-creating changed the quota file');
  assert.deepEqual(await dovecotAgrees(watched), [], 'after re-creating the container');
  assert.deepEqual(await nobodyElseMoved(), []);
  const st = ok(await callWorker('status.get', serverAdmin, {}));
  assert.equal(st.mailserver.quota?.enabled, true);

  for (const a of watched) ok(await setQuota(serverAdmin, a, null));
});

/* ------------------------------------------------------------------ budgets (rule 2) */

/**
 * The budget rule row by row, in gamma.test. The sum of the domain's limits that is there
 * already (A0: quotas other files or tests left; normally 0) is read first, and every number
 * of the table is taken on top of it, so the rows hold whatever was there.
 */
test("rule 2: the rows of the budget table", async () => {
  const sum = async () => ok(await callWorker('domains.list', serverAdmin, {})).find((d) => d.name === DOMAIN)?.quotaAssignedBytes ?? 0;
  const q1 = fresh('b1');
  const q2 = fresh('b2');
  const t1 = fresh('bt');
  ok(await create(q1));
  ok(await create(q2));
  ok(await create(t1));
  const A0 = await sum();
  const B = A0 + 50 * GiB;
  const reset = async (q1Bytes: number | null, q2Bytes: number | null, tBytes: number | null) => {
    ok(await setQuota(serverAdmin, q1, q1Bytes));
    ok(await setQuota(serverAdmin, q2, q2Bytes));
    ok(await setQuota(serverAdmin, t1, tBytes));
  };

  // domain admin, field missing → INVALID_INPUT budgetBytes
  err(await setQuota(benGamma, t1, 10 * GiB), 'INVALID_INPUT', { field: 'budgetBytes' });
  err(await create(fresh('bx'), 10 * MiB, benGamma), 'INVALID_INPUT', { field: 'budgetBytes' });
  // server admin with a budget → INVALID_INPUT budgetBytes (with null too: "must not carry the field")
  err(await setQuota(serverAdmin, t1, 10 * GiB, 50 * GiB), 'INVALID_INPUT', { field: 'budgetBytes' });
  err(await setQuota(serverAdmin, t1, 10 * GiB, null), 'INVALID_INPUT', { field: 'budgetBytes' });

  // server admin, no field, 45 GiB assigned, set 20 GiB → ok (no budget for the server admin)
  await reset(20 * GiB, 25 * GiB, null);
  ok(await setQuota(serverAdmin, t1, 20 * GiB));
  // domain admin, budget null: set and remove → ok
  await reset(null, null, null);
  ok(await setQuota(benGamma, t1, 10 * GiB, null));
  ok(await setQuota(benGamma, t1, null, null));

  // others 40 GiB, this none
  await reset(20 * GiB, 20 * GiB, null);
  ok(await setQuota(benGamma, t1, 10 * GiB, B)); // 40 + 10 = 50: exactly the budget
  await reset(20 * GiB, 20 * GiB, null);
  const over = await setQuota(benGamma, t1, 11 * GiB, B);
  err(over, 'CONFLICT', { conflict: 'budget', budgetBytes: B, assignedBytes: A0 + 40 * GiB });

  // others 45 GiB, this 10 GiB: lowering and keeping are allowed although the budget is exceeded
  await reset(20 * GiB, 25 * GiB, 10 * GiB);
  ok(await setQuota(benGamma, t1, 8 * GiB, B)); // lowering
  await reset(20 * GiB, 25 * GiB, 10 * GiB);
  ok(await setQuota(benGamma, t1, 10 * GiB, B)); // not above the present limit
  await reset(20 * GiB, 25 * GiB, 10 * GiB);
  err(await setQuota(benGamma, t1, 11 * GiB, B), 'CONFLICT', { conflict: 'budget', assignedBytes: A0 + 45 * GiB });

  // with a budget, the mailbox must end with a quota of its own (the sum kept under the
  // budget, so only this rule can refuse)
  await reset(20 * GiB, 20 * GiB, 10 * GiB);
  err(await setQuota(benGamma, t1, null, B), 'CONFLICT', { conflict: 'quota_required' });
  err(await create(fresh('bn'), undefined, benGamma, B), 'CONFLICT', { conflict: 'quota_required' });

  // others 50 GiB: creating with 10 MiB is over
  await reset(25 * GiB, 25 * GiB, null);
  const file = await quotaFile();
  const accounts = (await allAccounts()).length;
  err(await create(fresh('bo'), 10 * MiB, benGamma, B), 'CONFLICT', { conflict: 'budget', assignedBytes: A0 + 50 * GiB });
  assert.equal(await quotaFile(), file, 'a refused create left a quota line');
  assert.equal((await allAccounts()).length, accounts, 'a refused create left an account');

  await reset(null, null, null);
  assert.equal(await sum(), A0);
});

test('rule 2 under the write lock: two requests at once on the last free part of a budget → one CONFLICT budget', async () => {
  const sum = async () => ok(await callWorker('domains.list', serverAdmin, {})).find((d) => d.name === DOMAIN)?.quotaAssignedBytes ?? 0;
  const q1 = fresh('c1');
  const a = fresh('ca');
  const b = fresh('cb');
  for (const x of [q1, a, b]) ok(await create(x));
  const A0 = await sum();
  ok(await setQuota(serverAdmin, q1, 40 * GiB));
  const B = A0 + 50 * GiB;
  const [ra, rb] = await Promise.all([setQuota(benGamma, a, 10 * GiB, B), setQuota(benGamma, b, 10 * GiB, B)]);
  const outcomes = [ra, rb].map((r) => (r.ok ? 'ok' : `${r.error.code}:${String((r.error.details as { conflict?: string } | undefined)?.conflict)}`)).sort();
  assert.deepEqual(outcomes, ['CONFLICT:budget', 'ok']);
  assert.equal(await sum(), B, 'the budget was overdrawn');
  for (const x of [q1, a, b]) ok(await setQuota(serverAdmin, x, null));
});

/* ------------------------------------------------------------------ read-only */

test('the read-only worker refuses setQuota and create with a quota (READ_ONLY); the file is unchanged', async () => {
  const file = await quotaFile();
  err(await callWorker('mailbox.setQuota', serverAdmin, { address: 'gina@gamma.test', quotaBytes: 100 * MiB }, { url: ENV.workerReadOnlyUrl }), 'READ_ONLY');
  err(await callWorker('mailbox.setQuota', serverAdmin, { address: 'gina@gamma.test', quotaBytes: null }, { url: ENV.workerReadOnlyUrl }), 'READ_ONLY');
  err(await callWorker('mailbox.create', serverAdmin, { address: fresh('ro'), password: PW, quotaBytes: 10 * MiB }, { url: ENV.workerReadOnlyUrl }), 'READ_ONLY');
  assert.equal(await quotaFile(), file);
});

/* ------------------------------------------------------------------ clean-up (asserted) */

test('leaves the stack as found: every quota taken out, the quota file empty, every limit back to none', async () => {
  for (const address of [...own.keys()]) {
    const info = await callWorker('mailbox.get', serverAdmin, { address });
    if (info.ok && info.result.status === 'deactivated') ok(await callWorker('mailbox.reactivate', serverAdmin, { address }));
    if (info.ok) ok(await setQuota(serverAdmin, address, null));
    else own.delete(address);
  }
  assert.deepEqual([...own.keys()], []);
  assert.equal(await quotaFile(), '', 'the quota file is not empty again');
  assert.deepEqual(await nobodyElseMoved(), []);
  assert.deepEqual(await dovecotAgrees(['frida@beta.test', 'ida@beta.test', ...created]), []);
});
