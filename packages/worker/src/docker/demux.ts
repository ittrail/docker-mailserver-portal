/**
 * Docker's multiplexed attach stream (no TTY): each frame is an 8-byte header
 * [stream, 0, 0, 0, size uint32 big-endian] followed by `size` bytes. Stream 1 is
 * stdout, 2 is stderr (0, stdin echoed, is counted as stdout). Bytes are collected
 * as-is and decoded only at the end, so a character split across frames survives.
 */

const HEADER = 8;
export const DEFAULT_OUTPUT_LIMIT = 64 * 1024 * 1024;

export class Demuxer {
  private readonly out: Buffer[] = [];
  private readonly err: Buffer[] = [];
  private pending: Buffer = Buffer.alloc(0);
  private total = 0;

  constructor(private readonly limit: number = DEFAULT_OUTPUT_LIMIT) {}

  push(chunk: Buffer): void {
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    while (this.pending.length >= HEADER) {
      const size = this.pending.readUInt32BE(4);
      if (this.total + size > this.limit) throw new Error(`Command output exceeds the limit of ${this.limit} bytes`);
      if (this.pending.length < HEADER + size) break;
      const stream = this.pending[0];
      const payload = this.pending.subarray(HEADER, HEADER + size);
      if (size > 0) (stream === 2 ? this.err : this.out).push(Buffer.from(payload));
      this.total += size;
      this.pending = this.pending.subarray(HEADER + size);
    }
  }

  finish(): { stdout: Buffer; stderr: Buffer } {
    if (this.pending.length > 0) throw new Error('Command output stream was truncated');
    return { stdout: Buffer.concat(this.out), stderr: Buffer.concat(this.err) };
  }
}

/** Builds one frame; used by the tests' fake Engine API. */
export function frame(stream: 0 | 1 | 2, payload: string | Buffer): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const header = Buffer.alloc(HEADER);
  header[0] = stream;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}
