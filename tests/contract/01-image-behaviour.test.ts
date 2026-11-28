/**
 * How the real image behaves. One test per finding in docs/dms-notes.md
 * (F-numbers in the names), so a new image version that behaves differently is noticed.
 *
 * Every test restores what it changed: later suites share this mailserver.
 * The fail2ban tests make REAL failed logins from `badclient` (10.231.77.66) — no substitute.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect, logs } from '../lib/docker.js';
import { ENV } from '../lib/env.js';
import { freshLocal, MS, passwordOf } from '../lib/fixtures.js';
import { deliver, flushQueue, imapLogin, mailserverFile, readMailbox, smtpAuth, submit, waitForMail } from '../lib/probes.js';
import {
  changeApplied,
  exists,
  must,
  readText,
  restartMailserver,
  run,
  setup,
  waitReady,
  waitUntilApplied,
  writeByRename,
  writeInPlace,
} from '../lib/mailserver.js';

/* ------------------------------------------------------------------ helpers */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** SHA512-CRYPT made outside the image's tools (openssl in the container, password on stdin). */
async function opensslHash(password: string, salt?: string): Promise<string> {
  const argv = ['openssl', 'passwd', '-6', ...(salt ? ['-salt', salt] : []), '-stdin'];
  return (await must(argv, { stdin: password })).trim();
}

/** doveadm auth test — exit 0 accepted, 77 refused. Password via argv is fine for dummies. */
async function doveadmAuth(address: string, password: string): Promise<number> {
  return (await run(['doveadm', 'auth', 'test', address, password])).exitCode;
}

async function appendLines(path: string, lines: string[]): Promise<void> {
  const cur = await readText(path);
  const sep = cur.length === 0 || cur.endsWith('\n') ? '' : '\n';
  await must(['sh', '-c', 'cat >> "$1"', 'sh', path], { stdin: `${sep}${lines.join('\n')}\n` });
}

async function removeLines(path: string, drop: (line: string) => boolean): Promise<void> {
  const cur = await readText(path);
  const kept = cur.split('\n').filter((l, i, a) => !(drop(l) && !(i === a.length - 1 && l === '')));
  await writeInPlace(path, kept.join('\n'));
}

async function tag(prefix: string): Promise<string> {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/** Where did a message with this subject land? Checks every given mailbox once it arrived somewhere. */
async function landedIn(subject: string, candidates: string[], timeoutMs = 60_000): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  let flushed = Date.now();
  for (;;) {
    const hits: string[] = [];
    for (const mb of candidates) if ((await readMailbox(mb)).some((m) => m.subject === subject)) hits.push(mb);
    if (hits.length || Date.now() > deadline) return hits;
    if (Date.now() - flushed > 10_000) {
      await flushQueue(); // see lib/probes.ts: a deferred hand-over is delivered now
      flushed = Date.now();
    }
    await sleep(1000);
  }
}

function headerValues(headers: string, name: string): string[] {
  const unfolded = headers.replace(/\r?\n[ \t]+/g, ' ');
  const re = new RegExp(`^${name}:\\s*(.*)$`, 'gim');
  return [...unfolded.matchAll(re)].map((m) => m[1] ?? '');
}

async function badclient(proto: 'imap' | 'smtp', user: string, password: string, count: number): Promise<string[]> {
  const res = await fetch(`${ENV.badclientUrl}/attempt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ proto, user, password, count, timeoutMs: 8000 }),
  });
  return ((await res.json()) as { results: string[] }).results;
}

async function f2b(args: string[]): Promise<string> {
  return must(['fail2ban-client', ...args]);
}

async function ignoreList(jail: string): Promise<string[]> {
  return (await f2b(['get', jail, 'ignoreip'])).split('\n').map((l) => /([0-9a-f.:/]+)\s*$/i.exec(l)?.[1] ?? '').filter((x) => /\d/.test(x));
}

async function bannedIn(jail: string): Promise<string[]> {
  return (await f2b(['get', jail, 'banip'])).trim().split(/\s+/).filter(Boolean);
}

const READ_BANS = `
import sqlite3, json, sys
c = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
rows = []
for jail, ip, tob, bt, cnt, typ, data in c.execute("select jail, ip, timeofban, bantime, bancount, typeof(data), data from bans where ip = ?", (sys.argv[2],)):
    d = json.loads(data.decode() if isinstance(data, bytes) else data)
    rows.append({"jail": jail, "ip": ip, "bantime": bt, "type": typ, "keys": sorted(d), "failures": d.get("failures"), "matches": d.get("matches", [])})
print(json.dumps(rows))
`;

before(async () => {
  await waitReady();
});

/* ------------------------------------------------------------------ F1 version */

test('F1 version: no /VERSION file; DMS_RELEASE and the image label say v16.0.1', async () => {
  assert.equal(await exists('/VERSION'), false);
  const info = await inspect(ENV.mailserverContainer);
  const env: string[] = info.Config.Env;
  assert.ok(env.includes('DMS_RELEASE=v16.0.1'), env.filter((e) => e.startsWith('DMS_')).join(' '));
  assert.equal(info.Config.Labels['org.opencontainers.image.version'], 'v16.0.1');
});

/* ------------------------------------------------------------------ F2/F3/F4 files and the change detector */

describe('F2–F4 config files and the change detector', () => {
  test('F2 a missing final newline is appended by the image within one detector round (same inode)', async () => {
    const before = await must(['stat', '-c', '%i', MS.accounts]);
    // Cut and check in one exec: between two, the change detector can already have put the newline back.
    const last = await must(['sh', '-c', 'truncate -s -1 "$1" && tail -c 1 "$1" | od -An -tx1', 'sh', MS.accounts]);
    assert.notEqual(last.trim(), '0a', 'the accounts file still ends in a newline right after the cut');
    const t0 = Date.now();
    for (;;) {
      if ((await mailserverFile(MS.accounts)).endsWith('\n')) break;
      assert.ok(Date.now() - t0 < 15_000, 'final newline not re-added within 15 s');
      await sleep(250);
    }
    assert.equal(await must(['stat', '-c', '%i', MS.accounts]), before);
    await waitUntilApplied(MS.accounts);
  });

  test('F3 `setup email list` (a read) appends the missing final newline', async () => {
    await must(['truncate', '-s', '-1', MS.accounts]);
    const r = await setup(['email', 'list']);
    assert.equal(r.exitCode, 0);
    assert.equal((await mailserverFile(MS.accounts)).endsWith('\n'), true);
    await waitUntilApplied(MS.accounts);
  });

  for (const mode of ['in place', 'by rename'] as const) {
    test(`F4 a new account written ${mode} is applied: login works, the record matches, Postfix accepts RCPT`, async (t) => {
      const local = freshLocal('f4');
      const address = `${local}@alpha.test`;
      const password = `Dummy-${local}-0001`;
      const line = `${address}|{SHA512-CRYPT}${await opensslHash(password)}`;
      const cur = await readText(MS.accounts);
      const next = `${cur}${cur.endsWith('\n') ? '' : '\n'}${line}\n`;
      const t0 = Date.now();
      if (mode === 'in place') await writeInPlace(MS.accounts, next);
      else await writeByRename(MS.accounts, next);
      let loginMs = -1;
      while (Date.now() - t0 < 30_000) {
        if (loginMs < 0 && (await doveadmAuth(address, password)) === 0) loginMs = Date.now() - t0;
        if (await changeApplied(MS.accounts)) break;
        await sleep(200);
      }
      const appliedMs = Date.now() - t0;
      t.diagnostic(`${mode}: login after ${loginMs} ms, record applied after ${appliedMs} ms`);
      assert.ok(await changeApplied(MS.accounts), 'not applied within 30 s');
      assert.equal(await doveadmAuth(address, password), 0);
      assert.equal((await deliver('probe@outside.test', address, `f4 ${local}`)).accepted, true);
      assert.equal(await imapLogin(address, password), true);
      await removeLines(MS.accounts, (l) => l.startsWith(`${address}|`));
      await waitUntilApplied(MS.accounts);
      assert.equal(await doveadmAuth(address, password), 77);
    });
  }
});

/* ------------------------------------------------------------------ F5 catch-all */

describe('F5 catch-all: a mailbox without its own alias line does not get its mail', () => {
  const cases: Array<[string, string, string]> = [
    // [recipient, shape, expected mailbox]
    ['nobody@zeta.test', 'no mailbox, target elsewhere', 'carl@alpha.test'],
    ['solo@theta.test', 'one mailbox, target elsewhere', 'carl@alpha.test'],
    ['only@iota.test', 'one mailbox, target is it', 'only@iota.test'],
    ['second@kappa.test', 'two mailboxes, target the other', 'first@kappa.test'],
    ['first@kappa.test', 'two mailboxes, the target itself', 'first@kappa.test'],
    ['max@mu.test', 'two mailboxes, target the other', 'mia@mu.test'],
    ['emil@beta.test', 'nine mailboxes, target dora', 'dora@beta.test'],
    ['gert@beta.test', 'nine mailboxes, target dora', 'dora@beta.test'],
    ['hans@beta.test', 'nine mailboxes, identity line hans→hans', 'hans@beta.test'],
    ['frida@beta.test', 'mailbox AND alias → gert (recursion: gert → @beta.test → dora)', 'dora@beta.test'],
    ['office@beta.test', 'alias → emil (recursion → dora)', 'dora@beta.test'],
    ['team@alpha.test', 'alias in a domain without catch-all', 'carl@alpha.test'],
  ];
  const watch = ['carl@alpha.test', 'solo@theta.test', 'only@iota.test', 'first@kappa.test', 'second@kappa.test', 'max@mu.test', 'mia@mu.test', 'dora@beta.test', 'emil@beta.test', 'gert@beta.test', 'hans@beta.test', 'frida@beta.test'];

  for (const [rcpt, shape, expected] of cases) {
    test(`F5 ${rcpt} (${shape}) lands in ${expected} only`, async () => {
      const subject = await tag(`f5 ${rcpt}`);
      const r = await deliver('probe@outside.test', rcpt, subject);
      assert.equal(r.accepted, true, r.reply);
      await waitForMail(expected, (m) => m.subject === subject);
      await sleep(1500);
      assert.deepEqual(await landedIn(subject, watch), [expected]);
    });
  }

  test('F5 an identity line (x@d x@d) makes the mailbox receive its own mail again', async () => {
    await appendLines(MS.virtual, ['solo@theta.test solo@theta.test']);
    try {
      await waitUntilApplied(MS.virtual);
      const subject = await tag('f5 identity');
      assert.equal((await deliver('probe@outside.test', 'solo@theta.test', subject)).accepted, true);
      await waitForMail('solo@theta.test', (m) => m.subject === subject);
      const other = await tag('f5 identity other');
      assert.equal((await deliver('probe@outside.test', 'nobody@theta.test', other)).accepted, true);
      await waitForMail('carl@alpha.test', (m) => m.subject === other);
    } finally {
      await removeLines(MS.virtual, (l) => l === 'solo@theta.test solo@theta.test');
      await waitUntilApplied(MS.virtual);
    }
  });

  test('F5 `setup alias add` refuses an identity line ("already defined as an account")', async () => {
    const before = await mailserverFile(MS.virtual);
    const r = await setup(['alias', 'add', 'solo@theta.test', 'solo@theta.test']);
    assert.equal(r.exitCode, 1);
    assert.match(r.stdout.toString() + r.stderr.toString(), /already defined as an account/);
    assert.equal(await mailserverFile(MS.virtual), before);
  });

  test('F5 the log shows the rewrite as orig_to= on the amavis hop', async () => {
    const subject = await tag('f5 log');
    assert.equal((await deliver('probe@outside.test', 'max@mu.test', subject)).accepted, true);
    await waitForMail('mia@mu.test', (m) => m.subject === subject);
    const log = await mailserverFile(MS.mailLog);
    assert.match(log, /postfix\/smtp-amavis\/smtp\[\d+\]: \w+: to=<mia@mu\.test>, orig_to=<max@mu\.test>, relay=127\.0\.0\.1/);
  });
});

/* ------------------------------------------------------------------ F9 setup tools */

describe('F9 the image\'s setup tools', () => {
  test('F9 `setup email add` on a file without final newline glues two accounts together (both break)', async () => {
    const backup = await readText(MS.accounts);
    const lastAddress = backup.trimEnd().split('\n').pop()?.split('|')[0] ?? '';
    const local = freshLocal('glue');
    try {
      await must(['truncate', '-s', '-1', MS.accounts]);
      const r = await setup(['email', 'add', `${local}@alpha.test`, `Dummy-${local}-0001`]);
      assert.equal(r.exitCode, 0);
      const text = await readText(MS.accounts);
      const glued = text.split('\n').find((l) => l.startsWith(`${lastAddress}|`)) ?? '';
      assert.ok(glued.includes(`${local}@alpha.test|{SHA512-CRYPT}`), 'expected the new entry glued onto the last line');
      await waitUntilApplied(MS.accounts);
      assert.equal(await doveadmAuth(lastAddress, passwordOf(lastAddress)), 77);
      assert.equal(await doveadmAuth(`${local}@alpha.test`, `Dummy-${local}-0001`), 77);
    } finally {
      await writeInPlace(MS.accounts, backup);
      await waitUntilApplied(MS.accounts);
    }
    assert.equal(await doveadmAuth(lastAddress, passwordOf(lastAddress)), 0);
  });

  test('F9 `setup email update` rewrites by sed -i: new inode, owner/mode kept, other lines byte-identical', async () => {
    const local = freshLocal('upd');
    const address = `${local}@gamma.test`;
    assert.equal((await setup(['email', 'add', address, `Dummy-${local}-0001`])).exitCode, 0);
    try {
      const before = await readText(MS.accounts);
      const st0 = await must(['stat', '-c', '%i %U:%G %a', MS.accounts]);
      assert.equal((await setup(['email', 'update', address, `Dummy-${local}-0002`])).exitCode, 0);
      const st1 = await must(['stat', '-c', '%i %U:%G %a', MS.accounts]);
      assert.notEqual(st1.split(' ')[0], st0.split(' ')[0], 'inode unchanged');
      assert.equal(st1.split(' ').slice(1).join(' '), st0.split(' ').slice(1).join(' '));
      const after = await readText(MS.accounts);
      const strip = (t: string) => t.split('\n').filter((l) => !l.startsWith(`${address}|`));
      assert.deepEqual(strip(after), strip(before));
      await waitUntilApplied(MS.accounts);
      assert.equal(await doveadmAuth(address, `Dummy-${local}-0002`), 0);
    } finally {
      await setup(['email', 'del', '-y', address]);
      await waitUntilApplied(MS.accounts);
    }
  });

  test('F9 `setup email del -y` deletes the Maildir, strips the address from alias targets and drops aliases left without target', async () => {
    const local = freshLocal('del');
    const address = `${local}@beta.test`;
    const only = `${local}-only@beta.test`;
    const shared = `${local}-shared@beta.test`;
    assert.equal((await setup(['email', 'add', address, `Dummy-${local}-0001`])).exitCode, 0);
    await appendLines(MS.virtual, [`${only} ${address}`, `${shared} dora@beta.test,${address}`]);
    await waitUntilApplied(MS.virtual);
    await waitUntilApplied(MS.accounts);
    // An identity line, so mail to the new mailbox is not taken by the beta.test catch-all (F5).
    await appendLines(MS.virtual, [`${address} ${address}`]);
    await waitUntilApplied(MS.virtual);
    const subject = await tag('f9 del');
    assert.equal((await deliver('probe@outside.test', address, subject)).accepted, true);
    await waitForMail(address, (m) => m.subject === subject);
    const before = (await readText(MS.virtual)).split('\n');
    const r = await setup(['email', 'del', '-y', address]);
    assert.equal(r.exitCode, 0);
    assert.equal(await exists(`/var/mail/beta.test/${local}`), false, 'Maildir still there');
    const after = (await readText(MS.virtual)).split('\n');
    assert.equal(after.some((l) => l.startsWith(`${only} `)), false, 'alias with the deleted mailbox as only target kept');
    assert.ok(after.includes(`${shared} dora@beta.test`), 'shared alias not reduced to the remaining target');
    assert.equal(after.some((l) => l.startsWith(`${address} `)), false, 'identity line kept');
    const untouched = (ls: string[]) => ls.filter((l) => !l.includes(local));
    assert.deepEqual(untouched(after), untouched(before));
    await removeLines(MS.virtual, (l) => l.includes(local));
    await waitUntilApplied(MS.virtual);
  });

  test('F9 `setup alias add` refuses an existing target, also in other case; mixed-case keys fail with a misleading message', async () => {
    const before = await mailserverFile(MS.virtual);
    const a = await setup(['alias', 'add', 'team@alpha.test', 'carl@alpha.test']);
    assert.equal(a.exitCode, 1);
    assert.match(a.stdout.toString() + a.stderr.toString(), /already an alias for recipient/);
    const b = await setup(['alias', 'add', 'team@alpha.test', 'CARL@alpha.test']);
    assert.equal(b.exitCode, 1);
    const c = await setup(['alias', 'add', 'Team@Alpha.test', 'dana@alpha.test']);
    assert.equal(c.exitCode, 1);
    assert.match(c.stdout.toString() + c.stderr.toString(), /No difference after call to 'sed'/);
    assert.equal(await mailserverFile(MS.virtual), before);
  });

  test('F9 `setup alias del` of the last target deletes the line; `alias add` re-adds it at the END (order changes)', async () => {
    const before = (await readText(MS.virtual)).split('\n');
    const idx = before.indexOf('team@alpha.test carl@alpha.test');
    assert.ok(idx >= 0);
    try {
      assert.equal((await setup(['alias', 'del', 'team@alpha.test', 'carl@alpha.test'])).exitCode, 0);
      assert.deepEqual((await readText(MS.virtual)).split('\n'), before.filter((_, i) => i !== idx));
      assert.equal((await setup(['alias', 'add', 'team@alpha.test', 'carl@alpha.test'])).exitCode, 0);
      const after = (await readText(MS.virtual)).split('\n').filter(Boolean);
      assert.equal(after[after.length - 1], 'team@alpha.test carl@alpha.test');
    } finally {
      await writeInPlace(MS.virtual, before.join('\n'));
      await waitUntilApplied(MS.virtual);
    }
  });
});

/* ------------------------------------------------------------------ F10 hashes */

describe('F10 password hashes', () => {
  test('F10 the image\'s own hash: {SHA512-CRYPT}$6$<16>$<86>, no rounds=; openssl -6 -salt reproduces it', async () => {
    const line = (await readText(MS.accounts)).split('\n').find((l) => l.startsWith('carl@alpha.test|')) ?? '';
    const stored = line.split('|')[1] ?? '';
    const m = /^\{SHA512-CRYPT\}\$6\$([^$]{16})\$([A-Za-z0-9./]{86})$/.exec(stored);
    assert.ok(m, 'unexpected shape');
    assert.equal(`{SHA512-CRYPT}${await opensslHash(passwordOf('carl@alpha.test'), m[1])}`, stored);
    const own = (await must(['doveadm', 'pw', '-s', 'SHA512-CRYPT', '-p', 'x'])).trim();
    assert.match(own, /^\{SHA512-CRYPT\}\$6\$[^$]{16}\$[A-Za-z0-9./]{86}$/);
  });

  const forms: Array<[string, (pw: string) => Promise<string>]> = [
    ['{SHA512-CRYPT} + openssl -6', async (pw) => `{SHA512-CRYPT}${await opensslHash(pw)}`],
    ['bare $6$ without scheme prefix', async (pw) => opensslHash(pw)],
    ['{SHA512-CRYPT} with rounds=100000', async (pw) => (await must(['doveadm', 'pw', '-s', 'SHA512-CRYPT', '-r', '100000', '-p', pw])).trim()],
    ['{BLF-CRYPT}', async (pw) => (await must(['doveadm', 'pw', '-s', 'BLF-CRYPT', '-p', pw])).trim()],
  ];
  for (const [name, make] of forms) {
    test(`F10 Dovecot accepts a stored ${name}: IMAP and SMTP AUTH work, a wrong password fails`, async () => {
      const local = freshLocal('h');
      const address = `${local}@alpha.test`;
      const password = `Dummy-${local}-0001`;
      await appendLines(MS.accounts, [`${address}|${await make(password)}`]);
      try {
        await waitUntilApplied(MS.accounts);
        assert.equal(await imapLogin(address, password), true);
        assert.equal(await smtpAuth(address, password), true);
        assert.equal(await doveadmAuth(address, 'Wrong-password-0000'), 77);
      } finally {
        await removeLines(MS.accounts, (l) => l.startsWith(`${address}|`));
        await waitUntilApplied(MS.accounts);
      }
    });
  }
});

/* ------------------------------------------------------------------ F11 alias logins */

describe('F11 alias addresses as login names (ENABLE_QUOTAS=1)', () => {
  test('F11 an alias with a local target logs in over IMAP and SMTP with the target\'s password', async () => {
    assert.equal(await imapLogin('team@alpha.test', passwordOf('carl@alpha.test')), true);
    assert.equal(await smtpAuth('team@alpha.test', passwordOf('carl@alpha.test')), true);
    assert.equal(await imapLogin('info@zeta.test', passwordOf('dora@beta.test')), true);
  });

  test('[known limitation] F11 substring bug: info@beta.test (→ ida) takes FRIDA\'s hash and opens IDA\'s Maildir', async () => {
    assert.equal(await doveadmAuth('info@beta.test', passwordOf('ida@beta.test')), 77);
    const r = await run(['doveadm', 'auth', 'login', 'info@beta.test', passwordOf('frida@beta.test')]);
    const out = r.stdout.toString() + r.stderr.toString();
    assert.match(out, /auth succeeded/);
    assert.match(out, /home=\/var\/mail\/beta\.test\/ida\/home/);
    assert.equal(await imapLogin('info@beta.test', passwordOf('frida@beta.test')), true, 'real IMAP login with frida\'s password');
  });

  test('F11 a mailbox that is also an alias has two userdb lines; the account line wins', async () => {
    const userdb = await mailserverFile('/etc/dovecot/userdb');
    assert.equal(userdb.split('\n').filter((l) => l.startsWith('frida@beta.test:')).length, 2);
    assert.equal(await doveadmAuth('frida@beta.test', passwordOf('frida@beta.test')), 0);
    assert.equal(await doveadmAuth('frida@beta.test', passwordOf('gert@beta.test')), 77);
  });
});

/* ------------------------------------------------------------------ F12 removed account line */

test('F12 a removed account line: login refused, RCPT 550, Maildir kept; restored line logs in again', async () => {
  const address = 'gina@gamma.test';
  const backup = await readText(MS.accounts);
  const seedMail = await tag('f12 before');
  assert.equal((await deliver('probe@outside.test', address, seedMail)).accepted, true);
  await waitForMail(address, (m) => m.subject === seedMail);
  try {
    await removeLines(MS.accounts, (l) => l.startsWith(`${address}|`));
    await waitUntilApplied(MS.accounts);
    assert.equal(await doveadmAuth(address, passwordOf(address)), 77);
    assert.equal(await imapLogin(address, passwordOf(address)), false);
    const r = await deliver('probe@outside.test', address, await tag('f12 during'));
    assert.equal(r.accepted, false);
    assert.match(r.reply, /^550 5\.1\.1 .*User unknown in virtual mailbox table/m);
    assert.ok((await readMailbox(address)).some((m) => m.subject === seedMail), 'Maildir content gone');
  } finally {
    await writeInPlace(MS.accounts, backup);
    await waitUntilApplied(MS.accounts);
  }
  assert.equal(await imapLogin(address, passwordOf(address)), true);
});

/* ------------------------------------------------------------------ F13 quota */

describe('F13 quota output', () => {
  test('F13 `doveadm -f tab quota get -A`: header, two rows per userdb entry, "-" without limit, alias dummies included', async () => {
    const out = await must(['doveadm', '-f', 'tab', 'quota', 'get', '-A']);
    const lines = out.trimEnd().split('\n');
    assert.equal(lines[0], 'Username\tQuota name\tType\tValue\tLimit\t%');
    const carl = lines.filter((l) => l.startsWith('carl@alpha.test\t'));
    assert.equal(carl.length, 2);
    assert.match(carl[0] ?? '', /^carl@alpha\.test\tuser\tSTORAGE\t\d+\t-\t0$/);
    assert.match(carl[1] ?? '', /^carl@alpha\.test\tuser\tMESSAGE\t\d+\t-\t0$/);
    const users = new Set(lines.slice(1).map((l) => l.split('\t')[0]));
    for (const alias of ['team@alpha.test', 'info@beta.test', 'info@zeta.test', 'sales@beta.test']) assert.ok(users.has(alias), `${alias} missing`);
    assert.equal(lines.filter((l) => l.startsWith('frida@beta.test\t')).length, 4, 'frida listed twice (two userdb lines)');
  });

  test('F13 with a quota: Limit in KiB; `setup quota set/del` write dovecot-quotas.cf', async () => {
    try {
      assert.equal((await setup(['quota', 'set', 'carl@alpha.test', '10M'])).exitCode, 0);
      assert.equal(await mailserverFile(MS.quotas), 'carl@alpha.test:10M\n');
      await waitUntilApplied(MS.quotas);
      const out = await must(['doveadm', '-f', 'tab', 'quota', 'get', '-u', 'carl@alpha.test']);
      assert.match(out, /^Quota name\tType\tValue\tLimit\t%\nuser\tSTORAGE\t\d+\t10240\t\d+\nuser\tMESSAGE\t\d+\t-\t0\n?$/);
    } finally {
      await setup(['quota', 'del', 'carl@alpha.test']);
      await waitUntilApplied(MS.quotas);
    }
    assert.equal(await mailserverFile(MS.quotas), '');
  });
});

/* ------------------------------------------------------------------ F7 DKIM */

describe('F7 DKIM', () => {
  test('F7 a message submitted by a domain with a key carries DKIM-Signature d=<domain>; s=mail', async () => {
    const subject = await tag('f7 signed');
    const r = await submit('carl@alpha.test', passwordOf('carl@alpha.test'), 'dana@alpha.test', subject);
    assert.equal(r.accepted, true, r.reply);
    const m = await waitForMail('dana@alpha.test', (x) => x.subject === subject);
    const sigs = headerValues(m.headers, 'DKIM-Signature');
    assert.equal(sigs.length, 1);
    assert.match(sigs[0] ?? '', /\bd=alpha\.test;/);
    assert.match(sigs[0] ?? '', /\bs=mail;/);
    assert.match(sigs[0] ?? '', /\ba=rsa-sha256;/);
  });

  test('F7 a domain without a table entry (lambda.test) is not signed', async () => {
    const subject = await tag('f7 unsigned');
    const r = await submit('lars@lambda.test', passwordOf('lars@lambda.test'), 'dana@alpha.test', subject);
    assert.equal(r.accepted, true, r.reply);
    const m = await waitForMail('dana@alpha.test', (x) => x.subject === subject);
    assert.deepEqual(headerValues(m.headers, 'DKIM-Signature'), []);
  });

  test('F7 key files: config volume root:root 600; /etc/opendkim copy opendkim:opendkim, keys 700', async () => {
    assert.equal((await must(['stat', '-c', '%U:%G %a', `${MS.dkimKeys}/alpha.test/mail.private`])).trim(), 'root:root 600');
    assert.equal((await must(['stat', '-c', '%U:%G %a', '/etc/opendkim/keys/alpha.test/mail.private'])).trim(), 'opendkim:opendkim 700');
    assert.equal((await must(['stat', '-c', '%U:%G %a', '/etc/opendkim/keys/alpha.test'])).trim(), 'opendkim:opendkim 700');
  });

  test('F7 a new key: `setup config dkim` + restart opendkim is NOT enough; copying into /etc/opendkim is', async () => {
    const domain = `${freshLocal('dk')}.test`;
    const send = async (subject: string) => {
      const msg = `From: <probe@${domain}>\r\nTo: <dana@alpha.test>\r\nSubject: ${subject}\r\nMessage-ID: <${subject.replace(/\s/g, '-')}@${domain}>\r\n\r\nbody\r\n`;
      await must(['sendmail', '-f', `probe@${domain}`, 'dana@alpha.test'], { stdin: msg });
      return headerValues((await waitForMail('dana@alpha.test', (x) => x.subject === subject)).headers, 'DKIM-Signature');
    };
    try {
      assert.deepEqual(await send(await tag('f7 k1')), []);
      const g = await setup(['config', 'dkim', 'keysize', '2048', 'selector', 'mail', 'domain', domain]);
      assert.equal(g.exitCode, 0);
      assert.ok((await readText(MS.keyTable)).includes(`mail._domainkey.${domain} ${domain}:mail:/etc/opendkim/keys/${domain}/mail.private`));
      assert.equal((await readText('/etc/opendkim/KeyTable')).includes(domain), false);
      await must(['supervisorctl', 'restart', 'opendkim']);
      assert.deepEqual(await send(await tag('f7 k2')), [], 'signed although /etc/opendkim was not updated');
      await must(['sh', '-c', 'cp -a /tmp/docker-mailserver/opendkim/* /etc/opendkim/ && chown -R opendkim:opendkim /etc/opendkim/ && chmod -R 0700 /etc/opendkim/keys/']);
      await must(['supervisorctl', 'restart', 'opendkim']);
      const sigs = await send(await tag('f7 k3'));
      assert.equal(sigs.length, 1);
      assert.match(sigs[0] ?? '', new RegExp(`\\bd=${domain.replace(/\./g, '\\.')};`));
    } finally {
      for (const base of ['/tmp/docker-mailserver/opendkim', '/etc/opendkim']) {
        for (const f of ['KeyTable', 'SigningTable']) await removeLines(`${base}/${f}`, (l) => l.includes(domain));
        await run(['rm', '-rf', `${base}/keys/${domain}`]);
      }
      await must(['supervisorctl', 'restart', 'opendkim']);
    }
  });
});

/* ------------------------------------------------------------------ F8 fail2ban (real) and F6 restart */

describe('F8 fail2ban: real bans from real failed logins (no substitute)', () => {
  const BAD = ENV.badclientIp;
  after(async () => {
    await run(['setup', 'fail2ban', 'unban', BAD]);
  });

  test('F8 the seeded fail2ban-jail.cf [DEFAULT] ignoreip is active in all three jails', async () => {
    assert.deepEqual((await f2b(['status'])).match(/Jail list:\s*(.*)/)?.[1]?.split(/,\s*/).sort(), ['custom', 'dovecot', 'postfix']);
    for (const jail of ['custom', 'dovecot', 'postfix']) {
      assert.deepEqual((await ignoreList(jail)).sort(), ['10.231.77.10', '10.231.77.11', '127.0.0.0/8'].sort(), jail);
    }
  });

  test('F8 three failed IMAP logins (2 matches each) ban the client; nft drops it; the DB row has 6 matches', async (t) => {
    const results = await badclient('imap', 'dana@alpha.test', 'Wrong-password-0000', 3);
    assert.deepEqual(results, ['fail', 'fail', 'fail']);
    const t0 = Date.now();
    while (!(await bannedIn('dovecot')).includes(BAD)) {
      assert.ok(Date.now() - t0 < 20_000, 'no ban within 20 s');
      await sleep(500);
    }
    const nft = await must(['nft', 'list', 'set', 'inet', 'f2b-table', 'addr-set-dovecot']);
    assert.match(nft, new RegExp(`elements = \\{ ${BAD.replace(/\./g, '\\.')} \\}`));
    const [afterBan] = await badclient('imap', 'dana@alpha.test', passwordOf('dana@alpha.test'), 1);
    assert.match(afterBan ?? '', /^error:.*timed out/, 'banned client still reached the server');
    const rows = JSON.parse(await must(['python3', '-c', READ_BANS, MS.fail2banDb, BAD])) as Array<{
      jail: string; type: string; keys: string[]; failures: number; matches: Array<string | string[]>;
    }>;
    const row = rows.find((r) => r.jail === 'dovecot');
    assert.ok(row, 'no ban row');
    assert.equal(row.type, 'blob');
    assert.deepEqual(row.keys, ['failures', 'ip4', 'matches']);
    assert.equal(row.matches.length, 6);
    // Each match is EITHER a 3-element list ["", "<ts>", " <rest>"] OR a plain string (both seen,
    // docs/dms-notes.md F8); fail2ban's own FailTicket.getMatches() joins lists the same way.
    const shapes = row.matches.map((m) => (typeof m === 'string' ? 'string' : `list${m.length}`));
    t.diagnostic(`F8 match shapes: ${shapes.join(',')}`);
    const joined = row.matches.map((m) => (typeof m === 'string' ? m : m.join('')));
    for (const m of row.matches) assert.ok(typeof m === 'string' || (Array.isArray(m) && m.length === 3 && m.every((x) => typeof x === 'string')));
    for (const line of joined) assert.match(line, new RegExp(`dovecot: .*${BAD.replace(/\./g, '\\.')}`));
    assert.equal(joined.filter((l) => /Password mismatch/.test(l)).length, 3);
    assert.equal(joined.filter((l) => /imap-login: Login aborted.*auth_failed/.test(l)).length, 3);
  });

  test('F8 `setup fail2ban unban` lifts the ban; the right password logs in again', async () => {
    const r = await setup(['fail2ban', 'unban', BAD]);
    assert.equal(r.exitCode, 0);
    assert.match(r.stdout.toString(), /Unbanned IP from dovecot: 1/);
    assert.deepEqual(await badclient('imap', 'dana@alpha.test', passwordOf('dana@alpha.test'), 1), ['ok']);
  });

  test('F8 a failed SMTP AUTH counts once in postfix AND once in dovecot', async () => {
    const status = async (jail: string) => Number(/Total failed:\s*(\d+)/.exec(await f2b(['status', jail]))?.[1] ?? NaN);
    const p0 = await status('postfix');
    const d0 = await status('dovecot');
    assert.deepEqual(await badclient('smtp', 'dana@alpha.test', 'Wrong-password-0000', 1), ['fail']);
    await sleep(3000);
    assert.equal((await status('postfix')) - p0, 1);
    assert.equal((await status('dovecot')) - d0, 1);
  });

  test('F8 the failed-login log line carries 6 hex chars of the SHA1 of the attempted password', async () => {
    const log = await mailserverFile(MS.mailLog);
    assert.match(log, new RegExp(`auth\\(dana@alpha\\.test,${BAD.replace(/\./g, '\\.')},sasl:plain\\).*Password mismatch \\(SHA1 of given password: [0-9a-f]{6}\\)`));
  });

  test('F8 reload applies jail.d/user-jail.local, keeps bans, drops runtime addignoreip; [DEFAULT] without loopback removes loopback', async () => {
    const original = await readText('/etc/fail2ban/jail.d/user-jail.local');
    await f2b(['set', 'custom', 'banip', '203.0.113.50']);
    await f2b(['set', 'dovecot', 'addignoreip', '192.0.2.77']);
    assert.ok((await ignoreList('dovecot')).includes('192.0.2.77'));
    try {
      await writeInPlace('/etc/fail2ban/jail.d/user-jail.local', '[DEFAULT]\nignoreip = 10.231.77.10 10.231.77.11 198.51.100.5\n');
      await f2b(['reload']);
      const list = await ignoreList('dovecot');
      assert.ok(list.includes('198.51.100.5'));
      assert.equal(list.includes('192.0.2.77'), false, 'runtime entry survived reload');
      assert.equal(list.includes('127.0.0.0/8'), false, 'loopback kept although the line omits it');
      assert.ok((await bannedIn('custom')).includes('203.0.113.50'), 'ban lost on reload');
    } finally {
      await writeInPlace('/etc/fail2ban/jail.d/user-jail.local', original);
      await f2b(['reload']);
      await f2b(['set', 'custom', 'unbanip', '203.0.113.50']);
    }
    assert.deepEqual((await ignoreList('dovecot')).sort(), ['10.231.77.10', '10.231.77.11', '127.0.0.0/8'].sort());
  });

  test('F6/F8 docker restart: setup skipped, changed fail2ban-jail.cf NOT applied, runtime addignoreip lost, bans kept', async (t) => {
    const original = await readText(MS.fail2banJail);
    await f2b(['set', 'custom', 'banip', '203.0.113.51']);
    await f2b(['set', 'dovecot', 'addignoreip', '192.0.2.78']);
    await writeInPlace(MS.fail2banJail, '[DEFAULT]\nignoreip = 127.0.0.1/8 10.231.77.10 10.231.77.11 198.51.100.6\n');
    const t0 = Date.now();
    try {
      await restartMailserver();
      t.diagnostic(`restart until ready: ${Date.now() - t0} ms`);
      const startLog = await logs(ENV.mailserverContainer, { since: Math.floor(t0 / 1000) - 1 });
      assert.match(startLog, /Container was restarted\. Skipping most setup routines\./);
      const list = await ignoreList('dovecot');
      assert.equal(list.includes('198.51.100.6'), false, 'changed config file applied by a restart');
      assert.equal(list.includes('192.0.2.78'), false, 'runtime entry survived the restart');
      assert.ok((await bannedIn('custom')).includes('203.0.113.51'), 'ban lost on restart');
    } finally {
      await writeInPlace(MS.fail2banJail, original);
      await f2b(['set', 'custom', 'unbanip', '203.0.113.51']).catch(() => '');
    }
  });
});
