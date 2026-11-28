import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBanQuery, banQueryString, unban, addPermanentIgnore, removeIgnore, ignoresView, durationParts, parseThresholds, thresholdsDetail } from '../../src/flows/fail2ban.js';
import { FlowError } from '../../src/flows/common.js';
import { flowSetup } from '../flow-helpers.js';

test('filters are trimmed and lower-cased; invalid ones are named; page defaults to 1', () => {
  const ok = parseBanQuery({ ip: ' 203.0.113. ', login: ' Info@Alpha.Test ', domain: 'Alpha.TEST', jail: 'Dovecot', page: '3' });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.query, { ip: '203.0.113.', login: 'info@alpha.test', domain: 'alpha.test', jail: 'dovecot', page: 3 });
  assert.equal(banQueryString(ok.query, 2), '?ip=203.0.113.&login=info%40alpha.test&domain=alpha.test&jail=dovecot&page=2');
  const bad = parseBanQuery({ ip: '203.0.113.5 OR 1=1', login: 'a b', domain: 'no_domain', jail: 'x y', page: 'zwei' });
  assert.deepEqual(bad.errors.sort(), ['domain', 'ip', 'jail', 'login']);
  assert.equal(bad.query.page, 1);
  assert.deepEqual(parseBanQuery({}).query, { page: 1 });
});

test('permanent unban needs a note; the note is stored with who and when; once does not', async () => {
  const s = flowSetup();
  const root = s.server();
  await assert.rejects(unban(s.d, root, '203.0.113.5', 'permanent', '  '), (e: unknown) => e instanceof FlowError && e.code === 'note');
  assert.equal(s.fake.callsOf('fail2ban.unban').length, 0);
  assert.deepEqual((await unban(s.d, root, '203.0.113.5', 'permanent', 'Kunde X, Büro')).unbannedFrom, ['dovecot']);
  const view = await ignoresView(s.d, root);
  const entry = view.permanent.find((p) => p.ip === '203.0.113.5');
  assert.deepEqual(entry?.note, { note: 'Kunde X, Büro', by: 'root@ops.test', at: root.now.toISOString() });
  assert.deepEqual((await unban(s.d, root, '198.51.100.7', 'once', '')).unbannedFrom, ['postfix']);
  await assert.rejects(unban(s.d, root, '198.51.100.0/24', 'once', ''), (e: unknown) => e instanceof FlowError && e.code === 'ip');
});

test('a permanent exception may be an IP or a network up to /16 (IPv4) or /32 (IPv6); wider is refused before the worker', async () => {
  const s = flowSetup();
  const root = s.server();
  for (const wide of ['10.0.0.0/8', '172.16.0.0/12', '2001:db8::/16']) {
    await assert.rejects(addPermanentIgnore(s.d, root, wide, 'Büro'), (e: unknown) => e instanceof FlowError && e.code === 'too_wide', wide);
  }
  await assert.rejects(addPermanentIgnore(s.d, root, 'example.test', 'Büro'), (e: unknown) => e instanceof FlowError && e.code === 'ip');
  await assert.rejects(addPermanentIgnore(s.d, root, '192.0.2.0/24', ''), (e: unknown) => e instanceof FlowError && e.code === 'note');
  assert.equal(s.fake.calls.length, 0);
  await addPermanentIgnore(s.d, root, ' 192.0.2.0/24 ', 'Büro Wien');
  await addPermanentIgnore(s.d, root, '2001:DB8::/32', 'Büro v6');
  assert.deepEqual(s.fake.state.ignores.permanent, ['192.0.2.0/24', '2001:db8::/32']);
  await removeIgnore(s.d, root, '192.0.2.0/24', 'permanent');
  const view = await ignoresView(s.d, root);
  assert.deepEqual(view.permanent.map((p) => p.ip), ['2001:db8::/32']);
  assert.equal(s.d.db.prepare("SELECT count(*) AS n FROM fail2ban_notes WHERE ip = '192.0.2.0/24'").get()!.n, 0, 'the note goes with it');
});

test('thresholds: a duration shows in the largest unit that divides it evenly', () => {
  assert.deepEqual(durationParts(604_800), { amount: 7, unit: 'days' });
  assert.deepEqual(durationParts(15_552_000), { amount: 180, unit: 'days' });
  assert.deepEqual(durationParts(129_600), { amount: 36, unit: 'hours' });
  assert.deepEqual(durationParts(5400), { amount: 90, unit: 'minutes' });
  assert.deepEqual(durationParts(600), { amount: 10, unit: 'minutes' });
  // not a whole minute (the worker may report anything): rounded up to minutes
  assert.deepEqual(durationParts(601), { amount: 11, unit: 'minutes' });
});

test('thresholds: parsed from number and unit, checked against the contract limits, every bad field named', () => {
  const ok = parseThresholds({ maxRetry: ' 6 ', findTime: '7', findUnit: 'days', banTime: '10', banUnit: 'minutes' });
  assert.deepEqual(ok, { ok: true, value: { maxRetry: 6, findTimeSeconds: 604_800, banTimeSeconds: 600 } });
  assert.deepEqual(parseThresholds({ maxRetry: '100', findTime: '30', findUnit: 'days', banTime: '365', banUnit: 'days' }), {
    ok: true,
    value: { maxRetry: 100, findTimeSeconds: 2_592_000, banTimeSeconds: 31_536_000 },
  });
  assert.deepEqual(parseThresholds({ maxRetry: '1', findTime: '721', findUnit: 'hours', banTime: '0', banUnit: 'days' }), { ok: false, fields: ['maxRetry', 'findTime', 'banTime'] });
  assert.deepEqual(parseThresholds({ maxRetry: '2', findTime: '10', findUnit: 'minutes', banTime: '1e3', banUnit: 'minutes' }), { ok: false, fields: ['banTime'] });
  assert.deepEqual(parseThresholds({ maxRetry: '2', findTime: '10', findUnit: 'toString', banTime: '10', banUnit: 'minutes' }), { ok: false, fields: ['findTime'] });
  assert.equal(thresholdsDetail({ maxRetry: 6, findTimeSeconds: 604_800, banTimeSeconds: 604_800 }, { maxRetry: 3, findTimeSeconds: 600, banTimeSeconds: 86_400 }), '6/604800/604800>3/600/86400');
});
