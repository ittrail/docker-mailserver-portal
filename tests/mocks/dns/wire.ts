/** DNS wire format (RFC 1035), just enough for an authoritative test server. */
import net from 'node:net';

export const TYPE = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, OPT: 41, ANY: 255 } as const;
export const TYPE_NAME: Record<number, string> = Object.fromEntries(Object.entries(TYPE).map(([k, v]) => [v, k]));
export const RCODE = { NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4, REFUSED: 5 } as const;

export interface Question {
  name: string;
  type: number;
  klass: number;
}

export interface Query {
  id: number;
  flags: number;
  questions: Question[];
  /** UDP payload size from an EDNS0 OPT record, if the client sent one. */
  ednsSize: number | null;
}

function readName(buf: Buffer, offset: number): { name: string; next: number } {
  const labels: string[] = [];
  let pos = offset;
  let jumped = false;
  let next = offset;
  for (let guard = 0; guard < 128; guard++) {
    const len = buf[pos];
    if (len === undefined) throw new Error('truncated name');
    if (len === 0) {
      if (!jumped) next = pos + 1;
      return { name: labels.join('.'), next };
    }
    if ((len & 0xc0) === 0xc0) {
      const ptr = buf.readUInt16BE(pos) & 0x3fff;
      if (!jumped) next = pos + 2;
      jumped = true;
      pos = ptr;
      continue;
    }
    labels.push(buf.toString('latin1', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  throw new Error('name too long');
}

export function parseQuery(buf: Buffer): Query {
  if (buf.length < 12) throw new Error('short packet');
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  const ns = buf.readUInt16BE(8);
  const ar = buf.readUInt16BE(10);
  let pos = 12;
  const questions: Question[] = [];
  for (let i = 0; i < qd; i++) {
    const { name, next } = readName(buf, pos);
    questions.push({ name, type: buf.readUInt16BE(next), klass: buf.readUInt16BE(next + 2) });
    pos = next + 4;
  }
  let ednsSize: number | null = null;
  for (let i = 0; i < an + ns + ar; i++) {
    const { next } = readName(buf, pos);
    const type = buf.readUInt16BE(next);
    const klass = buf.readUInt16BE(next + 2);
    const rdlen = buf.readUInt16BE(next + 8);
    if (type === TYPE.OPT) ednsSize = klass;
    pos = next + 10 + rdlen;
  }
  return { id, flags, questions, ednsSize };
}

export function encodeName(name: string): Buffer {
  const parts = name.replace(/\.$/, '').split('.').filter((l) => l.length > 0);
  const bufs = parts.map((l) => {
    const b = Buffer.from(l, 'latin1');
    if (b.length > 63) throw new Error(`label too long: ${l}`);
    return Buffer.concat([Buffer.from([b.length]), b]);
  });
  return Buffer.concat([...bufs, Buffer.from([0])]);
}

function ipv6Bytes(addr: string): Buffer {
  if (net.isIPv6(addr) === false) throw new Error(`bad IPv6 ${addr}`);
  const [head = '', tail = ''] = addr.split('::');
  const h = head ? head.split(':') : [];
  const t = addr.includes('::') ? (tail ? tail.split(':') : []) : [];
  const groups = addr.includes('::') ? [...h, ...Array(8 - h.length - t.length).fill('0'), ...t] : h;
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g || '0', 16), i * 2));
  return out;
}

/** Split a TXT value into character-strings of at most 255 bytes. */
export function splitTxt(value: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 255) out.push(value.slice(i, i + 255));
  return out.length ? out : [''];
}

export type RData =
  | { type: 'A'; value: string }
  | { type: 'AAAA'; value: string }
  | { type: 'CNAME'; value: string }
  | { type: 'NS'; value: string }
  | { type: 'MX'; priority: number; host: string }
  | { type: 'TXT'; strings: string[] }
  | { type: 'SOA'; mname: string; rname: string; serial: number; minimum: number };

export interface RR {
  /** null = pointer to the question name (keeps the client's spelling and case). */
  name: string | null;
  ttl: number;
  data: RData;
}

function rdata(d: RData): Buffer {
  switch (d.type) {
    case 'A':
      return Buffer.from(d.value.split('.').map(Number));
    case 'AAAA':
      return ipv6Bytes(d.value);
    case 'CNAME':
    case 'NS':
      return encodeName(d.value);
    case 'MX': {
      const p = Buffer.alloc(2);
      p.writeUInt16BE(d.priority);
      return Buffer.concat([p, encodeName(d.host)]);
    }
    case 'TXT':
      return Buffer.concat(
        d.strings.map((s) => {
          const b = Buffer.from(s, 'utf8');
          if (b.length > 255) throw new Error('TXT string over 255 bytes');
          return Buffer.concat([Buffer.from([b.length]), b]);
        }),
      );
    case 'SOA': {
      const nums = Buffer.alloc(20);
      nums.writeUInt32BE(d.serial, 0);
      nums.writeUInt32BE(3600, 4);
      nums.writeUInt32BE(600, 8);
      nums.writeUInt32BE(86400, 12);
      nums.writeUInt32BE(d.minimum, 16);
      return Buffer.concat([encodeName(d.mname), encodeName(d.rname), nums]);
    }
  }
}

function rr(r: RR): Buffer {
  const name = r.name === null ? Buffer.from([0xc0, 0x0c]) : encodeName(r.name);
  const body = rdata(r.data);
  const fixed = Buffer.alloc(10);
  fixed.writeUInt16BE(TYPE[r.data.type], 0);
  fixed.writeUInt16BE(1, 2);
  fixed.writeUInt32BE(r.ttl, 4);
  fixed.writeUInt16BE(body.length, 8);
  return Buffer.concat([name, fixed, body]);
}

export function encodeResponse(
  q: Query,
  rcode: number,
  answers: RR[],
  authority: RR[],
  maxSize: number,
): Buffer {
  const question = q.questions[0];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(q.id, 0);
  // QR=1, opcode copied, AA=1, RD copied, RA=1
  const opcode = q.flags & 0x7800;
  const rd = q.flags & 0x0100;
  const flags = 0x8000 | opcode | 0x0400 | rd | 0x0080 | (rcode & 0xf);
  header.writeUInt16BE(flags, 2);
  header.writeUInt16BE(question ? 1 : 0, 4);
  const qbuf = question
    ? Buffer.concat([encodeName(question.name), Buffer.from([question.type >> 8, question.type & 0xff, 0, 1])])
    : Buffer.alloc(0);
  const opt = q.ednsSize !== null ? Buffer.from([0, 0, 41, 0x04, 0xd0, 0, 0, 0, 0, 0, 0]) : Buffer.alloc(0); // OPT, size 1232
  const ans = answers.map(rr);
  const auth = authority.map(rr);
  header.writeUInt16BE(ans.length, 6);
  header.writeUInt16BE(auth.length, 8);
  header.writeUInt16BE(opt.length ? 1 : 0, 10);
  const full = Buffer.concat([header, qbuf, ...ans, ...auth, opt]);
  if (full.length <= maxSize) return full;
  // Too big for this transport: truncated answer, client retries over TCP.
  header.writeUInt16BE(flags | 0x0200, 2);
  header.writeUInt16BE(0, 6);
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(opt.length ? 1 : 0, 10);
  return Buffer.concat([header, qbuf, opt]);
}
