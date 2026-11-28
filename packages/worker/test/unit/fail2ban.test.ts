import test from 'node:test';
import assert from 'node:assert/strict';
import type { BanPage, Fail2banSettings, Fail2banThresholds, IgnoreList } from '@mailadmin/contract';
import {
  BANS_PY, extractLogins, filterBans, groupBans, hasThresholdKeys, ipInside, mergeIgnoreIp, mergeThresholds, ownThresholdKeys, paginate, parseBanRows,
  parseF2bTime, parseIgnoreList, permanentIgnores, readThresholds, removeIgnoreIp, removeThresholds,
  type BanRow,
} from '../../src/mailserver/fail2ban.js';
import { PATHS, RUNTIME } from '../../src/mailserver/paths.js';
import { SWAP_SCRIPT } from '../../src/mailserver/files.js';
import { FakeShell, fail, ok } from '../fake-shell.js';
import { expectCode, fixture, harness, seededShell, serverAdmin, domainAdmin } from '../helpers.js';

const ROWS = parseBanRows(fixture('bans.json'));

test('extractLogins: Postfix and Dovecot lines, mixed case, lines without a login; most frequent first', () => {
  const r = ROWS.find((x) => x.ip === '203.0.113.9' && x.jail === 'postfix')!;
  assert.deepEqual(extractLogins(r.matches), ['info@alpha.test', 'admin', 'sales@notalpha.test']);
  const d = ROWS.find((x) => x.ip === '203.0.113.10')!;
  assert.deepEqual(extractLogins(d.matches), ['bea@beta.test']);
  assert.deepEqual(extractLogins(['no login here', 'user=<>']), []);
  const many = Array.from({ length: 30 }, (_, i) => `sasl_username=u${i}@x.test`);
  assert.equal(extractLogins(many).length, 20);
});

test('groupBans: one row per IP with its jails, newest first; matches cut to 5 × 500 characters', () => {
  const bans = groupBans(ROWS);
  assert.deepEqual(bans.map((b) => b.ip), ['2001:db8::7', '203.0.113.9', '203.0.113.10', '198.51.100.20']);
  const nine = bans.find((b) => b.ip === '203.0.113.9')!;
  assert.deepEqual(nine.jails, [
    { jail: 'dovecot', bannedAt: new Date(1795600500 * 1000).toISOString(), expiresAt: new Date((1795600500 + 604800) * 1000).toISOString() },
    { jail: 'postfix', bannedAt: new Date(1795600000 * 1000).toISOString(), expiresAt: new Date((1795600000 + 604800) * 1000).toISOString() },
  ]);
  assert.equal(nine.failures, 7);
  assert.deepEqual(nine.logins, ['info@alpha.test', 'admin', 'sales@notalpha.test', 'anna@alpha.test']);
  assert.equal(nine.matches.length, 5);
  assert.equal(bans.find((b) => b.ip === '2001:db8::7')!.jails[0]!.expiresAt, null);
  const long = bans.find((b) => b.ip === '198.51.100.20')!;
  assert.deepEqual(long.matches, ['l2', 'l3', 'l4', 'l5', 'l6']);
  const cut = groupBans([{ ip: '192.0.2.1', jail: 'postfix', timeofban: 1, bantime: 1, failures: 1, matches: ['y'.repeat(800)] }]);
  assert.equal(cut[0]!.matches[0]!.length, 500);
  // Garbage from the script is dropped, never passed on.
  assert.deepEqual(groupBans([{ ip: 'not-an-ip; rm -rf /', jail: 'postfix', timeofban: 1, bantime: 1, failures: 1, matches: [] } as BanRow]), []);
});

test('groupBans: the end of a ban uses the ban time fail2ban applies now (request 4); the database value only when fail2ban gives none', () => {
  const iso = (s: number) => new Date(s * 1000).toISOString();
  const row = (live: BanRow['live'], over: Partial<BanRow> = {}): BanRow =>
    ({ ip: '192.0.2.1', jail: 'postfix', timeofban: 1795600000, bantime: 604800, failures: 1, matches: [], live, ...over });
  const end = (r: BanRow) => groupBans([r])[0]!.jails[0]!;
  // A ban made since fail2ban started follows a changed ban time: 7200 s from the start.
  assert.deepEqual(end(row({ time: 1795600000, bantime: 7200 })), { jail: 'postfix', bannedAt: iso(1795600000), expiresAt: iso(1795600000 + 7200) });
  // A restored ban: fail2ban still applies the stored time.
  assert.equal(end(row({ time: 1795600000, bantime: 604800 })).expiresAt, iso(1795600000 + 604800));
  // The start stays the database's exact Unix time (fail2ban prints local time to the second).
  assert.deepEqual(end(row({ time: 1795600001, bantime: 7200 })), { jail: 'postfix', bannedAt: iso(1795600000), expiresAt: iso(1795600000 + 7200) });
  // Permanent in fail2ban now → no end, whatever the database says.
  assert.equal(end(row({ time: 1795600000, bantime: -1 })).expiresAt, null);
  // fail2ban gave nothing for this address (jail stopped, address not in its answer): database value.
  assert.equal(end(row(null)).expiresAt, iso(1795600000 + 604800));
  assert.equal(end(row(undefined)).expiresAt, iso(1795600000 + 604800));
  // No database row: start and ban time both from fail2ban.
  assert.deepEqual(end(row({ time: 1795600100, bantime: 7200 }, { timeofban: 1795600100, bantime: 7200 })).expiresAt, iso(1795600100 + 7200));
  assert.equal(end(row(null, { timeofban: null, bantime: null })).expiresAt, null);
});

test('parseBanRows: `live` is [time, bantime] from fail2ban or null; anything else is dropped', () => {
  const parse = (live: unknown) => parseBanRows(JSON.stringify([{ ip: '192.0.2.1', jail: 'postfix', timeofban: 5, bantime: 6, failures: 1, matches: [], live }]))[0]!.live;
  assert.deepEqual(parse([1795600000, 7200]), { time: 1795600000, bantime: 7200 });
  assert.deepEqual(parse([1795600000, -1]), { time: 1795600000, bantime: -1 });
  assert.equal(parse(null), null);
  assert.equal(parse(undefined), null);
  for (const bad of [[1], [1, 2, 3], ['1', 2], [1, 2.5], { time: 1, bantime: 2 }, 'x']) assert.equal(parse(bad), null, JSON.stringify(bad));
  // Existing rows parse as before.
  assert.ok(ROWS.every((r) => r.live === null));
});

test('BANS_PY: one `banip --with-time` per jail with current bans, its answer read only on success, `live` on every row', () => {
  assert.match(BANS_PY, /^for j in sorted\(set\(j for _,j in pairs\)\):$/m);
  assert.equal(BANS_PY.match(/'banip','--with-time'/g)?.length, 1);
  assert.match(BANS_PY, /r\.returncode==0/);
  assert.match(BANS_PY, /'live':w\}/);
});

test('groupBans: the SHA1 fingerprint of an attempted password never leaves the worker (docs/dms-notes.md F8)', () => {
  const line = '2026-11-25T13:36:23.655055+00:00 mx1 dovecot: auth(dana@alpha.test,203.0.113.5,sasl:plain): passdb-default: Password mismatch (SHA1 of given password: 955a5f)';
  const [ban] = groupBans([{ ip: '203.0.113.5', jail: 'dovecot', timeofban: 1, bantime: 1, failures: 6, matches: [line, line.replace('955a5f', 'AB12CD34EF')] }]);
  assert.deepEqual(ban!.matches, [
    line.replace('955a5f', 'removed'),
    line.replace('955a5f', 'removed'),
  ]);
  assert.ok(!JSON.stringify(ban).includes('955a5f'));
  // The cut to 500 characters happens after the removal, so a cut cannot leave half a fingerprint.
  const long = 'x'.repeat(470) + ' (SHA1 of given password: 955a5f)';
  const [cut] = groupBans([{ ip: '203.0.113.6', jail: 'dovecot', timeofban: 1, bantime: 1, failures: 1, matches: [long] }]);
  assert.ok(!cut!.matches[0]!.includes('955a'));
});

test('filters: IP prefix, exact login, domain, jail, combined', () => {
  const bans = groupBans(ROWS);
  assert.deepEqual(filterBans(bans, { ip: '203.0.113.' }).map((b) => b.ip), ['203.0.113.9', '203.0.113.10']);
  assert.deepEqual(filterBans(bans, { ip: '203.0.113.9' }).map((b) => b.ip), ['203.0.113.9']);
  assert.deepEqual(filterBans(bans, { login: 'bea@beta.test' }).map((b) => b.ip), ['203.0.113.10']);
  assert.deepEqual(filterBans(bans, { domain: 'alpha.test' }).map((b) => b.ip), ['203.0.113.9']);
  assert.deepEqual(filterBans(bans, { domain: 'notalpha.test' }).map((b) => b.ip), ['203.0.113.9']);
  assert.deepEqual(filterBans(groupBans([{ ip: '192.0.2.1', jail: 'postfix', timeofban: 1, bantime: 1, failures: 1, matches: ['sasl_username=x@notalpha.test'] }]), { domain: 'alpha.test' }), []);
  assert.deepEqual(filterBans(bans, { jail: 'custom' }).map((b) => b.ip), ['2001:db8::7']);
  assert.deepEqual(filterBans(bans, { ip: '203.0.113.', jail: 'dovecot', domain: 'beta.test' }).map((b) => b.ip), ['203.0.113.10']);
});

test('pagination: 120 items, size 50 → pages of 50, 50, 20, 0', () => {
  const items = Array.from({ length: 120 }, (_, i) => i);
  assert.equal(paginate(items, 2, 50).items.length, 50);
  assert.equal(paginate(items, 2, 50).items[0], 50);
  assert.equal(paginate(items, 3, 50).items.length, 20);
  assert.deepEqual(paginate(items, 4, 50), { total: 120, page: 4, pageSize: 50, items: [] });
});

test('mergeIgnoreIp: empty file, other [DEFAULT] settings and sections preserved, an IP added twice once', () => {
  assert.equal(mergeIgnoreIp('', ['192.0.2.7']), '[DEFAULT]\nignoreip = 127.0.0.1/8 192.0.2.7\n');
  const file = '# managed by hand\n[DEFAULT]\nbantime = 2w\nignoreip = 127.0.0.1/8 198.51.100.1\nmaxretry = 4\n\n[dovecot]\nenabled = true\n';
  const merged = mergeIgnoreIp(file, ['192.0.2.7']);
  assert.equal(merged, file.replace('ignoreip = 127.0.0.1/8 198.51.100.1', 'ignoreip = 127.0.0.1/8 198.51.100.1 192.0.2.7'));
  assert.equal(mergeIgnoreIp(merged, ['192.0.2.7']), merged);
  const noIgnore = '[DEFAULT]\nbantime = 2w\n[postfix]\nmode = extra\n';
  assert.equal(mergeIgnoreIp(noIgnore, ['192.0.2.7']), '[DEFAULT]\nignoreip = 127.0.0.1/8 192.0.2.7\nbantime = 2w\n[postfix]\nmode = extra\n');
  const noDefault = '[postfix]\nmode = extra\n';
  assert.equal(mergeIgnoreIp(noDefault, ['192.0.2.7']), '[DEFAULT]\nignoreip = 127.0.0.1/8 192.0.2.7\n\n[postfix]\nmode = extra\n');
  // Loopback always first, even when the file had it elsewhere or not at all.
  assert.equal(mergeIgnoreIp('[DEFAULT]\nignoreip = 198.51.100.1, 127.0.0.1/8\n', ['192.0.2.7']), '[DEFAULT]\nignoreip = 127.0.0.1/8 198.51.100.1 192.0.2.7\n');
  // A continued value collapses to one line; the next key stays.
  assert.equal(mergeIgnoreIp('[DEFAULT]\nignoreip = 127.0.0.1/8\n    198.51.100.1\nbantime = 1w\n', ['192.0.2.7']), '[DEFAULT]\nignoreip = 127.0.0.1/8 198.51.100.1 192.0.2.7\nbantime = 1w\n');
  // [DEFAULT] of another section with an ignoreip of its own is untouched.
  const jailIgnore = '[DEFAULT]\nbantime = 1w\n[dovecot]\nignoreip = 10.0.0.1\n';
  assert.ok(mergeIgnoreIp(jailIgnore, ['192.0.2.7']).endsWith('[dovecot]\nignoreip = 10.0.0.1\n'));
});

test('removeIgnoreIp and permanentIgnores', () => {
  const file = '[DEFAULT]\nignoreip = 127.0.0.1/8 198.51.100.1 192.0.2.0/24\n[x]\na = b\n';
  assert.deepEqual(permanentIgnores(file), ['198.51.100.1', '192.0.2.0/24']);
  assert.equal(removeIgnoreIp(file, '198.51.100.1'), '[DEFAULT]\nignoreip = 127.0.0.1/8 192.0.2.0/24\n[x]\na = b\n');
  assert.deepEqual(permanentIgnores(null), []);
});

test('parseIgnoreList and ipInside', () => {
  assert.deepEqual(parseIgnoreList('These IP addresses/networks are ignored:\n|- 127.0.0.0/8\n|- 198.51.100.0/24\n`- 2001:db8::1\n'), ['127.0.0.0/8', '198.51.100.0/24', '2001:db8::1']);
  assert.deepEqual(parseIgnoreList('These IP addresses/networks are ignored:\n`- $(reboot)\n'), []);
  assert.equal(ipInside('192.0.2.77', '192.0.2.0/24'), true);
  assert.equal(ipInside('192.0.3.1', '192.0.2.0/24'), false);
  assert.equal(ipInside('2001:db8::7', '2001:db8::/32'), true);
  assert.equal(ipInside('192.0.2.1', '2001:db8::/32'), false);
  assert.equal(ipInside('192.0.2.1', '192.0.2.1'), true);
});

/** A fake fail2ban with jails, bans and ignore lists. */
function f2bShell(): { sh: FakeShell; banned: Map<string, Set<string>>; ignored: Map<string, Set<string>> } {
  const sh = seededShell();
  const jails = ['custom', 'dovecot', 'postfix'];
  const banned = new Map(jails.map((j) => [j, new Set<string>()]));
  const ignored = new Map(jails.map((j) => [j, new Set<string>(['127.0.0.0/8'])]));
  for (const r of ROWS) banned.get(r.jail)!.add(r.ip);
  sh.onPrefix(['python3', '-c', BANS_PY], () => ok(JSON.stringify(ROWS.filter((r) => banned.get(r.jail)!.has(r.ip)))));
  sh.onPrefix(['fail2ban-client'], (argv) => {
    const a = argv.slice(1);
    if (a[0] === 'status') return ok(`Status\n|- Number of jail:\t3\n\`- Jail list:\t${jails.join(', ')}\n`);
    if (a[0] === 'banned' && a[1]) return ok(`[[${jails.filter((j) => banned.get(j)!.has(a[1]!)).map((j) => `'${j}'`).join(', ')}]]\n`);
    if (a[0] === 'get' && a[2] === 'ignoreip') {
      const list = [...ignored.get(a[1]!)!];
      return ok('These IP addresses/networks are ignored:\n' + list.map((x, i) => `${i === list.length - 1 ? '`' : '|'}- ${x}`).join('\n') + '\n');
    }
    if (a[0] === 'set' && a[2] === 'unbanip') return ok(banned.get(a[1]!)!.delete(a[3]!) ? '1\n' : '0\n');
    if (a[0] === 'set' && a[2] === 'addignoreip') return (ignored.get(a[1]!)!.add(a[3]!), ok());
    if (a[0] === 'set' && a[2] === 'delignoreip') return (ignored.get(a[1]!)!.delete(a[3]!), ok());
    return fail('unknown', 255);
  });
  sh.mkdirp('/etc/fail2ban/jail.d');
  return { sh, banned, ignored };
}

test('bans.list: server admin only; filter and paging; cached 30 s and dropped by an unban', async () => {
  const { sh } = f2bShell();
  const h = harness(sh);
  await expectCode(h.run('fail2ban.bans.list', domainAdmin(['alpha.test'])), 'FORBIDDEN_SCOPE');
  const page = (await h.run('fail2ban.bans.list', serverAdmin, { filter: { ip: '203.0.113.' }, pageSize: 1, page: 2 })) as BanPage;
  assert.equal(page.total, 2);
  assert.deepEqual(page.items.map((b) => b.ip), ['203.0.113.10']);
  await h.run('fail2ban.bans.list', serverAdmin);
  assert.equal(sh.callsTo('python3').length, 1);
  await h.run('fail2ban.unban', serverAdmin, { ip: '203.0.113.10', mode: 'once' });
  const after = (await h.run('fail2ban.bans.list', serverAdmin)) as BanPage;
  assert.equal(sh.callsTo('python3').length, 2);
  assert.ok(!after.items.some((b) => b.ip === '203.0.113.10'));
});

test('unban once: every jail that bans it; nothing ignored', async () => {
  const { sh, banned, ignored } = f2bShell();
  const h = harness(sh);
  const r = await h.run('fail2ban.unban', serverAdmin, { ip: '203.0.113.9', mode: 'once' });
  assert.deepEqual(r, { unbannedFrom: ['dovecot', 'postfix'] });
  assert.ok(![...banned.values()].some((s) => s.has('203.0.113.9')));
  assert.ok(![...ignored.values()].some((s) => s.has('203.0.113.9')));
});

test('unban until_restart: also ignored in every jail; not banned → unbannedFrom [] but still ignored', async () => {
  const { sh, ignored } = f2bShell();
  const h = harness(sh);
  assert.deepEqual(await h.run('fail2ban.unban', serverAdmin, { ip: '192.0.2.99', mode: 'until_restart' }), { unbannedFrom: [] });
  assert.ok([...ignored.values()].every((s) => s.has('192.0.2.99')));
  assert.equal(sh.files.has(PATHS.fail2banUserConfig), false);
  const list = (await h.run('fail2ban.ignores.list', serverAdmin)) as IgnoreList;
  assert.deepEqual(list, { runtime: [{ ip: '192.0.2.99', jails: ['custom', 'dovecot', 'postfix'] }], permanent: [] });
});

test('unban permanent: written to the config file and the runtime copy; a network unbans what is inside', async () => {
  const { sh, banned } = f2bShell();
  sh.files.set(PATHS.fail2banUserConfig, '[dovecot]\nmaxretry = 3\n');
  const h = harness(sh);
  const r = await h.run('fail2ban.unban', serverAdmin, { ip: '203.0.113.0/24', mode: 'permanent' });
  assert.deepEqual(r, { unbannedFrom: ['dovecot', 'postfix'] });
  assert.ok(![...banned.values()].some((s) => s.has('203.0.113.9') || s.has('203.0.113.10')));
  assert.ok(banned.get('custom')!.has('2001:db8::7'));
  assert.equal(sh.files.get(PATHS.fail2banUserConfig), '[DEFAULT]\nignoreip = 127.0.0.1/8 203.0.113.0/24\n\n[dovecot]\nmaxretry = 3\n');
  assert.equal(sh.files.get(RUNTIME.fail2banUserJail), '[DEFAULT]\nignoreip = 127.0.0.1/8 203.0.113.0/24\n');
  const list = (await h.run('fail2ban.ignores.list', serverAdmin)) as IgnoreList;
  assert.deepEqual(list.permanent, ['203.0.113.0/24']);
  await expectCode(h.run('fail2ban.unban', serverAdmin, { ip: '203.0.113.0/24', mode: 'once' }), 'INVALID_INPUT', { field: 'ip' });
});

test('ignore.remove: runtime and permanent; NOT_FOUND when absent', async () => {
  const { sh, ignored } = f2bShell();
  const h = harness(sh);
  await h.run('fail2ban.unban', serverAdmin, { ip: '192.0.2.5', mode: 'permanent' });
  await expectCode(h.run('fail2ban.ignore.remove', serverAdmin, { ip: '192.0.2.6', scope: 'runtime' }), 'NOT_FOUND');
  await expectCode(h.run('fail2ban.ignore.remove', serverAdmin, { ip: '192.0.2.6', scope: 'permanent' }), 'NOT_FOUND');
  await h.run('fail2ban.ignore.remove', serverAdmin, { ip: '192.0.2.5', scope: 'permanent' });
  assert.ok(![...ignored.values()].some((s) => s.has('192.0.2.5')));
  assert.deepEqual(permanentIgnores(sh.files.get(PATHS.fail2banUserConfig)!), []);
  assert.ok(sh.files.get(PATHS.fail2banUserConfig)!.includes('ignoreip = 127.0.0.1/8'));
});

test('fail2ban not running → COMMAND_FAILED', async () => {
  const sh = seededShell();
  sh.onPrefix(['fail2ban-client'], () => fail('ERROR Failed to access socket path', 255));
  sh.onPrefix(['python3'], () => ({ exitCode: 3, stdout: 'F2B_DOWN\n', stderr: '' }));
  const h = harness(sh);
  await expectCode(h.run('fail2ban.bans.list', serverAdmin), 'COMMAND_FAILED');
  await expectCode(h.run('fail2ban.unban', serverAdmin, { ip: '192.0.2.5', mode: 'once' }), 'COMMAND_FAILED');
});

test('the IP reaches fail2ban-client only as its own argument, canonical', async () => {
  const { sh } = f2bShell();
  const h = harness(sh);
  await h.run('fail2ban.unban', serverAdmin, { ip: '2001:DB8:0:0::7', mode: 'once' });
  const unbans = sh.calls.filter((c) => c.argv.includes('unbanip'));
  assert.deepEqual(unbans.map((c) => c.argv), [['fail2ban-client', 'set', 'custom', 'unbanip', '2001:db8::7']]);
  assert.ok(new FakeShell() instanceof FakeShell);
});

/* ------------------------------------------------------------------ thresholds */

const T: Fail2banThresholds = { maxRetry: 10, findTimeSeconds: 3600, banTimeSeconds: 7200 };
const IMAGE: Fail2banThresholds = { maxRetry: 6, findTimeSeconds: 604800, banTimeSeconds: 604800 };
const ADDED = 'maxretry = 10\nfindtime = 3600\nbantime = 7200\n';
/** Shaped like the operator's hand-edited file: [DEFAULT] with a comment and one ignoreip line. */
const HAND_EDITED = '[DEFAULT]\n# office and monitoring, added by hand\nignoreip = 127.0.0.1/8 198.51.100.0/24 192.0.2.10\n';

test('parseF2bTime: fail2ban time words to seconds', () => {
  const cases: Array<[string, number | null]> = [
    ['1w', 604800], ['180d', 15552000], ['10m', 600], ['3600', 3600], ['1h', 3600], [' 1w ', 604800],
    ['48h', 172800], ['1d', 86400], ['1h 30m', 5400], ['1h30m', 5400], ['10 m', 600], ['2weeks', 1209600],
    ['1y', 31557600], ['1mo', 2629800], ['30s', 30], ['1.5h', 5400], ['1W', 604800],
    ['abc', null], ['', null], ['  ', null], ['-1', null], ['1x', null], ['%(bantime)s', null], ['1w; x', null], ['w', null],
  ];
  for (const [text, expected] of cases) assert.equal(parseF2bTime(text), expected, JSON.stringify(text));
});

test('readThresholds: the three keys of [DEFAULT]; ownThresholdKeys: per other section; hasThresholdKeys', () => {
  assert.deepEqual(readThresholds(fixture('image-jail.local')), IMAGE);
  assert.deepEqual(readThresholds(fixture('image-jail.conf')), { maxRetry: 5, findTimeSeconds: 600, banTimeSeconds: 600 });
  assert.deepEqual(readThresholds(null), {});
  assert.deepEqual(readThresholds(HAND_EDITED), {});
  // Key names are case-insensitive as in fail2ban, the last value wins, `;` after a space
  // starts a comment, an unreadable value counts as absent.
  assert.deepEqual(
    readThresholds('[DEFAULT]\nMaxRetry = 3\nbantime: 1d\nbantime = 2d ; two days\nfindtime = %(x)s\n[custom]\nmaxretry = 9\n'),
    { maxRetry: 3, banTimeSeconds: 172800 },
  );
  // An indented line continues the value before it; it is no key of its own.
  assert.deepEqual(readThresholds('[DEFAULT]\nignoreip = 127.0.0.1/8\n  bantime = 1d\n'), {});
  assert.deepEqual(readThresholds('[DEFAULT]\nfindtime = 1h\n  30m\n'), { findTimeSeconds: 5400 });
  assert.deepEqual([...ownThresholdKeys(fixture('image-jail.local'))], [['custom', ['banTime']]]);
  const conf = ownThresholdKeys(fixture('image-jail.conf'));
  assert.deepEqual(conf.get('recidive'), ['findTime', 'banTime']);
  assert.deepEqual(conf.get('pass2allow-ftp'), ['maxRetry', 'findTime', 'banTime']);
  assert.equal(conf.has('dovecot'), false);
  assert.equal(conf.has('DEFAULT'), false);
  assert.deepEqual([...ownThresholdKeys('[dovecot]\nbantime = 1d\nmaxretry = 3\n[DEFAULT]\nmaxretry = 4\n')], [['dovecot', ['maxRetry', 'banTime']]]);
  assert.equal(ownThresholdKeys(null).size, 0);
  assert.equal(hasThresholdKeys(HAND_EDITED), false);
  assert.equal(hasThresholdKeys('[DEFAULT]\nbantime = nonsense\n'), true);
  assert.equal(hasThresholdKeys('[dovecot]\nbantime = 1d\n'), false);
  assert.equal(hasThresholdKeys(null), false);
});

test('mergeThresholds: the hand-edited file gets three lines after [DEFAULT], every other byte stays', () => {
  const merged = mergeThresholds(HAND_EDITED, T);
  assert.equal(merged, '[DEFAULT]\n' + ADDED + HAND_EDITED.slice('[DEFAULT]\n'.length));
  assert.deepEqual(readThresholds(merged), T);
  assert.deepEqual(permanentIgnores(merged), permanentIgnores(HAND_EDITED));
  assert.equal(mergeThresholds(merged, T), merged);
  assert.equal(removeThresholds(merged), HAND_EDITED);
});

test('mergeThresholds: keys already set are replaced in place, the key as it was spelled', () => {
  const file = '[DEFAULT]\nbantime  = 1w\n# keep me\nMaxRetry=4\n\n[custom]\nbantime = 180d\n';
  assert.equal(mergeThresholds(file, T), '[DEFAULT]\nfindtime = 3600\nbantime  = 7200\n# keep me\nMaxRetry=10\n\n[custom]\nbantime = 180d\n');
  // A value continued on the next line is replaced as a whole; a later duplicate too.
  assert.equal(
    mergeThresholds('[DEFAULT]\nfindtime = 1h\n  30m\nmaxretry = 3\nbantime = 1d\nmaxretry = 4\n', T),
    '[DEFAULT]\nfindtime = 3600\nmaxretry = 10\nbantime = 7200\nmaxretry = 10\n',
  );
});

test('mergeThresholds: no final newline stays without, CRLF stays CRLF, a file without [DEFAULT] gets one', () => {
  const bare = '[DEFAULT]\nignoreip = 127.0.0.1/8';
  assert.equal(mergeThresholds(bare, T), '[DEFAULT]\n' + ADDED + 'ignoreip = 127.0.0.1/8');
  assert.equal(removeThresholds(mergeThresholds(bare, T)), bare);
  const crlf = HAND_EDITED.replaceAll('\n', '\r\n') + '[custom]\r\nbantime = 180d\r\n';
  const mergedCrlf = mergeThresholds(crlf, T);
  assert.equal(mergedCrlf, '[DEFAULT]\r\n' + ADDED.replaceAll('\n', '\r\n') + crlf.slice('[DEFAULT]\r\n'.length));
  assert.equal(removeThresholds(mergedCrlf), crlf);
  assert.equal(mergeThresholds('', T), '[DEFAULT]\n' + ADDED);
  // Removing keeps the emptied section.
  assert.equal(removeThresholds(mergeThresholds('', T)), '[DEFAULT]\n');
  assert.equal(mergeThresholds('[dovecot]\nmaxretry = 3\n', T), '[DEFAULT]\n' + ADDED + '\n[dovecot]\nmaxretry = 3\n');
});

test('merge and remove leave [custom] bantime and every other section alone', () => {
  const image = fixture('image-jail.local');
  const merged = mergeThresholds(image, T);
  // jail.local sets all three in [DEFAULT]: replaced in place, no line added.
  assert.equal(merged.split('\n').length, image.split('\n').length);
  assert.equal(merged, image.replace('bantime = 1w\n', 'bantime = 7200\n').replace('findtime = 1w\n', 'findtime = 3600\n').replace('maxretry = 6\n', 'maxretry = 10\n'));
  assert.ok(merged.includes('[custom]\nenabled = true\nbantime = 180d\n'));
  const removed = removeThresholds(merged);
  assert.equal(removed, image.replace('bantime = 1w\n', '').replace('findtime = 1w\n', '').replace('maxretry = 6\n', ''));
  assert.deepEqual(ownThresholdKeys(removed), ownThresholdKeys(image));
  for (const x of [HAND_EDITED, HAND_EDITED + '\n[dovecot]\nmaxretry = 3\n', '[DEFAULT]\n', '[DEFAULT]']) {
    assert.equal(removeThresholds(mergeThresholds(x, T)), x, JSON.stringify(x));
  }
  assert.equal(removeThresholds(''), '');
  assert.equal(removeThresholds(HAND_EDITED), HAND_EDITED);
});

/** fail2ban's run-time values per jail, as `fail2ban-client get` reports them; the image's jail files in place. */
function thresholdShell(opts: { refuse?: (jail: string, key: string) => boolean } = {}) {
  const base = f2bShell();
  const { sh } = base;
  sh.files.set(RUNTIME.fail2banJailConf, fixture('image-jail.conf'));
  sh.files.set(RUNTIME.fail2banJailLocal, fixture('image-jail.local'));
  const live = new Map<string, Record<string, number>>([
    ['custom', { maxretry: 6, findtime: 604800, bantime: 15552000 }],
    ['dovecot', { maxretry: 6, findtime: 604800, bantime: 604800 }],
    ['postfix', { maxretry: 6, findtime: 604800, bantime: 604800 }],
  ]);
  const isThreshold = (argv: readonly string[]) =>
    argv[0] === 'fail2ban-client' && (argv[1] === 'get' || argv[1] === 'set') && ['maxretry', 'findtime', 'bantime'].includes(argv[3] ?? '');
  sh.on(isThreshold, (argv) => {
    const [, verb, jail, key, value] = argv as string[];
    const values = live.get(jail!);
    if (!values) return fail(`Sorry but the jail '${jail}' does not exist`, 255);
    if (verb === 'get') return ok(`${values[key!]}\n`);
    if (argv.length !== 5 || opts.refuse?.(jail!, key!) || !/^\d+$/.test(value ?? '')) return fail('NOK', 255);
    values[key!] = Number(value);
    return ok(`${value}\n`);
  });
  return { ...base, live };
}

const settings = (p: Promise<unknown>) => p as Promise<Fail2banSettings>;
const noRestart = (sh: FakeShell) => !sh.calls.some((c) => c.argv[0] === 'fail2ban-client' && ['reload', 'restart', 'stop', 'start'].includes(c.argv[1]!)) && !sh.calls.some((c) => c.argv.includes('supervisorctl'));

test('settings.get on the image: common = image values, custom owns its bantime, all in sync', async () => {
  const { sh } = thresholdShell();
  const h = harness(sh);
  assert.deepEqual(await settings(h.run('fail2ban.settings.get', serverAdmin)), {
    common: IMAGE,
    image: IMAGE,
    customized: false,
    jails: [
      { jail: 'custom', maxRetry: 6, findTimeSeconds: 604800, banTimeSeconds: 15552000, own: ['banTime'], inSync: true },
      { jail: 'dovecot', ...IMAGE, own: [], inSync: true },
      { jail: 'postfix', ...IMAGE, own: [], inSync: true },
    ],
  });
  await expectCode(h.run('fail2ban.settings.get', domainAdmin(['alpha.test'])), 'FORBIDDEN_SCOPE');
  await expectCode(h.run('fail2ban.settings.set', domainAdmin(['alpha.test']), T as never), 'FORBIDDEN_SCOPE');
  assert.ok(noRestart(sh));
});

test('settings.set: config file and run-time copy written (backup of the first); every jail at run time except what it owns; bans and exceptions stay', async () => {
  const { sh, live, banned, ignored } = thresholdShell();
  sh.files.set(PATHS.fail2banUserConfig, HAND_EDITED);
  sh.files.set(RUNTIME.fail2banUserJail, HAND_EDITED);
  ignored.get('dovecot')!.add('192.0.2.50');
  const bannedBefore = [...banned.get('dovecot')!];
  const h = harness(sh);
  const s = await settings(h.run('fail2ban.settings.set', serverAdmin, { ...T }));
  assert.deepEqual(s.common, T);
  assert.deepEqual(s.image, IMAGE);
  assert.equal(s.customized, true);
  assert.deepEqual(s.jails, [
    { jail: 'custom', maxRetry: 10, findTimeSeconds: 3600, banTimeSeconds: 15552000, own: ['banTime'], inSync: true },
    { jail: 'dovecot', ...T, own: [], inSync: true },
    { jail: 'postfix', ...T, own: [], inSync: true },
  ]);
  const expected = '[DEFAULT]\n' + ADDED + HAND_EDITED.slice('[DEFAULT]\n'.length);
  assert.equal(sh.files.get(PATHS.fail2banUserConfig), expected);
  assert.equal(sh.files.get(RUNTIME.fail2banUserJail), expected);
  assert.ok([...sh.files.keys()].some((f) => f.startsWith(PATHS.backups + '/fail2ban-jail.cf.')));
  assert.deepEqual(sh.callsTo('fail2ban-client', 'set').map((c) => c.argv.slice(2)), [
    ['custom', 'maxretry', '10'], ['custom', 'findtime', '3600'],
    ['dovecot', 'maxretry', '10'], ['dovecot', 'findtime', '3600'], ['dovecot', 'bantime', '7200'],
    ['postfix', 'maxretry', '10'], ['postfix', 'findtime', '3600'], ['postfix', 'bantime', '7200'],
  ]);
  assert.equal(live.get('custom')!.bantime, 15552000);
  assert.deepEqual([...banned.get('dovecot')!], bannedBefore);
  assert.ok(ignored.get('dovecot')!.has('192.0.2.50'));
  assert.ok(noRestart(sh));
  // The same values again: nothing to write.
  const swaps = sh.calls.length;
  await h.run('fail2ban.settings.set', serverAdmin, { ...T });
  assert.equal(sh.calls.slice(swaps).some((c) => c.argv[0] === 'sh' && c.argv[2] === SWAP_SCRIPT), false);
});

test('settings.set: every written file ends with \\n; no user configuration yet → created, the run-time copy too', async () => {
  const { sh } = thresholdShell();
  sh.files.set(PATHS.fail2banUserConfig, '[DEFAULT]\nignoreip = 127.0.0.1/8');
  await harness(sh).run('fail2ban.settings.set', serverAdmin, { ...T });
  assert.equal(sh.files.get(PATHS.fail2banUserConfig), '[DEFAULT]\n' + ADDED + 'ignoreip = 127.0.0.1/8\n');
  const fresh = thresholdShell().sh;
  await harness(fresh).run('fail2ban.settings.set', serverAdmin, { ...T });
  assert.equal(fresh.files.get(PATHS.fail2banUserConfig), '[DEFAULT]\n' + ADDED);
  assert.equal(fresh.files.get(RUNTIME.fail2banUserJail), '[DEFAULT]\n' + ADDED);
});

test('settings.set: outside the limits, not whole numbers, a key missing or unknown → INVALID_INPUT, nothing written', async () => {
  const { sh } = thresholdShell();
  const h = harness(sh);
  const bad: Array<[Record<string, unknown>, string]> = [
    [{ ...T, maxRetry: 1 }, 'maxRetry'], [{ ...T, maxRetry: 101 }, 'maxRetry'],
    [{ ...T, findTimeSeconds: 599 }, 'findTimeSeconds'], [{ ...T, findTimeSeconds: 2_592_001 }, 'findTimeSeconds'],
    [{ ...T, banTimeSeconds: 599 }, 'banTimeSeconds'], [{ ...T, banTimeSeconds: 31_536_001 }, 'banTimeSeconds'],
    [{ ...T, maxRetry: 2.5 }, 'maxRetry'], [{ ...T, banTimeSeconds: '7200' }, 'banTimeSeconds'], [{ ...T, maxRetry: null }, 'maxRetry'],
    [{ maxRetry: 10, findTimeSeconds: 3600 }, 'banTimeSeconds'], [{ ...T, bantime: 1 }, 'bantime'],
  ];
  for (const [params, field] of bad) await expectCode(h.run('fail2ban.settings.set', serverAdmin, params), 'INVALID_INPUT', { field });
  assert.equal(sh.files.has(PATHS.fail2banUserConfig), false);
  assert.equal(sh.callsTo('fail2ban-client').length, 0);
  await h.run('fail2ban.settings.set', serverAdmin, { maxRetry: 2, findTimeSeconds: 600, banTimeSeconds: 31_536_000 });
  await h.run('fail2ban.settings.set', serverAdmin, { maxRetry: 100, findTimeSeconds: 2_592_000, banTimeSeconds: 600 });
  assert.deepEqual(readThresholds(sh.files.get(PATHS.fail2banUserConfig)!), { maxRetry: 100, findTimeSeconds: 2_592_000, banTimeSeconds: 600 });
});

test('settings.set and reset: fail2ban not answering before the write → COMMAND_FAILED, nothing written', async () => {
  const sh = seededShell();
  sh.files.set(RUNTIME.fail2banJailLocal, fixture('image-jail.local'));
  sh.onPrefix(['fail2ban-client'], () => fail('ERROR Failed to access socket path', 255));
  sh.files.set(PATHS.fail2banUserConfig, HAND_EDITED);
  const h = harness(sh);
  await expectCode(h.run('fail2ban.settings.set', serverAdmin, { ...T }), 'COMMAND_FAILED', { applied: 'no' });
  await expectCode(h.run('fail2ban.settings.reset', serverAdmin), 'COMMAND_FAILED', { applied: 'no' });
  await expectCode(h.run('fail2ban.settings.get', serverAdmin), 'COMMAND_FAILED');
  assert.equal(sh.files.get(PATHS.fail2banUserConfig), HAND_EDITED);
  assert.equal(sh.files.has(RUNTIME.fail2banUserJail), false);
  assert.equal([...sh.files.keys()].some((f) => f.startsWith(PATHS.backups + '/')), false);
});

test('settings.set: fail2ban gone after the write → COMMAND_FAILED with applied unknown (the file is written)', async () => {
  const { sh } = thresholdShell();
  sh.on((argv) => argv[0] === 'fail2ban-client' && sh.files.has(PATHS.fail2banUserConfig), () => fail('ERROR Failed to access socket path', 255));
  await expectCode(harness(sh).run('fail2ban.settings.set', serverAdmin, { ...T }), 'COMMAND_FAILED', { applied: 'unknown' });
  assert.deepEqual(readThresholds(sh.files.get(PATHS.fail2banUserConfig)!), T);
});

test('settings.set: a jail that refuses a value at run time is no error; it shows inSync false', async () => {
  const { sh } = thresholdShell({ refuse: (jail, key) => jail === 'postfix' && key === 'bantime' });
  const h = harness(sh);
  const s = await settings(h.run('fail2ban.settings.set', serverAdmin, { ...T }));
  assert.deepEqual(s.jails.find((j) => j.jail === 'postfix'), { jail: 'postfix', maxRetry: 10, findTimeSeconds: 3600, banTimeSeconds: 604800, own: [], inSync: false });
  assert.equal(s.jails.find((j) => j.jail === 'dovecot')!.inSync, true);
  assert.deepEqual(readThresholds(sh.files.get(PATHS.fail2banUserConfig)!), T);
  const changed = h.lines.map((l) => JSON.parse(l)).find((o) => o.msg === 'fail2ban thresholds changed');
  assert.deepEqual(changed.notApplied, ['postfix bantime']);
});

test('own values from jail.d/*.local and the user configuration: set leaves them; a drifted run-time value shows inSync false', async () => {
  const { sh, live } = thresholdShell();
  sh.files.set(`${RUNTIME.fail2banJailDir}/50-site.local`, '[postfix]\nmaxretry = 4\n');
  sh.files.set(PATHS.fail2banUserConfig, '[DEFAULT]\nignoreip = 127.0.0.1/8\n\n[dovecot]\nfindtime = 1d\n');
  live.get('postfix')!.maxretry = 4;
  live.get('dovecot')!.findtime = 86400;
  live.get('custom')!.maxretry = 9;
  const h = harness(sh);
  const before = await settings(h.run('fail2ban.settings.get', serverAdmin));
  assert.equal(before.customized, false);
  assert.deepEqual(before.jails.map((j) => [j.jail, j.own, j.inSync]), [['custom', ['banTime'], false], ['dovecot', ['findTime'], true], ['postfix', ['maxRetry'], true]]);
  const s = await settings(h.run('fail2ban.settings.set', serverAdmin, { ...T }));
  assert.deepEqual(s.jails, [
    { jail: 'custom', maxRetry: 10, findTimeSeconds: 3600, banTimeSeconds: 15552000, own: ['banTime'], inSync: true },
    { jail: 'dovecot', maxRetry: 10, findTimeSeconds: 86400, banTimeSeconds: 7200, own: ['findTime'], inSync: true },
    { jail: 'postfix', maxRetry: 4, findTimeSeconds: 3600, banTimeSeconds: 7200, own: ['maxRetry'], inSync: true },
  ]);
  assert.equal(sh.callsTo('fail2ban-client', 'set', 'postfix', 'maxretry').length, 0);
  assert.equal(sh.callsTo('fail2ban-client', 'set', 'dovecot', 'findtime').length, 0);
  // A name in jail.d that is no plain file name never reaches cat.
  sh.files.set(`${RUNTIME.fail2banJailDir}/x;y.local`, '[postfix]\nbantime = 1d\n');
  await h.run('fail2ban.settings.get', serverAdmin);
  assert.equal(sh.calls.some((c) => c.argv.some((a) => a.includes('x;y'))), false);
});

test('settings.reset: removes only the three keys, applies the image values at run time, customized false', async () => {
  const { sh, live } = thresholdShell();
  const userFile = HAND_EDITED + '\n[dovecot]\nfindtime = 1d\n';
  sh.files.set(PATHS.fail2banUserConfig, userFile);
  sh.files.set(RUNTIME.fail2banUserJail, userFile);
  live.get('dovecot')!.findtime = 86400;
  const h = harness(sh);
  await h.run('fail2ban.settings.set', serverAdmin, { ...T });
  const s = await settings(h.run('fail2ban.settings.reset', serverAdmin));
  assert.equal(sh.files.get(PATHS.fail2banUserConfig), userFile);
  assert.equal(sh.files.get(RUNTIME.fail2banUserJail), userFile);
  assert.equal(s.customized, false);
  assert.deepEqual(s.common, IMAGE);
  assert.deepEqual(s.jails, [
    { jail: 'custom', ...IMAGE, banTimeSeconds: 15552000, own: ['banTime'], inSync: true },
    { jail: 'dovecot', ...IMAGE, findTimeSeconds: 86400, own: ['findTime'], inSync: true },
    { jail: 'postfix', ...IMAGE, own: [], inSync: true },
  ]);
  assert.deepEqual(live.get('postfix'), { maxretry: 6, findtime: 604800, bantime: 604800 });
  assert.ok(noRestart(sh));
  // On the plain image there is nothing to remove, and no file is created.
  const plain = thresholdShell().sh;
  await harness(plain).run('fail2ban.settings.reset', serverAdmin);
  assert.equal(plain.files.has(PATHS.fail2banUserConfig), false);
  assert.equal(plain.files.has(RUNTIME.fail2banUserJail), false);
});

test('read-only: set and reset → READ_ONLY before any command; get still works', async () => {
  const { sh } = thresholdShell();
  const h = harness(sh, { WORKER_READ_ONLY: 'true' });
  await expectCode(h.run('fail2ban.settings.set', serverAdmin, { ...T }), 'READ_ONLY');
  await expectCode(h.run('fail2ban.settings.reset', serverAdmin), 'READ_ONLY');
  assert.equal(sh.calls.length, 0);
  assert.deepEqual((await settings(h.run('fail2ban.settings.get', serverAdmin))).common, IMAGE);
});

test('the trail: old and new values of every change', async () => {
  const { sh } = thresholdShell();
  const h = harness(sh);
  await h.run('fail2ban.settings.set', serverAdmin, { ...T });
  await h.run('fail2ban.settings.reset', serverAdmin);
  const records = h.lines.map((l) => JSON.parse(l));
  assert.deepEqual(
    records.filter((o) => o.msg === 'fail2ban thresholds changed').map((o) => [o.task, o.reqId, o.before, o.after]),
    [['fail2ban.settings.set', 'test-req', IMAGE, T], ['fail2ban.settings.reset', 'test-req', T, IMAGE]],
  );
  const trail = records.filter((o) => o.msg === 'task');
  assert.deepEqual(trail.map((o) => [o.task, o.outcome, o.detail]), [
    ['fail2ban.settings.set', 'ok', 'maxRetry 10, findTime 3600 s, banTime 7200 s'],
    ['fail2ban.settings.reset', 'ok', undefined],
  ]);
});
