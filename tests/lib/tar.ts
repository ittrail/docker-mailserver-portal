/**
 * The smallest tar the Docker archive API needs: plain files (ustar), no links, no long names.
 * For security/84-db-way-back, which moves one SQLite file between containers.
 */

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, '0') + '\0';
}

function header(name: string, size: number, mode: number, uid: number, gid: number, type: '0' | '5'): Buffer {
  if (Buffer.byteLength(name) > 99) throw new Error(`tar: name too long: ${name}`);
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 'utf8');
  h.write(octal(mode, 8), 100, 'ascii');
  h.write(octal(uid, 8), 108, 'ascii');
  h.write(octal(gid, 8), 116, 'ascii');
  h.write(octal(size, 12), 124, 'ascii');
  h.write(octal(Math.floor(Date.now() / 1000), 12), 136, 'ascii');
  h.write('        ', 148, 'ascii'); // checksum field counts as spaces
  h.write(type, 156, 'ascii');
  h.write('ustar\u000000', 257, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + ' ', 148, 'ascii');
  return h;
}

export interface TarEntry { name: string; data?: Buffer; mode?: number; uid?: number; gid?: number; dir?: boolean }

export function tar(entries: readonly TarEntry[]): Buffer {
  const parts: Buffer[] = [];
  for (const e of entries) {
    const data = e.dir ? Buffer.alloc(0) : (e.data ?? Buffer.alloc(0));
    parts.push(header(e.dir && !e.name.endsWith('/') ? `${e.name}/` : e.name, data.length, e.mode ?? (e.dir ? 0o755 : 0o644), e.uid ?? 0, e.gid ?? 0, e.dir ? '5' : '0'));
    parts.push(data, Buffer.alloc((512 - (data.length % 512)) % 512, 0));
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

/** The first regular file of a tar (what GET /containers/…/archive of one file returns). */
export function firstFile(t: Buffer): { name: string; data: Buffer } {
  for (let off = 0; off + 512 <= t.length; ) {
    const h = t.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(h.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim() || '0', 8);
    const type = String.fromCharCode(h[156] ?? 48);
    const start = off + 512;
    if (type === '0' || type === '\0') return { name, data: Buffer.from(t.subarray(start, start + size)) };
    off = start + Math.ceil(size / 512) * 512;
  }
  throw new Error('tar: no regular file');
}
