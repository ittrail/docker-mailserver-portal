import test from 'node:test';
import assert from 'node:assert/strict';
import type { BanJail, BanPage, Fail2banSettings, Fail2banThresholds, IgnoreList } from '@mailadmin/contract';
import { TaskError } from '../../src/http/errors.js';
import { PATHS, RUNTIME } from '../../src/mailserver/paths.js';
import { CONTAINER, admin, engine, integration, sleep, waitHealthy, type Integration } from './helpers.js';

const i = integration();
const BASE = `203.0.113.${100 + Math.floor(Math.random() * 100)}`;
const ip = (n: number) => BASE.replace(/\d+$/, (x) => String(Number(x) + n));

/** Failed SMTP logins from `addr`, written to the log fail2ban watches (the image's postfix filter). */
const INJECT = 'for n in 1 2 3 4 5 6 7; do printf "%s mail postfix/smtpd[4242]: warning: unknown[%s]: SASL LOGIN authentication failed: UGFzc3dvcmQ6, sasl_username=Probe%s@Alpha.test\\n" "$(date -u +%Y-%m-%dT%H:%M:%S.000000+00:00)" "$1" "$n" >> /var/log/mail/mail.log; done';

/**
 * Six failed SMTP logins each from 198.51.100.1–200 and 2001:db8:f2b::1–c8 (400 addresses),
 * in one write: a ban list of the size a busy server has, with matches in every database row.
 */
const LOAD = 'ts=$(date -u +%Y-%m-%dT%H:%M:%S.000000+00:00); n=1; while [ $n -le 200 ]; do for a in "198.51.100.$n" "2001:db8:f2b::$(printf %x $n)"; do for k in 1 2 3 4 5 6; do printf "%s mail postfix/smtpd[4242]: warning: unknown[%s]: SASL LOGIN authentication failed: UGFzc3dvcmQ6, sasl_username=load%s@alpha.test\\n" "$ts" "$a" "$k"; done; done; n=$((n+1)); done >> /var/log/mail/mail.log';
const LOAD_ADDRS = Array.from({ length: 200 }, (_, k) => [`198.51.100.${k + 1}`, `2001:db8:f2b::${(k + 1).toString(16)}`]).flat();

async function waitBanned(it: Integration, addr: string): Promise<void> {
  for (let n = 0; n < 30; n++) {
    if ((await it.sh(['fail2ban-client', 'banned', addr])).stdout.includes('postfix')) return;
    await sleep(1000);
  }
  throw new Error(`${addr} was not banned`);
}

async function ban(it: Integration, addr: string): Promise<void> {
  await it.sh(['sh', '-c', INJECT, 'sh', addr]);
  await waitBanned(it, addr);
}

/** The ban time of a ban as fail2ban's database holds it (read-only). */
async function dbBanTime(it: Integration, addr: string): Promise<number | null> {
  const py = "import sqlite3,sys;c=sqlite3.connect('file:/var/lib/fail2ban/fail2ban.sqlite3?mode=ro',uri=True);r=c.execute('select bantime from bips where ip=? and jail=?',(sys.argv[1],'postfix')).fetchone();print(r[0] if r else '')";
  const out = (await it.sh(['python3', '-c', py, addr])).stdout.trim();
  return out === '' ? null : Number(out);
}

/**
 * Restarts fail2ban alone, the way supervisord does after a crash: it reads the jail files
 * again and restores the current bans from its database. Test code only; the worker never does it.
 */
async function restartFail2ban(it: Integration): Promise<void> {
  const r = await it.sh(['supervisorctl', 'restart', 'fail2ban']);
  assert.match(r.stdout, /fail2ban: started/, r.stdout + r.stderr);
  for (let n = 0; n < 60; n++) {
    const s = await it.sh(['fail2ban-client', 'status']);
    if (s.exitCode === 0 && /Jail list:\s*custom, dovecot, postfix\s*$/m.test(s.stdout)) return;
    await sleep(1000);
  }
  throw new Error('fail2ban did not come back after the restart');
}

const bannedIn = async (addr: string) => (await i.sh(['fail2ban-client', 'banned', addr])).stdout;

test('fail2ban on the real image', { timeout: 900_000 }, async (t) => {
  await t.test('a banned IP appears with jail, failures, logins and matches', async () => {
    await ban(i, ip(0));
    const page = (await i.run('fail2ban.bans.list', admin, { filter: { ip: ip(0) } })) as BanPage;
    assert.equal(page.total, 1);
    const b = page.items[0]!;
    assert.deepEqual(b.jails.map((j) => j.jail), ['postfix']);
    assert.ok(b.failures >= 6);
    assert.ok(b.logins.includes('probe1@alpha.test'));
    assert.equal(b.matches.length, 5);
    assert.ok(b.jails[0]!.expiresAt! > b.jails[0]!.bannedAt);
    const byDomain = (await i.run('fail2ban.bans.list', admin, { filter: { domain: 'alpha.test', ip: ip(0) } })) as BanPage;
    assert.equal(byDomain.total, 1);
  });

  await t.test('unban once: gone, not ignored', async () => {
    assert.deepEqual(await i.run('fail2ban.unban', admin, { ip: ip(0), mode: 'once' }), { unbannedFrom: ['postfix'] });
    assert.match(await bannedIn(ip(0)), /\[\[\]\]/);
    const list = (await i.run('fail2ban.ignores.list', admin)) as IgnoreList;
    assert.ok(!list.runtime.some((r) => r.ip === ip(0)));
  });

  await t.test('until_restart: ignored, so new failures do not ban again', async () => {
    await ban(i, ip(1));
    assert.deepEqual(await i.run('fail2ban.unban', admin, { ip: ip(1), mode: 'until_restart' }), { unbannedFrom: ['postfix'] });
    await i.sh(['sh', '-c', INJECT, 'sh', ip(1)]);
    await sleep(5000);
    assert.match(await bannedIn(ip(1)), /\[\[\]\]/);
    const list = (await i.run('fail2ban.ignores.list', admin)) as IgnoreList;
    assert.deepEqual(list.runtime.find((r) => r.ip === ip(1))?.jails, ['custom', 'dovecot', 'postfix']);
  });

  await t.test('permanent: written to fail2ban-jail.cf and survives a container restart', async () => {
    assert.deepEqual(await i.run('fail2ban.unban', admin, { ip: ip(2), mode: 'permanent' }), { unbannedFrom: [] });
    assert.match((await i.cat(PATHS.fail2banUserConfig))!, new RegExp(`^ignoreip = 127\\.0\\.0\\.1/8 .*${ip(2).replace(/\./g, '\\.')}`, 'm'));
    const r = await engine('POST', `/containers/${CONTAINER}/restart?t=30`);
    assert.equal(r.status, 204, r.body);
    await waitHealthy();
    let list: IgnoreList | null = null;
    for (let n = 0; n < 60; n++) {
      list = (await i.run('fail2ban.ignores.list', admin).catch(() => null)) as IgnoreList | null;
      if (list && list.runtime.some((x) => x.ip === ip(2))) break;
      await sleep(2000);
    }
    assert.ok(list!.permanent.includes(ip(2)));
    assert.deepEqual(list!.runtime.find((x) => x.ip === ip(2))?.jails, ['custom', 'dovecot', 'postfix']);
    assert.ok(!list!.runtime.some((x) => x.ip === ip(1)), 'the until_restart exception is gone');
  });

  await t.test('ignore.remove permanent: gone from the file and the runtime list', async () => {
    await i.run('fail2ban.ignore.remove', admin, { ip: ip(2), scope: 'permanent' });
    const list = (await i.run('fail2ban.ignores.list', admin)) as IgnoreList;
    assert.ok(!list.permanent.includes(ip(2)));
    assert.ok(!list.runtime.some((x) => x.ip === ip(2)));
    assert.match((await i.cat(PATHS.fail2banUserConfig))!, /^ignoreip = 127\.0\.0\.1\/8\s*$/m);
  });

  const IMAGE: Fail2banThresholds = { maxRetry: 6, findTimeSeconds: 604800, banTimeSeconds: 604800 };
  const T: Fail2banThresholds = { maxRetry: 10, findTimeSeconds: 3600, banTimeSeconds: 7200 };
  const withTime = async (jail: string, addr: string) =>
    (await i.sh(['fail2ban-client', 'get', jail, 'banip', '--with-time'])).stdout.split('\n').find((l) => l.startsWith(addr + ' ') || l.startsWith(addr + '\t'));
  /** The postfix entry of `addr` as fail2ban.bans.list shows it. */
  const listed = async (addr: string): Promise<BanJail> => {
    const page = (await i.run('fail2ban.bans.list', admin, { filter: { ip: addr } })) as BanPage;
    return page.items.find((b) => b.ip === addr)!.jails.find((j) => j.jail === 'postfix')!;
  };
  /** Seconds from the start of a listed ban to its end. */
  const span = (j: BanJail) => (Date.parse(j.expiresAt!) - Date.parse(j.bannedAt)) / 1000;
  // The test's own fail2ban restarts run through a shell of their own, so i.argvs shows only
  // what the worker and the checks ran.
  const ops = integration();

  await t.test('thresholds: get on the image', async () => {
    const s = (await i.run('fail2ban.settings.get', admin)) as Fail2banSettings;
    assert.deepEqual(s.image, IMAGE);
    assert.deepEqual(s.common, IMAGE);
    assert.equal(s.customized, false);
    assert.deepEqual(s.jails, [
      { jail: 'custom', maxRetry: 6, findTimeSeconds: 604800, banTimeSeconds: 15552000, own: ['banTime'], inSync: true },
      { jail: 'dovecot', ...IMAGE, own: [], inSync: true },
      { jail: 'postfix', ...IMAGE, own: [], inSync: true },
    ]);
  });

  await t.test('thresholds: set 10 / 3600 / 7200; custom keeps 180 days; a ban made before the change stays banned and its end follows the new ban time, in fail2ban and in fail2ban.bans.list; a restored ban keeps its end; an exception stays; reset', async () => {
    const fileBefore = (await i.cat(PATHS.fail2banUserConfig))!;
    const copyBefore = await i.cat(RUNTIME.fail2banUserJail);
    assert.ok(fileBefore.startsWith('[DEFAULT]\n'), fileBefore);
    // ip(5) is banned before a fail2ban restart, so fail2ban restores it from its database;
    // ip(3) is banned after it, in the running fail2ban.
    await ops.sh(['fail2ban-client', 'set', 'postfix', 'banip', ip(5)]);
    await restartFail2ban(ops);
    await waitBanned(i, ip(5));
    await ban(i, ip(3));
    const banBefore = await withTime('postfix', ip(3));
    assert.match(banBefore ?? '', /\+ 604800 =/);
    assert.match((await withTime('postfix', ip(5))) ?? '', /\+ 604800 = /);
    const before3 = await listed(ip(3));
    const before5 = await listed(ip(5));
    assert.equal(span(before3), 604800);
    assert.equal(span(before5), 604800);
    await i.run('fail2ban.unban', admin, { ip: ip(4), mode: 'until_restart' });

    const s = (await i.run('fail2ban.settings.set', admin, { ...T })) as Fail2banSettings;
    assert.deepEqual(s.common, T);
    assert.deepEqual(s.image, IMAGE);
    assert.equal(s.customized, true);
    assert.deepEqual(s.jails, [
      { jail: 'custom', maxRetry: 10, findTimeSeconds: 3600, banTimeSeconds: 15552000, own: ['banTime'], inSync: true },
      { jail: 'dovecot', ...T, own: [], inSync: true },
      { jail: 'postfix', ...T, own: [], inSync: true },
    ]);
    // What fail2ban itself says, and what the files say: three lines more, nothing else.
    assert.equal((await i.sh(['fail2ban-client', 'get', 'dovecot', 'bantime'])).stdout.trim(), '7200');
    assert.equal((await i.sh(['fail2ban-client', 'get', 'postfix', 'maxretry'])).stdout.trim(), '10');
    assert.equal((await i.sh(['fail2ban-client', 'get', 'custom', 'bantime'])).stdout.trim(), '15552000');
    const file = (await i.cat(PATHS.fail2banUserConfig))!;
    assert.equal(file, '[DEFAULT]\nmaxretry = 10\nfindtime = 3600\nbantime = 7200\n' + fileBefore.slice('[DEFAULT]\n'.length));
    assert.equal(await i.cat(RUNTIME.fail2banUserJail), file);
    // Decision on request 4: a ban made since fail2ban started carries no ban time of its own
    // and ends by the one in force now, in fail2ban and in bans.list. Its database row keeps
    // the old value, so bans.list takes the end from fail2ban. A restored ban keeps its end.
    assert.match((await withTime('postfix', ip(3))) ?? '', /\+ 7200 = /);
    const after3 = await listed(ip(3));
    assert.equal(after3.bannedAt, before3.bannedAt);
    assert.equal(span(after3), 7200);
    assert.equal(await dbBanTime(i, ip(3)), 604800);
    assert.match((await withTime('postfix', ip(5))) ?? '', /\+ 604800 = /);
    assert.deepEqual(await listed(ip(5)), before5);
    for (const a of [ip(3), ip(5)]) assert.match(await bannedIn(a), /postfix/, `${a} is still banned`);
    const ignores = (await i.run('fail2ban.ignores.list', admin)) as IgnoreList;
    assert.deepEqual(ignores.runtime.find((r) => r.ip === ip(4))?.jails, ['custom', 'dovecot', 'postfix']);
    assert.deepEqual(await i.run('fail2ban.settings.get', admin), s);
    assert.ok(!i.argvs.some((a) => (a[0] === 'fail2ban-client' && ['reload', 'restart', 'stop', 'start'].includes(a[1]!)) || a[0] === 'supervisorctl'));

    // A read-only worker refuses set and reset, and still reads.
    const ro = integration({ WORKER_READ_ONLY: 'true' });
    const readOnly = (e: unknown) => e instanceof TaskError && e.code === 'READ_ONLY';
    await assert.rejects(ro.run('fail2ban.settings.set', admin, { ...IMAGE }), readOnly);
    await assert.rejects(ro.run('fail2ban.settings.reset', admin), readOnly);
    assert.equal(ro.argvs.length, 0);
    assert.deepEqual(await ro.run('fail2ban.settings.get', admin), s);

    const r = (await i.run('fail2ban.settings.reset', admin)) as Fail2banSettings;
    assert.deepEqual(r.common, IMAGE);
    assert.equal(r.customized, false);
    assert.deepEqual(r.jails, [
      { jail: 'custom', maxRetry: 6, findTimeSeconds: 604800, banTimeSeconds: 15552000, own: ['banTime'], inSync: true },
      { jail: 'dovecot', ...IMAGE, own: [], inSync: true },
      { jail: 'postfix', ...IMAGE, own: [], inSync: true },
    ]);
    assert.equal(await i.cat(PATHS.fail2banUserConfig), fileBefore);
    assert.equal(await i.cat(RUNTIME.fail2banUserJail), copyBefore);
    assert.equal(await withTime('postfix', ip(3)), banBefore);
    assert.deepEqual(await listed(ip(3)), before3);
    assert.deepEqual(await listed(ip(5)), before5);
    await i.run('fail2ban.ignore.remove', admin, { ip: ip(4), scope: 'runtime' });
  });

  await t.test('thresholds: a fail2ban restart reads the jail files again: the worker\'s values stay, a value set only at run time and an until_restart exception are gone; restored bans end by the shorter of their own and the ban time in force at the restart', async () => {
    const s = (await i.run('fail2ban.settings.set', admin, { ...T })) as Fail2banSettings;
    // By hand, at run time only, as the drift case: settings.get reports it.
    assert.equal((await ops.sh(['fail2ban-client', 'set', 'dovecot', 'maxretry', '9'])).exitCode, 0);
    const drift = (await i.run('fail2ban.settings.get', admin)) as Fail2banSettings;
    assert.deepEqual(drift.jails.find((j) => j.jail === 'dovecot'), { jail: 'dovecot', ...T, maxRetry: 9, own: [], inSync: false });
    await i.run('fail2ban.unban', admin, { ip: ip(6), mode: 'until_restart' });

    await restartFail2ban(ops);
    for (const a of [ip(3), ip(5)]) await waitBanned(i, a);
    assert.deepEqual(await i.run('fail2ban.settings.get', admin), s);
    assert.equal((await i.sh(['fail2ban-client', 'get', 'dovecot', 'maxretry'])).stdout.trim(), '10');
    const ignores = (await i.run('fail2ban.ignores.list', admin)) as IgnoreList;
    assert.ok(!ignores.runtime.some((r) => r.ip === ip(6)), 'the until_restart exception is gone');
    // fail2ban's getCurrentBans gives a restored ban min(its own ban time, the jail's) and
    // fixes it on the ban; the database row keeps 604800. A later change does not move it.
    for (const a of [ip(3), ip(5)]) {
      assert.match((await withTime('postfix', a)) ?? '', /\+ 7200 = /);
      assert.equal(span(await listed(a)), 7200);
      assert.equal(await dbBanTime(i, a), 604800);
    }
    await i.run('fail2ban.settings.reset', admin);
    assert.equal((await i.sh(['fail2ban-client', 'get', 'postfix', 'bantime'])).stdout.trim(), '604800');
    for (const a of [ip(3), ip(5)]) {
      assert.match((await withTime('postfix', a)) ?? '', /\+ 7200 = /);
      assert.equal(span(await listed(a)), 7200);
    }
    assert.equal((await ops.sh(['fail2ban-client', 'unban', ip(3), ip(5)])).exitCode, 0);
  });

  await t.test('bans.list with a few hundred bans (a busy server has several hundred): one script run, timed', async () => {
    await ops.sh(['sh', '-c', LOAD]);
    const loaded = async () => {
      const lines = (await ops.sh(['fail2ban-client', 'get', 'postfix', 'banip', '--with-time'])).stdout.split('\n');
      const inJail = new Set(lines.map((l) => l.split(/\s/)[0]));
      return LOAD_ADDRS.filter((a) => inJail.has(a)).length;
    };
    let banned = 0;
    for (let n = 0; n < 120 && banned < LOAD_ADDRS.length; n++) {
      banned = await loaded();
      if (banned < LOAD_ADDRS.length) await sleep(1000);
    }
    assert.equal(banned, LOAD_ADDRS.length);
    // 100 of them in the other two jails as well, so three jails answer `--with-time`.
    const both = LOAD_ADDRS.filter((a) => a.startsWith('198.51.100.')).slice(0, 100);
    for (const jail of ['dovecot', 'custom']) assert.equal((await ops.sh(['fail2ban-client', 'set', jail, 'banip', ...both])).exitCode, 0);

    const runs: number[] = [];
    let page!: BanPage;
    // An empty cache each time, so every call reads fail2ban (i's cache may still hold the
    // list from before the load: the test's own fail2ban-client calls are no worker writes).
    let fresh!: Integration;
    for (let n = 0; n < 3; n++) {
      fresh = integration();
      const started = performance.now();
      page = (await fresh.run('fail2ban.bans.list', admin)) as BanPage;
      runs.push(Math.round(performance.now() - started));
      assert.equal(fresh.argvs.length, 1, 'one exec per list request');
    }
    assert.ok(page.total >= LOAD_ADDRS.length, String(page.total));
    assert.equal(page.items.length, 50);
    const v4 = (await fresh.run('fail2ban.bans.list', admin, { filter: { ip: '198.51.100.' }, pageSize: 200 })) as BanPage;
    const v6 = (await fresh.run('fail2ban.bans.list', admin, { filter: { ip: '2001:db8:f2b:' } })) as BanPage;
    assert.equal(fresh.argvs.length, 1, 'filters and pages come from the cached list');
    assert.equal(v4.total, 200);
    assert.equal(v6.total, 200);
    const one = v4.items.find((b) => b.ip === '198.51.100.1')!;
    assert.deepEqual(one.jails.map((j) => j.jail), ['custom', 'dovecot', 'postfix']);
    assert.ok(one.jails.every((j) => span(j) === 604800 || (j.jail === 'custom' && span(j) === 15552000)), JSON.stringify(one.jails));
    assert.ok(one.logins.includes('load1@alpha.test'));
    console.log(`# bans.list: ${page.total} addresses, ${LOAD_ADDRS.length + 2 * both.length}+ rows in 3 jails: ${runs.join(' / ')} ms per uncached call`);
    assert.ok(Math.max(...runs) < 10_000, `bans.list took ${Math.max(...runs)} ms`);

    assert.equal((await ops.sh(['fail2ban-client', 'unban', ...LOAD_ADDRS])).exitCode, 0);
    const left = (await integration().run('fail2ban.bans.list', admin, { filter: { ip: '198.51.100.' } })) as BanPage;
    assert.equal(left.total, 0);
  });
});
