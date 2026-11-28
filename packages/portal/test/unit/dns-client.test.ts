/**
 * The real DNS client against a small DNS server on 127.0.0.1 (no public DNS).
 */
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createSocket, type Socket } from 'node:dgram';
import { createDnsClient } from '../../src/dns/client.js';
import { testConfig } from '../helpers.js';

type Rr = { type: 'TXT'; strings: string[] } | { type: 'MX'; pref: number; host: string } | { type: 'A'; ip: string } | { type: 'CNAME'; host: string };

const ZONE: Record<string, Rr[]> = {
  'a.test': [
    { type: 'TXT', strings: ['v=spf1 ', 'ip4:203.0.113.24 -all'] },
    { type: 'TXT', strings: ['hello'] },
    { type: 'MX', pref: 10, host: 'MX1.Central.test' },
  ],
  'mx1.central.test': [{ type: 'A', ip: '203.0.113.24' }],
  'sel._domainkey.a.test': [{ type: 'CNAME', host: 'key.provider.test' }],
  'key.provider.test': [{ type: 'TXT', strings: ['v=DKIM1; p=', 'ABC'] }],
};
const TYPES: Record<number, Rr['type']> = { 16: 'TXT', 15: 'MX', 1: 'A', 5: 'CNAME' };
const CODES: Record<Rr['type'], number> = { TXT: 16, MX: 15, A: 1, CNAME: 5 };

function encodeName(name: string): Buffer {
  const parts = name.split('.').filter(Boolean).map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l, 'ascii')]));
  return Buffer.concat([...parts, Buffer.from([0])]);
}

function rdata(rr: Rr): Buffer {
  switch (rr.type) {
    case 'TXT':
      return Buffer.concat(rr.strings.map((s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s, 'ascii')])));
    case 'MX':
      return Buffer.concat([Buffer.from([rr.pref >> 8, rr.pref & 255]), encodeName(rr.host)]);
    case 'A':
      return Buffer.from(rr.ip.split('.').map(Number));
    case 'CNAME':
      return encodeName(rr.host);
  }
}

let server: Socket;
let port = 0;
const seen: string[] = [];

before(async () => {
  server = createSocket('udp4');
  server.on('message', (msg, rinfo) => {
    let o = 12;
    const labels: string[] = [];
    while (msg[o]! > 0) {
      labels.push(msg.subarray(o + 1, o + 1 + msg[o]!).toString('ascii'));
      o += msg[o]! + 1;
    }
    const qEnd = o + 5;
    const name = labels.join('.').toLowerCase();
    const qtype = msg.readUInt16BE(o + 1);
    seen.push(`${name}/${qtype}`);
    if (name === 'silent.test') return;
    const rrs = ZONE[name];
    const cname = rrs?.find((r) => r.type === 'CNAME');
    const answers = rrs ? (cname && qtype !== 5 ? [cname] : rrs.filter((r) => r.type === TYPES[qtype])) : [];
    const header = Buffer.alloc(12);
    msg.copy(header, 0, 0, 2);
    header.writeUInt16BE(0x8400 | (msg.readUInt16BE(2) & 0x0100) | (rrs ? 0 : 3), 2);
    header.writeUInt16BE(1, 4);
    header.writeUInt16BE(answers.length, 6);
    const body = answers.map((rr) => {
      const data = rdata(rr);
      const fixed = Buffer.alloc(10);
      fixed.writeUInt16BE(CODES[rr.type], 0);
      fixed.writeUInt16BE(1, 2);
      fixed.writeUInt32BE(60, 4);
      fixed.writeUInt16BE(data.length, 8);
      return Buffer.concat([Buffer.from([0xc0, 0x0c]), fixed, data]);
    });
    server.send(Buffer.concat([header, msg.subarray(12, qEnd), ...body]), rinfo.port, rinfo.address);
  });
  await new Promise<void>((resolve) => server.bind(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(() => server.close());

function client() {
  return createDnsClient(testConfig({ DNS_SERVER_OVERRIDE: `127.0.0.1:${port}` }), { timeoutMs: 300 });
}

test('TXT: the strings of one record are joined; each record stays one entry; the server is named', async () => {
  const r = await client().txt('a.test');
  assert.deepEqual(r.records.sort(), ['hello', 'v=spf1 ip4:203.0.113.24 -all']);
  assert.equal(r.answeredBy, `127.0.0.1:${port}`);
});

test('MX lower-cased without the trailing dot; A records; an unknown name is an empty answer', async () => {
  const c = client();
  assert.deepEqual((await c.mx('a.test')).records, [{ priority: 10, host: 'mx1.central.test' }]);
  assert.deepEqual(await c.addresses('mx1.central.test'), ['203.0.113.24']);
  assert.deepEqual((await c.txt('nx.test')).records, []);
  assert.deepEqual(await c.addresses('nx.test'), []);
});

test('MX: a name that does not exist (NXDOMAIN) says so; a name without MX (NODATA) does not', async () => {
  const c = client();
  const gone = await c.mx('nx.test');
  assert.deepEqual(gone.records, []);
  assert.equal(gone.nxdomain, true);
  const nodata = await c.mx('mx1.central.test');
  assert.deepEqual(nodata.records, []);
  assert.equal(nodata.nxdomain ?? false, false);
  assert.equal((await c.mx('a.test')).nxdomain ?? false, false);
});

test('a CNAME answered without its target is followed', async () => {
  const r = await client().txt('sel._domainkey.a.test', `127.0.0.1:${port}`);
  assert.deepEqual(r.records, ['v=DKIM1; p=ABC']);
});

test('a server that does not answer is an error, not an empty answer; with an override there are no zone nameservers', async () => {
  const c = client();
  const started = Date.now();
  await assert.rejects(c.txt('silent.test'));
  assert.ok(Date.now() - started < 3000);
  assert.deepEqual(await c.nameservers('a.test'), []);
});
