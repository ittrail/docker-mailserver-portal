import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSpf } from '../../src/dns/spf.js';
import { FakeDns, MAIL_HOST, MAIL_IP } from '../fake-dns.js';

function dns(): FakeDns {
  const d = new FakeDns();
  d.setTxt(MAIL_HOST, 'v=spf1 a -all');
  d.setAddresses(MAIL_HOST, MAIL_IP);
  d.setTxt('mail.multi.test', 'v=spf1 ip4:198.51.100.77 -all');
  return d;
}

test("the operator's record: mx1 allowed through its include, ~all", async () => {
  const d = dns().setTxt('a.test', `v=spf1 include:mail.multi.test include:${MAIL_HOST} ~all`);
  assert.deepEqual(await evaluateSpf('a.test', MAIL_IP, d), { outcome: 'pass', all: '~', lookups: 3 });
});

test('ip4 with a prefix, ip6, a and mx are evaluated', async () => {
  const d = dns();
  d.setTxt('b.test', 'v=spf1 ip4:203.0.113.0/24 -all');
  assert.deepEqual(await evaluateSpf('b.test', MAIL_IP, d), { outcome: 'pass', all: '-', lookups: 0 });
  d.setTxt('c.test', 'v=spf1 ip4:203.0.112.0/24 ip6:2001:db8::/32 -all');
  assert.equal((await evaluateSpf('c.test', MAIL_IP, d)).outcome, 'fail');
  assert.equal((await evaluateSpf('c.test', '2001:db8::25', d)).outcome, 'pass');
  d.setTxt('d.test', 'v=spf1 a:mx1.central.test/32 ~all');
  assert.equal((await evaluateSpf('d.test', MAIL_IP, d)).outcome, 'pass');
  d.setTxt('e.test', 'v=spf1 mx -all').setMx('e.test', [10, MAIL_HOST]);
  assert.deepEqual(await evaluateSpf('e.test', MAIL_IP, d), { outcome: 'pass', all: '-', lookups: 1 });
  d.setTxt('f.test', 'v=spf1 a ?all').setAddresses('f.test', '198.51.100.9');
  assert.deepEqual(await evaluateSpf('f.test', MAIL_IP, d), { outcome: 'neutral', all: '?', lookups: 1 });
});

test('qualifiers, a missing all, +all, capitals and unrelated TXT records', async () => {
  const d = dns();
  d.setTxt('g.test', `v=spf1 include:${MAIL_HOST}`);
  assert.deepEqual(await evaluateSpf('g.test', MAIL_IP, d), { outcome: 'pass', all: null, lookups: 2 });
  d.setTxt('h.test', 'v=spf1 +all');
  assert.deepEqual(await evaluateSpf('h.test', MAIL_IP, d), { outcome: 'pass', all: '+', lookups: 0 });
  d.setTxt('i.test', 'V=SPF1 IP4:203.0.113.24 -ALL', 'v=spf1x is not a record', 'something else');
  assert.deepEqual(await evaluateSpf('i.test', MAIL_IP, d), { outcome: 'pass', all: '-', lookups: 0 });
  d.setTxt('j.test', 'v=spf1 ~ip4:203.0.113.24 -all');
  assert.equal((await evaluateSpf('j.test', MAIL_IP, d)).outcome, 'softfail');
});

test('none, two records, and a broken record', async () => {
  const d = dns();
  d.setTxt('k.test', 'hello');
  assert.equal((await evaluateSpf('k.test', MAIL_IP, d)).outcome, 'none');
  assert.equal((await evaluateSpf('nothing.test', MAIL_IP, d)).outcome, 'none');
  d.setTxt('l.test', 'v=spf1 -all', `v=spf1 include:${MAIL_HOST} -all`);
  assert.equal((await evaluateSpf('l.test', MAIL_IP, d)).outcome, 'multiple');
  d.setTxt('m.test', 'v=spf1 ip4:not-an-ip -all');
  assert.equal((await evaluateSpf('m.test', MAIL_IP, d)).outcome, 'permerror');
  d.setTxt('n.test', 'v=spf1 include:missing.test -all');
  assert.equal((await evaluateSpf('n.test', MAIL_IP, d)).outcome, 'permerror', 'an include without a record');
});

test('redirect= is followed; an include chain of 11 stops with permerror', async () => {
  const d = dns();
  d.setTxt('o.test', 'v=spf1 redirect=_spf.o.test').setTxt('_spf.o.test', `v=spf1 include:${MAIL_HOST} -all`);
  assert.deepEqual(await evaluateSpf('o.test', MAIL_IP, d), { outcome: 'pass', all: '-', lookups: 3 });
  for (let i = 0; i < 11; i++) d.setTxt(`c${i}.chain.test`, `v=spf1 include:c${i + 1}.chain.test -all`);
  d.setTxt('c11.chain.test', `v=spf1 include:${MAIL_HOST} -all`);
  const r = await evaluateSpf('c0.chain.test', MAIL_IP, d);
  assert.equal(r.outcome, 'permerror');
  assert.ok(r.lookups > 10);
  // exists and ptr count as lookups without matching
  d.setTxt('p.test', 'v=spf1 exists:%{i}.x.test ptr ip4:203.0.113.24 -all');
  assert.deepEqual(await evaluateSpf('p.test', MAIL_IP, d), { outcome: 'pass', all: '-', lookups: 2 });
});

test('a resolver that does not answer gives temperror, not an exception', async () => {
  const d = dns().setTxt('q.test', `v=spf1 include:${MAIL_HOST} -all`);
  d.down.add('192.0.2.53');
  assert.equal((await evaluateSpf('q.test', MAIL_IP, d)).outcome, 'temperror');
});
