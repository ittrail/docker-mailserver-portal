/**
 * Worker contract: fail2ban.bans.list, fail2ban.ignores.list, fail2ban.unban,
 * fail2ban.ignore.remove, and since contract 1.2.0 fail2ban.settings.get|set|reset (the
 * three thresholds). Bans come from REAL failed logins of `badclient` (10.231.77.66) and
 * from `fail2ban-client set <jail> banip` (documented substitute: paging, and a ban that
 * fail2ban restores from its database).
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type { BanJail, Fail2banSettings, Fail2banThresholds, JailThresholds } from '@mailadmin/contract';
import { ENV } from '../lib/env.js';
import { passwordOf } from '../lib/fixtures.js';
import { inspect } from '../lib/docker.js';
import { must, readText, recreateMailserver, restartFail2ban, restartMailserver, run, waitFail2ban } from '../lib/mailserver.js';
import { annaAlphaBeta, assertFinalNewline, callWorker, err, ok, serverAdmin, system } from '../lib/worker.js';
import { mailserverFile } from '../lib/probes.js';

const BAD = ENV.badclientIp;

async function badclient(proto: 'imap' | 'smtp', user: string, password: string, count: number): Promise<string[]> {
  const res = await fetch(`${ENV.badclientUrl}/attempt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ proto, user, password, count, timeoutMs: 8000 }),
  });
  return ((await res.json()) as { results: string[] }).results;
}

async function banBadclient(login: string): Promise<void> {
  await badclient('imap', login, 'Wrong-password-0000', 3);
  const t0 = Date.now();
  while (!(await must(['fail2ban-client', 'get', 'dovecot', 'banip'])).includes(BAD)) {
    assert.ok(Date.now() - t0 < 20_000, 'badclient was not banned');
    await new Promise((r) => setTimeout(r, 500));
  }
}

const MANUAL = ['203.0.113.71', '203.0.113.72', '203.0.113.73'];
/** Threshold cases: a ban fail2ban restores from its database, and two run-time exceptions. */
const RESTORED = '203.0.113.74';
const EXCEPTION = '192.0.2.211';
const DRIFT_EXCEPTION = '192.0.2.212';

before(async () => {
  // badclient may still have failures in fail2ban's memory (findtime is 1w): the stack suite's
  // F8 tests leave one, and after the restart that follows, fail2ban can read lines again that
  // it had counted before (docs/dms-notes.md F8). A manual ban takes all of an IP's remembered
  // failures with it; the unban then starts it clean, so the ban below holds only this file's.
  for (const jail of ['dovecot', 'postfix']) await must(['fail2ban-client', 'set', jail, 'banip', BAD]);
  await must(['setup', 'fail2ban', 'unban', BAD]);
  // [substitute] manual bans (no matches) — only to have several rows for paging and the jail filter
  for (const ip of MANUAL) await must(['fail2ban-client', 'set', 'custom', 'banip', ip]);
});

after(async () => {
  await run(['setup', 'fail2ban', 'unban', BAD]);
  for (const ip of MANUAL) await run(['fail2ban-client', 'set', 'custom', 'unbanip', ip]);
  // The threshold cases, should one have failed half-way: their ban, their exceptions, and
  // the configuration as the seed left it (reset removes exactly the three keys).
  await run(['fail2ban-client', 'set', 'postfix', 'unbanip', RESTORED]);
  for (const ip of [EXCEPTION, DRIFT_EXCEPTION]) await callWorker('fail2ban.ignore.remove', serverAdmin, { ip, scope: 'runtime' });
  const s = await callWorker('fail2ban.settings.get', serverAdmin, {});
  if (!s.ok || s.result.customized || s.result.jails.some((j) => !j.inSync)) await callWorker('fail2ban.settings.reset', serverAdmin, {});
});

test('bans.list: a real ban shows jail, failures, the tried login and the matching lines', async () => {
  await banBadclient('kim@beta.test');
  const page = ok(await callWorker('fail2ban.bans.list', serverAdmin, {}));
  const ban = page.items.find((b) => b.ip === BAD);
  assert.ok(ban, 'badclient not listed');
  assert.deepEqual(ban.jails.map((j) => j.jail), ['dovecot']);
  assert.ok(ban.jails[0]?.expiresAt, 'bantime 1w → an expiry');
  assert.equal(ban.failures, 6);
  assert.deepEqual(ban.logins, ['kim@beta.test']);
  assert.ok(ban.matches.length >= 1 && ban.matches.length <= 5);
  for (const m of ban.matches) {
    assert.ok(m.length <= 500);
    assert.match(m, /dovecot: /);
    // contract 1.1.0: the 6 hex characters of the SHA1 of the attempted password (F8) never
    // leave the worker; each match is one line even where the DB stores a list
    assert.equal(/SHA1 of given password: [0-9a-f]/.test(m), false, 'password fingerprint in a ban match');
    assert.equal(m.includes('\n'), false);
  }
  assert.ok(ban.matches.some((m) => m.includes('(SHA1 of given password: removed)')), `no "removed" marker in ${JSON.stringify(ban.matches)}`);
  assert.equal(page.page, 1);
  assert.ok(page.total >= 4);
  // newest first
  const times = page.items.map((b) => Math.max(...b.jails.map((j) => Date.parse(j.bannedAt))));
  assert.deepEqual([...times].sort((a, b) => b - a), times);
});

test('bans.list filters: ip prefix, login, domain, jail; paging', async () => {
  const f = async (filter: object, extra: object = {}) => ok(await callWorker('fail2ban.bans.list', serverAdmin, { filter, ...extra }));
  assert.ok((await f({ ip: '10.231.77.' })).items.some((b) => b.ip === BAD));
  assert.equal((await f({ ip: '10.231.77.' })).items.some((b) => MANUAL.includes(b.ip)), false);
  assert.deepEqual((await f({ login: 'kim@beta.test' })).items.map((b) => b.ip), [BAD]);
  assert.deepEqual((await f({ domain: 'beta.test' })).items.map((b) => b.ip), [BAD]);
  assert.deepEqual((await f({ domain: 'alpha.test' })).items.map((b) => b.ip), []);
  assert.deepEqual((await f({ jail: 'custom' })).items.map((b) => b.ip).sort(), [...MANUAL].sort());
  const p1 = ok(await callWorker('fail2ban.bans.list', serverAdmin, { filter: { jail: 'custom' }, page: 1, pageSize: 2 }));
  const p2 = ok(await callWorker('fail2ban.bans.list', serverAdmin, { filter: { jail: 'custom' }, page: 2, pageSize: 2 }));
  assert.equal(p1.total, 3);
  assert.equal(p1.items.length, 2);
  assert.equal(p2.items.length, 1);
  assert.equal(p1.pageSize, 2);
  assert.equal(new Set([...p1.items, ...p2.items].map((b) => b.ip)).size, 3);
  err(await callWorker('fail2ban.bans.list', serverAdmin, { filter: { ip: '1.2.3.4; id' } }), 'INVALID_INPUT');
  err(await callWorker('fail2ban.bans.list', serverAdmin, { pageSize: 500 }), 'INVALID_INPUT');
  err(await callWorker('fail2ban.bans.list', serverAdmin, { filter: { jail: '../../x' } }), 'INVALID_INPUT');
});

test('unban once: lifted in every jail, the client gets in again, no ignore entry', async () => {
  const r = ok(await callWorker('fail2ban.unban', serverAdmin, { ip: BAD, mode: 'once' }));
  assert.deepEqual(r.unbannedFrom, ['dovecot']);
  assert.deepEqual(await badclient('imap', 'kim@beta.test', passwordOf('kim@beta.test'), 1), ['ok']);
  const ig = ok(await callWorker('fail2ban.ignores.list', serverAdmin, {}));
  assert.equal(ig.runtime.some((e) => e.ip === BAD), false);
  // not banned any more: unban is not an error, unbannedFrom is empty
  assert.deepEqual(ok(await callWorker('fail2ban.unban', serverAdmin, { ip: BAD, mode: 'once' })).unbannedFrom, []);
});

test('unban until_restart: runtime ignore entry in every jail; gone after a mailserver restart', async () => {
  await banBadclient('jan@beta.test');
  const r = ok(await callWorker('fail2ban.unban', serverAdmin, { ip: BAD, mode: 'until_restart' }));
  assert.deepEqual(r.unbannedFrom, ['dovecot']);
  const ig = ok(await callWorker('fail2ban.ignores.list', serverAdmin, {}));
  const entry = ig.runtime.find((e) => e.ip === BAD);
  assert.deepEqual(entry?.jails.sort(), ['custom', 'dovecot', 'postfix']);
  assert.equal(ig.permanent.includes(BAD), false);
  // loopback and the stack's own seeded entries are not "beyond loopback" entries of this worker
  assert.equal(ig.runtime.some((e) => e.ip.startsWith('127.')), false);
  // ignored now: wrong logins do not ban
  await badclient('imap', 'jan@beta.test', 'Wrong-password-0000', 4);
  assert.equal((await must(['fail2ban-client', 'get', 'dovecot', 'banip'])).includes(BAD), false);
  await restartMailserver();
  const after = ok(await callWorker('fail2ban.ignores.list', serverAdmin, {}));
  assert.equal(after.runtime.some((e) => e.ip === BAD), false, 'runtime entry survived the restart');
});

test('unban permanent (a network): listed as permanent, active at runtime, and STILL active after a mailserver restart', async () => {
  const net = '198.51.100.0/24';
  const r = ok(await callWorker('fail2ban.unban', serverAdmin, { ip: net, mode: 'permanent' }));
  assert.deepEqual(r.unbannedFrom, []);
  const ig = ok(await callWorker('fail2ban.ignores.list', serverAdmin, {}));
  assert.ok(ig.permanent.includes(net));
  const jailCf = await mailserverFile('/tmp/docker-mailserver/fail2ban-jail.cf');
  assert.ok(jailCf.includes(net), 'permanent exception not in the config volume (F6: lost on re-create)');
  assertFinalNewline('fail2ban-jail.cf', jailCf);
  const has = async () => (await must(['fail2ban-client', 'get', 'dovecot', 'ignoreip'])).includes(net);
  assert.equal(await has(), true, 'not active at runtime');
  // loopback still ignored (F8: a [DEFAULT] ignoreip line without it would drop it)
  assert.ok((await must(['fail2ban-client', 'get', 'dovecot', 'ignoreip'])).includes('127.0.0.'));
  await restartMailserver();
  assert.equal(await has(), true, 'permanent exception lost on a mailserver restart (docs/dms-notes.md F6/F8)');
  assert.ok(ok(await callWorker('fail2ban.ignores.list', serverAdmin, {})).permanent.includes(net));

  ok(await callWorker('fail2ban.ignore.remove', serverAdmin, { ip: net, scope: 'permanent' }));
  assert.equal(ok(await callWorker('fail2ban.ignores.list', serverAdmin, {})).permanent.includes(net), false);
  assert.equal(await has(), false, 'removed permanent exception still active at runtime');
  err(await callWorker('fail2ban.ignore.remove', serverAdmin, { ip: net, scope: 'permanent' }), 'NOT_FOUND');
});

test('ignore.remove runtime; errors and scope', async () => {
  ok(await callWorker('fail2ban.unban', serverAdmin, { ip: '192.0.2.201', mode: 'until_restart' }));
  ok(await callWorker('fail2ban.ignore.remove', serverAdmin, { ip: '192.0.2.201', scope: 'runtime' }));
  assert.equal(ok(await callWorker('fail2ban.ignores.list', serverAdmin, {})).runtime.some((e) => e.ip === '192.0.2.201'), false);
  err(await callWorker('fail2ban.ignore.remove', serverAdmin, { ip: '192.0.2.201', scope: 'runtime' }), 'NOT_FOUND');
  err(await callWorker('fail2ban.unban', serverAdmin, { ip: '198.51.100.0/24', mode: 'once' }), 'INVALID_INPUT');
  err(await callWorker('fail2ban.unban', serverAdmin, { ip: '10.0.0.0/8', mode: 'permanent' }), 'INVALID_INPUT');
  err(await callWorker('fail2ban.unban', serverAdmin, { ip: '1.2.3.4 && id', mode: 'once' }), 'INVALID_INPUT');
  err(await callWorker('fail2ban.unban', serverAdmin, { ip: '1.2.3.4', mode: 'forever' as never }), 'INVALID_INPUT');
  for (const task of ['fail2ban.bans.list', 'fail2ban.ignores.list'] as const) {
    err(await callWorker(task, annaAlphaBeta, {}), 'FORBIDDEN_SCOPE', { reason: 'kind' });
    err(await callWorker(task, system, {}), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  }
  err(await callWorker('fail2ban.unban', annaAlphaBeta, { ip: '1.2.3.4', mode: 'once' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  err(await callWorker('fail2ban.ignore.remove', annaAlphaBeta, { ip: '1.2.3.4', scope: 'runtime' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
});

/* ---------------------------------------------------------------- thresholds (contract 1.2.0) */
// The cases of the worker's own integration test, here through its HTTP API, plus what
// only a whole stack shows: a docker restart, a re-create of the mailserver container, and a
// reset followed by a re-create. What is in force is always read from fail2ban itself too.

const IMAGE: Fail2banThresholds = { maxRetry: 6, findTimeSeconds: 604800, banTimeSeconds: 604800 };
const T: Fail2banThresholds = { maxRetry: 10, findTimeSeconds: 3600, banTimeSeconds: 7200 };
/** The image's custom jail sets its own ban time (180 days); the common values never change it. */
const CUSTOM_BANTIME = 15552000;
const JAIL_CF = '/tmp/docker-mailserver/fail2ban-jail.cf';
const JAIL_COPY = '/etc/fail2ban/jail.d/user-jail.local';
const RO = { url: ENV.workerReadOnlyUrl };
/** badclient's real ban (made since fail2ban started) and the restored one. */
const BANS = [['dovecot', BAD], ['postfix', RESTORED]] as const;

/** The configuration as the seed and the earlier cases left it; reset must give it back byte for byte. */
let jailCf0 = '';

function settings(common: Fail2banThresholds, customized: boolean): Fail2banSettings {
  const jails: JailThresholds[] = [
    { jail: 'custom', ...common, banTimeSeconds: CUSTOM_BANTIME, own: ['banTime'], inSync: true },
    { jail: 'dovecot', ...common, own: [], inSync: true },
    { jail: 'postfix', ...common, own: [], inSync: true },
  ];
  return { common, image: IMAGE, customized, jails };
}

/** What fail2ban itself applies, jail by jail. */
async function inForce(): Promise<Record<string, Fail2banThresholds>> {
  const out: Record<string, Fail2banThresholds> = {};
  for (const jail of ['custom', 'dovecot', 'postfix']) {
    const get = async (key: string) => Number((await must(['fail2ban-client', 'get', jail, key])).trim());
    out[jail] = { maxRetry: await get('maxretry'), findTimeSeconds: await get('findtime'), banTimeSeconds: await get('bantime') };
  }
  return out;
}
const inForceOf = (c: Fail2banThresholds) => ({ custom: { ...c, banTimeSeconds: CUSTOM_BANTIME }, dovecot: c, postfix: c });

/** fail2ban's own line for a ban: `<ip> \t<start> + <seconds> = <end>`. */
async function withTime(jail: string, ip: string): Promise<string> {
  const lines = (await must(['fail2ban-client', 'get', jail, 'banip', '--with-time'])).split('\n');
  return lines.find((l) => l.startsWith(`${ip} `) || l.startsWith(`${ip}\t`)) ?? '';
}
const banSeconds = (line: string) => Number(/ \+ (\d+) = /.exec(line)?.[1] ?? NaN);

async function waitBanned(jail: string, ip: string): Promise<void> {
  const t0 = Date.now();
  while (!(await must(['fail2ban-client', 'get', jail, 'banip'])).includes(ip)) {
    assert.ok(Date.now() - t0 < 30_000, `${ip} is not banned in ${jail}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** The jail entry of a ban as fail2ban.bans.list shows it. */
async function listed(ip: string, jail: string): Promise<BanJail | undefined> {
  const page = ok(await callWorker('fail2ban.bans.list', serverAdmin, { filter: { ip } }));
  return page.items.find((b) => b.ip === ip)?.jails.find((j) => j.jail === jail);
}
const span = (j: BanJail | undefined) => (j?.expiresAt ? (Date.parse(j.expiresAt) - Date.parse(j.bannedAt)) / 1000 : NaN);

/**
 * bans.list once it shows the ban lasting `seconds`. The worker keeps its list up to 30 s
 * and only its own writes drop it; fail2ban and container restarts are none.
 */
async function listedWith(ip: string, jail: string, seconds: number): Promise<BanJail> {
  const t0 = Date.now();
  for (;;) {
    const j = await listed(ip, jail);
    if (j && span(j) === seconds) return j;
    if (Date.now() - t0 > 45_000) assert.fail(`bans.list: ${ip} in ${jail} lasts ${span(j)} s, expected ${seconds} s: ${JSON.stringify(j)}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

/** The ban time fail2ban's database holds for a ban (read-only). */
async function dbBanTime(ip: string, jail: string): Promise<number | null> {
  const py = "import sqlite3,sys;c=sqlite3.connect('file:/var/lib/fail2ban/fail2ban.sqlite3?mode=ro',uri=True);r=c.execute('select bantime from bips where ip=? and jail=?',(sys.argv[1],sys.argv[2])).fetchone();print(r[0] if r else '')";
  const out = (await must(['python3', '-c', py, ip, jail])).trim();
  return out === '' ? null : Number(out);
}

const getSettings = async (opts: { url?: string } = {}) => ok(await callWorker('fail2ban.settings.get', serverAdmin, {}, opts));

test('settings.get on the image: image values, nothing customized, the custom jail keeps its own 180 days; fail2ban applies the same; the read-only worker answers alike', async () => {
  jailCf0 = await readText(JAIL_CF);
  assert.equal(await readText(JAIL_COPY), jailCf0, 'the run-time copy is the configuration file as the image copied it');
  assert.ok(jailCf0.includes('[DEFAULT]\n'), jailCf0);
  const s = await getSettings();
  assert.deepEqual(s, settings(IMAGE, false));
  assert.deepEqual(await inForce(), inForceOf(IMAGE));
  assert.deepEqual(await getSettings(RO), s);
});

test('settings.set and .reset: outside the limits INVALID_INPUT, other actors FORBIDDEN_SCOPE, the read-only worker READ_ONLY, and nothing written; the limits themselves are taken; reset gives the file back byte for byte', async () => {
  const outside: Fail2banThresholds[] = [
    { ...IMAGE, maxRetry: 1 },
    { ...IMAGE, maxRetry: 101 },
    { ...IMAGE, maxRetry: 6.5 },
    { ...IMAGE, findTimeSeconds: 599 },
    { ...IMAGE, findTimeSeconds: 2592001 },
    { ...IMAGE, banTimeSeconds: 599 },
    { ...IMAGE, banTimeSeconds: 31536001 },
    { ...IMAGE, banTimeSeconds: -1 },
    { ...IMAGE, banTimeSeconds: '7200' as unknown as number },
    { maxRetry: 6, findTimeSeconds: 604800 } as Fail2banThresholds,
  ];
  for (const p of outside) err(await callWorker('fail2ban.settings.set', serverAdmin, p), 'INVALID_INPUT');
  for (const actor of [annaAlphaBeta, system]) {
    err(await callWorker('fail2ban.settings.get', actor, {}), 'FORBIDDEN_SCOPE', { reason: 'kind' });
    err(await callWorker('fail2ban.settings.set', actor, T), 'FORBIDDEN_SCOPE', { reason: 'kind' });
    err(await callWorker('fail2ban.settings.reset', actor, {}), 'FORBIDDEN_SCOPE', { reason: 'kind' });
  }
  err(await callWorker('fail2ban.settings.set', serverAdmin, T, RO), 'READ_ONLY');
  err(await callWorker('fail2ban.settings.reset', serverAdmin, {}, RO), 'READ_ONLY');
  assert.equal(await readText(JAIL_CF), jailCf0, 'a refused call changed the configuration');
  assert.equal(await readText(JAIL_COPY), jailCf0, 'a refused call changed the run-time copy');
  assert.deepEqual(await inForce(), inForceOf(IMAGE));

  for (const limit of [
    { maxRetry: 2, findTimeSeconds: 600, banTimeSeconds: 600 },
    { maxRetry: 100, findTimeSeconds: 2592000, banTimeSeconds: 31536000 },
  ]) {
    assert.deepEqual(ok(await callWorker('fail2ban.settings.set', serverAdmin, limit)), settings(limit, true));
    assert.deepEqual(await inForce(), inForceOf(limit));
  }
  assert.deepEqual(ok(await callWorker('fail2ban.settings.reset', serverAdmin, {})), settings(IMAGE, false));
  assert.deepEqual(await inForce(), inForceOf(IMAGE));
  assert.equal(await readText(JAIL_CF), jailCf0);
  assert.equal(await readText(JAIL_COPY), jailCf0);
});

test('settings.set 10 / 3600 / 7200: in force at once, written after [DEFAULT] in the configuration and its run-time copy; custom keeps 180 days; a ban made before the change stays banned and its end follows the new ban time, in fail2ban and in bans.list; a restored ban keeps its end; a run-time exception stays', async () => {
  // RESTORED is banned before a fail2ban restart, so fail2ban restores it from its database.
  await must(['fail2ban-client', 'set', 'postfix', 'banip', RESTORED]);
  await restartFail2ban();
  await waitBanned('postfix', RESTORED);
  // badclient's ban comes after it, from real failed logins (started clean, as in before()).
  for (const jail of ['dovecot', 'postfix']) await must(['fail2ban-client', 'set', jail, 'banip', BAD]);
  await must(['setup', 'fail2ban', 'unban', BAD]);
  await banBadclient('kim@beta.test');
  // A worker write first: it also drops the worker's ban list, which the bans above did not.
  ok(await callWorker('fail2ban.unban', serverAdmin, { ip: EXCEPTION, mode: 'until_restart' }));

  const line0 = { bad: await withTime('dovecot', BAD), restored: await withTime('postfix', RESTORED) };
  assert.equal(banSeconds(line0.bad), 604800, line0.bad);
  assert.equal(banSeconds(line0.restored), 604800, line0.restored);
  const listed0 = { bad: await listed(BAD, 'dovecot'), restored: await listed(RESTORED, 'postfix') };
  assert.equal(span(listed0.bad), 604800, JSON.stringify(listed0.bad));
  assert.equal(span(listed0.restored), 604800, JSON.stringify(listed0.restored));

  const s = ok(await callWorker('fail2ban.settings.set', serverAdmin, T));
  assert.deepEqual(s, settings(T, true));
  assert.deepEqual(await inForce(), inForceOf(T));
  const file = await readText(JAIL_CF);
  const at = jailCf0.indexOf('[DEFAULT]\n') + '[DEFAULT]\n'.length;
  assert.equal(file, jailCf0.slice(0, at) + 'maxretry = 10\nfindtime = 3600\nbantime = 7200\n' + jailCf0.slice(at));
  assertFinalNewline('fail2ban-jail.cf', file);
  assert.equal(await readText(JAIL_COPY), file, 'the run-time copy differs from the configuration');

  // Decision on request 4: a ban made since fail2ban started has no ban time of its own and
  // ends by the one in force, in fail2ban and in bans.list; its database row keeps the old one.
  const bad1 = await withTime('dovecot', BAD);
  assert.equal(banSeconds(bad1), 7200, bad1);
  assert.ok((await must(['fail2ban-client', 'get', 'dovecot', 'banip'])).includes(BAD), 'badclient is no longer banned');
  const listedBad1 = await listed(BAD, 'dovecot');
  assert.equal(listedBad1?.bannedAt, listed0.bad?.bannedAt);
  assert.equal(span(listedBad1), 7200, JSON.stringify(listedBad1));
  assert.equal(await dbBanTime(BAD, 'dovecot'), 604800);
  // The restored ban got its end at the restart and keeps it.
  assert.equal(await withTime('postfix', RESTORED), line0.restored);
  assert.deepEqual(await listed(RESTORED, 'postfix'), listed0.restored);

  const ig = ok(await callWorker('fail2ban.ignores.list', serverAdmin, {}));
  assert.deepEqual(ig.runtime.find((e) => e.ip === EXCEPTION)?.jails.sort(), ['custom', 'dovecot', 'postfix'], 'the run-time exception is gone');
  assert.deepEqual(await getSettings(), s);
  assert.deepEqual(await getSettings(RO), s);
});

test('a fail2ban restart (as supervisord does after a crash): the worker\'s values stay, a value set only at run time and the until_restart exceptions are gone; both bans are restored and end by the shorter of their own and the ban time in force', async () => {
  // By hand, at run time only: settings.get shows the drift.
  await must(['fail2ban-client', 'set', 'dovecot', 'maxretry', '9']);
  const drift = await getSettings();
  assert.deepEqual(drift.common, T);
  assert.deepEqual(drift.jails.find((j) => j.jail === 'dovecot'), { jail: 'dovecot', ...T, maxRetry: 9, own: [], inSync: false });
  assert.ok(drift.jails.filter((j) => j.jail !== 'dovecot').every((j) => j.inSync));
  ok(await callWorker('fail2ban.unban', serverAdmin, { ip: DRIFT_EXCEPTION, mode: 'until_restart' }));

  await restartFail2ban();
  for (const [jail, ip] of BANS) await waitBanned(jail, ip);
  assert.deepEqual(await getSettings(), settings(T, true));
  assert.deepEqual(await inForce(), inForceOf(T));
  const ig = ok(await callWorker('fail2ban.ignores.list', serverAdmin, {}));
  for (const ip of [EXCEPTION, DRIFT_EXCEPTION]) assert.equal(ig.runtime.some((e) => e.ip === ip), false, `${ip}: the until_restart exception survived`);
  for (const [jail, ip] of BANS) {
    const line = await withTime(jail, ip);
    assert.equal(banSeconds(line), 7200, line);
    await listedWith(ip, jail, 7200);
    assert.equal(await dbBanTime(ip, jail), 604800);
  }
});

test('the values survive a docker restart (the run-time copy stays, docs/dms-notes.md F6) and a re-create of the mailserver container (the image copies them from the configuration volume)', async () => {
  const file = await readText(JAIL_CF);
  const check = async (when: string) => {
    assert.deepEqual(await getSettings(), settings(T, true), when);
    assert.deepEqual(await inForce(), inForceOf(T), when);
    assert.equal(await readText(JAIL_CF), file, when);
    assert.equal(await readText(JAIL_COPY), file, when);
    for (const [jail, ip] of BANS) {
      await waitBanned(jail, ip);
      assert.equal(banSeconds(await withTime(jail, ip)), 7200, `${when}: ${ip} in ${jail}`);
    }
  };
  await restartMailserver();
  await waitFail2ban();
  await check('after docker restart');

  const before = (await inspect(ENV.mailserverContainer))?.Id;
  const id = await recreateMailserver();
  assert.notEqual(id, before, 'the mailserver container was not replaced');
  await waitFail2ban();
  await check('after the re-create');
});

test('settings.reset: the image values at once, the configuration and its copy byte for byte as before; restored bans keep the end they got; after a re-create still the image values, and the bans last their own week again', async () => {
  assert.deepEqual(ok(await callWorker('fail2ban.settings.reset', serverAdmin, {})), settings(IMAGE, false));
  assert.deepEqual(await inForce(), inForceOf(IMAGE));
  assert.equal(await readText(JAIL_CF), jailCf0);
  assert.equal(await readText(JAIL_COPY), jailCf0);
  for (const [jail, ip] of BANS) assert.equal(banSeconds(await withTime(jail, ip)), 7200, `${ip} in ${jail}`);

  await recreateMailserver();
  await waitFail2ban();
  assert.deepEqual(await getSettings(), settings(IMAGE, false));
  assert.deepEqual(await inForce(), inForceOf(IMAGE));
  assert.equal(await readText(JAIL_CF), jailCf0);
  assert.equal(await readText(JAIL_COPY), jailCf0);
  // Restored under one week: min(their own week, the week in force).
  for (const [jail, ip] of BANS) {
    await waitBanned(jail, ip);
    const line = await withTime(jail, ip);
    assert.equal(banSeconds(line), 604800, line);
    await listedWith(ip, jail, 604800);
  }
  await must(['fail2ban-client', 'set', 'postfix', 'unbanip', RESTORED]);
  await must(['setup', 'fail2ban', 'unban', BAD]);
});
