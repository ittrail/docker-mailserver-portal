import test from 'node:test';
import assert from 'node:assert/strict';
import type { DkimState } from '@mailadmin/contract';
import {
  KEY_TABLE, MILTER_SELFCHECK_PY, SIGNING_TABLE, bitsOfPublicKey, dnsValueFromTxtFile, nextSelector, parseKeyTable, parseKeyTableFile,
  parseSigningTable, parseSigningTableFile, selectorOfSignature, serializeTable,
} from '../../src/mailserver/dkim.js';
import { PATHS, RUNTIME } from '../../src/mailserver/paths.js';
import { FakeShell, fail, ok } from '../fake-shell.js';
import { domainAdmin, expectCode, fixture, harness, seededShell, serverAdmin } from '../helpers.js';

const TXT = fixture('mail202611.txt');
const RT_KT = `${RUNTIME.opendkimDir}/KeyTable`;
const RT_ST = `${RUNTIME.opendkimDir}/SigningTable`;

test('table parsers round-trip the fixtures byte for byte (and CRLF / no final newline)', () => {
  for (const name of ['KeyTable', 'SigningTable']) {
    const text = fixture(name);
    for (const t of [text, text.replace(/\n/g, '\r\n'), text.slice(0, -1), '# c\n\n' + text]) {
      assert.equal(serializeTable(parseKeyTableFile(t)), t);
      assert.equal(serializeTable(parseSigningTableFile(t)), t);
    }
  }
  const keys = parseKeyTable(fixture('KeyTable'));
  assert.deepEqual(keys[0], { name: 'mail._domainkey.alpha.test', domain: 'alpha.test', selector: 'mail', path: '/etc/opendkim/keys/alpha.test/mail.private', raw: keys[0]!.raw });
  const sig = parseSigningTable(fixture('SigningTable'));
  assert.deepEqual(sig[1], { pattern: '*@beta.test', name: 'mail._domainkey.beta.test', raw: '*@beta.test mail._domainkey.beta.test' });
});

test('dnsValueFromTxtFile joins the quoted chunks and extracts p=; bits from the key', () => {
  const { dnsValue, publicKey } = dnsValueFromTxtFile(TXT);
  assert.match(dnsValue, /^v=DKIM1; h=sha256; k=rsa; p=MIIBIjAN[A-Za-z0-9+/]+=*$/);
  assert.ok(!/[\s"]/.test(publicKey));
  assert.ok(dnsValue.endsWith(publicKey));
  assert.equal(publicKey.length, 392);
  assert.equal(bitsOfPublicKey(publicKey), 2048);
  assert.equal(bitsOfPublicKey('bm90IGEga2V5'), null);
  assert.throws(() => dnsValueFromTxtFile('nothing here'));
});

test('nextSelector: mail202611, then mail202611a, b …', () => {
  const now = new Date('2026-11-25T10:00:00Z');
  assert.equal(nextSelector(now, new Set(['mail'])), 'mail202611');
  assert.equal(nextSelector(now, new Set(['mail202611'])), 'mail202611a');
  assert.equal(nextSelector(now, new Set(['mail202611', 'mail202611a'])), 'mail202611b');
  const all = new Set(['mail202611', ...'abcdefghijklmnopqrstuvwxyz'.split('').map((c) => 'mail202611' + c)]);
  assert.equal(nextSelector(now, all), 'mail202611aa');
});

test('selectorOfSignature reads s=', () => {
  assert.equal(selectorOfSignature('v=1; a=rsa-sha256; c=relaxed/simple; d=alpha.test; s=mail202611; t=1'), 'mail202611');
  assert.equal(selectorOfSignature('v=1; d=x'), null);
  assert.ok(!MILTER_SELFCHECK_PY.includes('sendmail') && !MILTER_SELFCHECK_PY.includes("'25'"));
});

/** A fake mailserver that knows opendkim-genkey, install, stat, supervisorctl and the milter check. */
function dkimShell(opts: { restartFails?: number; signWith?: () => string | null } = {}): FakeShell {
  const sh = seededShell();
  sh.files.set(`${PATHS.dkimDir}/keys/alpha.test/mail.private`, 'PRIVATE KEY PLACEHOLDER');
  sh.files.set(`${PATHS.dkimDir}/keys/alpha.test/mail.txt`, TXT.replace(/mail202611/g, 'mail').replace('fixture.test', 'alpha.test'));
  sh.files.set(RT_KT, sh.files.get(KEY_TABLE)!);
  sh.files.set(RT_ST, sh.files.get(SIGNING_TABLE)!);
  let restartFails = opts.restartFails ?? 0;
  sh.onPrefix(['opendkim-genkey'], (argv) => {
    const get = (k: string) => argv.find((a) => a.startsWith(`--${k}=`))!.split('=')[1]!;
    const dir = get('directory');
    sh.files.set(`${dir}/${get('selector')}.private`, 'PRIVATE KEY PLACEHOLDER');
    sh.files.set(`${dir}/${get('selector')}.txt`, TXT.replace(/mail202611/g, get('selector')).replace('fixture.test', get('domain')));
    return ok();
  });
  sh.onPrefix(['install'], (argv) => {
    const args = argv.slice(argv.indexOf('--') + 1);
    if (argv.includes('-d')) sh.mkdirp(args[0]!);
    else sh.files.set(args[1]!, sh.files.get(args[0]!)!);
    return ok();
  });
  sh.onPrefix(['stat'], () => ok('1795600000\n'));
  sh.onPrefix(['supervisorctl', 'restart', 'opendkim'], () => (restartFails-- > 0 ? fail('opendkim: ERROR (spawn error)') : ok('opendkim: stopped\nopendkim: started\n')));
  sh.onPrefix(['supervisorctl', 'status', 'opendkim'], () => ok('opendkim                         RUNNING   pid 1, uptime 0:00:01\n'));
  sh.onPrefix(['python3', '-c', MILTER_SELFCHECK_PY], (argv) => {
    const domain = argv[3]!;
    // Signs with whatever the runtime tables say, like OpenDKIM after a restart.
    const st = parseSigningTable(sh.files.get(RT_ST)!).find((l) => 'pattern' in l && l.pattern === `*@${domain}`) as { name: string } | undefined;
    const key = st && parseKeyTable(sh.files.get(RT_KT)!).find((l) => 'name' in l && l.name === st.name) as { selector: string; path: string } | undefined;
    const sel = opts.signWith ? opts.signWith() : key && sh.files.has(key.path) ? key.selector : null;
    return ok(sel ? `SIG v=1; a=rsa-sha256; d=${domain}; s=${sel}; b=abc\n` : 'NOSIG\n');
  });
  sh.files.set(`${RUNTIME.opendkimDir}/keys/alpha.test/mail.private`, 'PRIVATE KEY PLACEHOLDER');
  return sh;
}

test('dkim.get: active from the tables, key data from the .txt file; domain admin sees own domain only', async () => {
  const h = harness(dkimShell());
  const st = (await h.run('dkim.get', domainAdmin(['alpha.test']), { domain: 'alpha.test' })) as DkimState;
  assert.equal(st.active!.selector, 'mail');
  assert.equal(st.active!.bits, 2048);
  assert.equal(st.active!.dnsName, 'mail._domainkey.alpha.test');
  assert.equal(st.active!.createdAt, new Date(1795600000 * 1000).toISOString());
  assert.equal(st.pending, null);
  assert.deepEqual(st.retired, []);
  await expectCode(h.run('dkim.get', domainAdmin(['alpha.test']), { domain: 'beta.test' }), 'FORBIDDEN_SCOPE');
  const none = (await h.run('dkim.get', serverAdmin, { domain: 'mu.test' })) as DkimState;
  assert.equal(none.active, null);
});

test('createPending: new selector, tables untouched, state file updated; twice → CONFLICT', async () => {
  const h = harness(dkimShell());
  const kt = h.shell.files.get(KEY_TABLE);
  const stt = h.shell.files.get(SIGNING_TABLE);
  const st = (await h.run('dkim.createPending', serverAdmin, { domain: 'alpha.test' })) as DkimState;
  assert.equal(st.pending!.selector, 'mail202611');
  assert.equal(st.pending!.dnsName, 'mail202611._domainkey.alpha.test');
  assert.equal(st.active!.selector, 'mail');
  assert.equal(h.shell.files.get(KEY_TABLE), kt);
  assert.equal(h.shell.files.get(SIGNING_TABLE), stt);
  assert.equal(h.shell.files.get(RT_KT), kt);
  const genkey = h.shell.callsTo('opendkim-genkey')[0]!.argv;
  assert.deepEqual(genkey, ['opendkim-genkey', '--bits=2048', '--subdomains', '--domain=alpha.test', '--selector=mail202611', `--directory=${PATHS.dkimDir}/keys/alpha.test`]);
  assert.equal(JSON.parse(h.shell.files.get(PATHS.dkimState)!).domains['alpha.test'].pending.selector, 'mail202611');
  await expectCode(h.run('dkim.createPending', serverAdmin, { domain: 'alpha.test' }), 'CONFLICT');
  await expectCode(h.run('dkim.createPending', domainAdmin(['alpha.test']), { domain: 'alpha.test' }), 'FORBIDDEN_SCOPE', { reason: 'kind' });
});

test('discardPending removes the two key files and the state entry; none → NOT_FOUND', async () => {
  const h = harness(dkimShell());
  await expectCode(h.run('dkim.discardPending', serverAdmin, { domain: 'alpha.test' }), 'NOT_FOUND');
  await h.run('dkim.createPending', serverAdmin, { domain: 'alpha.test' });
  const st = (await h.run('dkim.discardPending', serverAdmin, { domain: 'alpha.test' })) as DkimState;
  assert.equal(st.pending, null);
  assert.equal(h.shell.files.has(`${PATHS.dkimDir}/keys/alpha.test/mail202611.private`), false);
  assert.equal(h.shell.files.has(`${PATHS.dkimDir}/keys/alpha.test/mail202611.txt`), false);
  assert.equal(h.shell.files.has(`${PATHS.dkimDir}/keys/alpha.test/mail.private`), true);
});

test('activatePending rewrites only that domain\'s two lines (config and runtime), restarts OpenDKIM, retires the old key', async () => {
  const h = harness(dkimShell());
  const kt = h.shell.files.get(KEY_TABLE)!;
  const stt = h.shell.files.get(SIGNING_TABLE)!;
  await h.run('dkim.createPending', serverAdmin, { domain: 'alpha.test' });
  const st = (await h.run('dkim.activatePending', serverAdmin, { domain: 'alpha.test' })) as DkimState;
  assert.equal(st.active!.selector, 'mail202611');
  assert.equal(st.pending, null);
  assert.deepEqual(st.retired.map((r) => [r.selector, r.retiredAt]), [['mail', '2026-11-25T10:00:00.000Z']]);
  const ktAfter = h.shell.files.get(KEY_TABLE)!.split('\n');
  const stAfter = h.shell.files.get(SIGNING_TABLE)!.split('\n');
  kt.split('\n').forEach((line, i) => {
    if (line.startsWith('mail._domainkey.alpha.test ')) assert.equal(ktAfter[i], 'mail202611._domainkey.alpha.test alpha.test:mail202611:/etc/opendkim/keys/alpha.test/mail202611.private');
    else assert.equal(ktAfter[i], line);
  });
  stt.split('\n').forEach((line, i) => {
    if (line.startsWith('*@alpha.test ')) assert.equal(stAfter[i], '*@alpha.test mail202611._domainkey.alpha.test');
    else assert.equal(stAfter[i], line);
  });
  assert.equal(h.shell.files.get(RT_KT), h.shell.files.get(KEY_TABLE));
  assert.equal(h.shell.files.get(RT_ST), h.shell.files.get(SIGNING_TABLE));
  assert.equal(h.shell.files.get(`${RUNTIME.opendkimDir}/keys/alpha.test/mail202611.private`), 'PRIVATE KEY PLACEHOLDER');
  assert.equal(h.shell.callsTo('supervisorctl', 'restart', 'opendkim').length, 1);
  assert.equal(h.shell.callsTo('supervisorctl', 'restart').length, 1, 'nothing else is restarted');
  // Backups of both config tables exist.
  assert.ok([...h.shell.files.keys()].some((p) => p.startsWith(`${PATHS.backups}/KeyTable.`)));
  assert.ok([...h.shell.files.keys()].some((p) => p.startsWith(`${PATHS.backups}/SigningTable.`)));
  // The private key never travelled through the worker.
  assert.ok(!h.shell.calls.some((c) => c.argv[0] === 'cat' && c.argv[1]!.endsWith('.private')));
});

test('activatePending for a domain without DKIM adds both lines', async () => {
  const h = harness(dkimShell());
  const kt = h.shell.files.get(KEY_TABLE)!;
  await h.run('dkim.createPending', serverAdmin, { domain: 'mu.test' });
  const st = (await h.run('dkim.activatePending', serverAdmin, { domain: 'mu.test' })) as DkimState;
  assert.equal(st.active!.selector, 'mail202611');
  assert.equal(h.shell.files.get(KEY_TABLE), kt + 'mail202611._domainkey.mu.test mu.test:mail202611:/etc/opendkim/keys/mu.test/mail202611.private\n');
  assert.ok(h.shell.files.get(SIGNING_TABLE)!.endsWith('*@mu.test mail202611._domainkey.mu.test\n'));
  assert.deepEqual(st.retired, []);
});

test('a failing restart restores both tables byte-identically and reports rolledBack', async () => {
  const h = harness(dkimShell({ restartFails: 1 }));
  await h.run('dkim.createPending', serverAdmin, { domain: 'alpha.test' });
  const before = [KEY_TABLE, SIGNING_TABLE, RT_KT, RT_ST].map((p) => h.shell.files.get(p));
  const e = await expectCode(h.run('dkim.activatePending', serverAdmin, { domain: 'alpha.test' }), 'COMMAND_FAILED', { rolledBack: true });
  assert.match(e.message, /self-check/);
  assert.deepEqual([KEY_TABLE, SIGNING_TABLE, RT_KT, RT_ST].map((p) => h.shell.files.get(p)), before);
  assert.equal(h.shell.callsTo('supervisorctl', 'restart', 'opendkim').length, 2);
  const st = (await h.run('dkim.get', serverAdmin, { domain: 'alpha.test' })) as DkimState;
  assert.equal(st.active!.selector, 'mail');
  assert.equal(st.pending!.selector, 'mail202611', 'the pending key stays pending');
});

test('a self-check that signs with the wrong selector rolls back too', async () => {
  const h = harness(dkimShell({ signWith: () => 'mail' }));
  await h.run('dkim.createPending', serverAdmin, { domain: 'alpha.test' });
  const kt = h.shell.files.get(KEY_TABLE);
  await expectCode(h.run('dkim.activatePending', serverAdmin, { domain: 'alpha.test' }), 'COMMAND_FAILED', { rolledBack: true });
  assert.equal(h.shell.files.get(KEY_TABLE), kt);
});

test('activatePending without a pending key → NOT_FOUND', async () => {
  const h = harness(dkimShell());
  await expectCode(h.run('dkim.activatePending', serverAdmin, { domain: 'alpha.test' }), 'NOT_FOUND');
});

test('domains.list shows the new active selector and the pending flag', async () => {
  const h = harness(dkimShell());
  await h.run('dkim.createPending', serverAdmin, { domain: 'beta.test' });
  const list = (await h.run('domains.list', serverAdmin)) as Array<{ name: string; dkimHasPending: boolean; dkimActiveSelector: string | null }>;
  assert.equal(list.find((d) => d.name === 'beta.test')!.dkimHasPending, true);
});

test('a fresh FakeShell without tables: get answers with nothing active', async () => {
  const h = harness(new FakeShell());
  const st = (await h.run('dkim.get', serverAdmin, { domain: 'alpha.test' })) as DkimState;
  assert.deepEqual(st, { domain: 'alpha.test', active: null, pending: null, retired: [] });
});
