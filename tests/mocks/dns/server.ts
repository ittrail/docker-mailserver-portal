/**
 * Controllable DNS server for the test stack (UDP and TCP on DNS_PORT, HTTP control on
 * CONTROL_PORT). Answers A, AAAA, MX, TXT (multi-string), CNAME and NS from in-memory
 * zones; every name it does not know is NXDOMAIN. It never forwards anything anywhere.
 *
 * Control API (JSON):
 *   GET    /healthz
 *   GET    /zones                 all zones
 *   PUT    /zones/:domain         { records: ZoneRecords }  (replace)
 *   DELETE /zones/:domain
 *   POST   /down                  { down: boolean }  drop every query while true
 *   POST   /reset                 back to the base zones, down=false, query log cleared
 *   GET    /queries               the last 500 queries { ts, client, name, type, rcode }
 */
import dgram from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import { absoluteName, type RecordSet, type ZoneRecords } from '../../lib/dns-types.js';
import { encodeResponse, parseQuery, RCODE, splitTxt, TYPE, TYPE_NAME, type Query, type RR } from './wire.js';

const DNS_PORT = Number(process.env.DNS_PORT ?? 53);
const CONTROL_PORT = Number(process.env.CONTROL_PORT ?? 8053);
const TTL = 1;

/**
 * Always present. Invented content for the names the portal's DNS check needs to
 * resolve (the operator's SPF includes) and a sender domain the mailserver accepts.
 */
const BASE: Record<string, ZoneRecords> = {
  'mx1.example.test': {
    '@': { A: ['203.0.113.24'], TXT: ['v=spf1 ip4:203.0.113.24 -all'] },
  },
  'mail.newsletter.test': {
    '@': { A: ['192.0.2.25'], TXT: ['v=spf1 ip4:192.0.2.25 -all'] },
  },
  'outside.test': {
    '@': { MX: [{ priority: 10, host: 'mx.outside.test' }], TXT: ['v=spf1 ip4:10.231.77.0/24 ~all'] },
    mx: { A: ['192.0.2.10'] },
  },
};

type Zones = Map<string, Map<string, RecordSet>>;
let zones: Zones = new Map();
let down = false;
const queryLog: Array<{ ts: string; client: string; name: string; type: string; rcode: number }> = [];

function load(domain: string, records: ZoneRecords): void {
  const apex = domain.toLowerCase().replace(/\.$/, '');
  const m = new Map<string, RecordSet>();
  for (const [owner, set] of Object.entries(records)) {
    const name = absoluteName(apex, owner);
    m.set(name, { ...(m.get(name) ?? {}), ...set });
  }
  zones.set(apex, m);
}

function reset(): void {
  zones = new Map();
  for (const [d, r] of Object.entries(BASE)) load(d, r);
  down = false;
  queryLog.length = 0;
}

function zoneFor(name: string): { apex: string; names: Map<string, RecordSet> } | null {
  let best: string | null = null;
  for (const apex of zones.keys()) {
    if ((name === apex || name.endsWith(`.${apex}`)) && (best === null || apex.length > best.length)) best = apex;
  }
  return best === null ? null : { apex: best, names: zones.get(best)! };
}

function recordsOf(set: RecordSet, type: number): RR['data'][] {
  switch (type) {
    case TYPE.A:
      return (set.A ?? []).map((value) => ({ type: 'A' as const, value }));
    case TYPE.AAAA:
      return (set.AAAA ?? []).map((value) => ({ type: 'AAAA' as const, value }));
    case TYPE.MX:
      return (set.MX ?? []).map((m) => ({ type: 'MX' as const, priority: m.priority, host: m.host }));
    case TYPE.TXT:
      return (set.TXT ?? []).map((t) => ({ type: 'TXT' as const, strings: Array.isArray(t) ? t : splitTxt(t) }));
    case TYPE.NS:
      return (set.NS ?? []).map((value) => ({ type: 'NS' as const, value }));
    case TYPE.CNAME:
      return set.CNAME ? [{ type: 'CNAME' as const, value: set.CNAME }] : [];
    default:
      return [];
  }
}

function answer(q: Query): { rcode: number; answers: RR[]; authority: RR[] } {
  const question = q.questions[0];
  if (!question) return { rcode: RCODE.FORMERR, answers: [], authority: [] };
  let name = question.name.toLowerCase().replace(/\.$/, '');
  const answers: RR[] = [];
  let first = true;
  for (let hops = 0; hops < 8; hops++) {
    const zone = zoneFor(name);
    const set = zone?.names.get(name);
    if (!zone || !set) {
      if (answers.length) return { rcode: RCODE.NOERROR, answers, authority: [] };
      const authority: RR[] = zone
        ? [{ name: zone.apex, ttl: TTL, data: { type: 'SOA', mname: `ns1.${zone.apex}`, rname: `hostmaster.${zone.apex}`, serial: 1, minimum: TTL } }]
        : [];
      // A name below a known zone that has records further down is an empty non-terminal.
      const ent = zone && [...zone.names.keys()].some((n) => n.endsWith(`.${name}`));
      return { rcode: ent ? RCODE.NOERROR : RCODE.NXDOMAIN, answers: [], authority };
    }
    const owner = first ? null : name;
    if (set.CNAME && question.type !== TYPE.CNAME) {
      answers.push({ name: owner, ttl: TTL, data: { type: 'CNAME', value: set.CNAME } });
      name = set.CNAME.toLowerCase().replace(/\.$/, '');
      first = false;
      continue;
    }
    for (const data of recordsOf(set, question.type)) answers.push({ name: owner, ttl: TTL, data });
    const authority: RR[] =
      answers.length === 0
        ? [{ name: zone.apex, ttl: TTL, data: { type: 'SOA', mname: `ns1.${zone.apex}`, rname: `hostmaster.${zone.apex}`, serial: 1, minimum: TTL } }]
        : [];
    return { rcode: RCODE.NOERROR, answers, authority };
  }
  return { rcode: RCODE.SERVFAIL, answers: [], authority: [] };
}

function handle(buf: Buffer, client: string, maxSize: (q: Query) => number): Buffer | null {
  let q: Query;
  try {
    q = parseQuery(buf);
  } catch {
    return null;
  }
  const question = q.questions[0];
  if (down) {
    queryLog.push({ ts: new Date().toISOString(), client, name: question?.name ?? '', type: TYPE_NAME[question?.type ?? 0] ?? String(question?.type), rcode: -1 });
    if (queryLog.length > 500) queryLog.shift();
    return null;
  }
  const a = answer(q);
  queryLog.push({ ts: new Date().toISOString(), client, name: question?.name ?? '', type: TYPE_NAME[question?.type ?? 0] ?? String(question?.type), rcode: a.rcode });
  if (queryLog.length > 500) queryLog.shift();
  return encodeResponse(q, a.rcode, a.answers, a.authority, maxSize(q));
}

function startDns(): void {
  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, rinfo) => {
    const res = handle(msg, rinfo.address, (q) => Math.max(512, q.ednsSize ?? 512));
    if (res) udp.send(res, rinfo.port, rinfo.address);
  });
  udp.bind(DNS_PORT, '0.0.0.0');

  const tcp = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 2) {
        const len = buf.readUInt16BE(0);
        if (buf.length < 2 + len) break;
        const msg = buf.subarray(2, 2 + len);
        buf = buf.subarray(2 + len);
        const res = handle(msg, sock.remoteAddress ?? '', () => 65535);
        if (res) {
          const l = Buffer.alloc(2);
          l.writeUInt16BE(res.length);
          sock.write(Buffer.concat([l, res]));
        }
      }
    });
    sock.on('error', () => sock.destroy());
  });
  tcp.listen(DNS_PORT, '0.0.0.0');
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
  res.end(s);
}

function startControl(): void {
  http
    .createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        try {
          const url = new URL(req.url ?? '/', 'http://dns');
          const body = chunks.length ? (JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>) : {};
          const zm = /^\/zones\/([^/]+)$/.exec(url.pathname);
          if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true });
          if (req.method === 'GET' && url.pathname === '/zones') {
            return json(res, 200, Object.fromEntries([...zones].map(([apex, m]) => [apex, Object.fromEntries(m)])));
          }
          if (req.method === 'PUT' && zm?.[1]) {
            load(decodeURIComponent(zm[1]), (body.records ?? {}) as ZoneRecords);
            return json(res, 200, { ok: true });
          }
          if (req.method === 'DELETE' && zm?.[1]) {
            zones.delete(decodeURIComponent(zm[1]).toLowerCase());
            return json(res, 200, { ok: true });
          }
          if (req.method === 'POST' && url.pathname === '/down') {
            down = body.down === true;
            return json(res, 200, { ok: true, down });
          }
          if (req.method === 'POST' && url.pathname === '/reset') {
            reset();
            return json(res, 200, { ok: true });
          }
          if (req.method === 'GET' && url.pathname === '/queries') return json(res, 200, queryLog);
          return json(res, 404, { error: 'not found' });
        } catch (e) {
          return json(res, 400, { error: String(e) });
        }
      });
    })
    .listen(CONTROL_PORT, '0.0.0.0');
}

reset();
startDns();
startControl();
console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', msg: 'dns stand-in listening', dns: DNS_PORT, control: CONTROL_PORT }));
