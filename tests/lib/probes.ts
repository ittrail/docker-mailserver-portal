/**
 * Proof at the mailserver: real IMAP/SMTP logins, real deliveries, and the mailserver's
 * own files. Nothing here asks the worker whether something worked.
 */
import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import { ENV } from './env.js';
import { exec } from './docker.js';
import { lostToClockStep } from './dovecot-log.js';

const DEFAULT_TIMEOUT = 30_000;

function caOption(): { ca?: Buffer } {
  try {
    return { ca: fs.readFileSync(ENV.caFile) };
  } catch {
    return {};
  }
}

/** A line-oriented connection with an upgrade to TLS. */
class LineConn {
  private buf = '';
  private waiters: Array<() => void> = [];
  private closed = false;
  private error: Error | null = null;

  constructor(private sock: net.Socket | tls.TLSSocket, private timeoutMs: number) {
    this.attach(sock);
  }

  private attach(sock: net.Socket | tls.TLSSocket): void {
    sock.setEncoding('latin1');
    sock.on('data', (d: string) => {
      this.buf += d;
      this.wake();
    });
    sock.on('close', () => {
      this.closed = true;
      this.wake();
    });
    sock.on('error', (e: Error) => {
      this.error = e;
      this.wake();
    });
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  async readLine(): Promise<string> {
    const deadline = Date.now() + this.timeoutMs;
    for (;;) {
      const i = this.buf.indexOf('\r\n');
      if (i >= 0) {
        const line = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 2);
        return line;
      }
      if (this.error) throw this.error;
      if (this.closed) throw new Error('connection closed by peer');
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timed out waiting for the server');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  /** An SMTP reply, multi-line aware (`250-…` … `250 …`). */
  async smtpReply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.readLine();
      lines.push(line);
      if (/^\d{3} /.test(line) || /^\d{3}$/.test(line)) {
        return { code: Number(line.slice(0, 3)), text: lines.join('\n') };
      }
    }
  }

  /** Lines up to and including the tagged IMAP response. */
  async imapTagged(tag: string): Promise<{ status: string; text: string }> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.readLine();
      lines.push(line);
      if (line.startsWith(`${tag} `)) {
        return { status: line.slice(tag.length + 1).split(' ')[0] ?? '', text: lines.join('\n') };
      }
    }
  }

  write(s: string): void {
    this.sock.write(s, 'latin1');
  }

  async startTls(servername: string): Promise<void> {
    const plain = this.sock;
    plain.removeAllListeners('data');
    plain.removeAllListeners('close');
    plain.removeAllListeners('error');
    const secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const s = tls.connect({ socket: plain as net.Socket, servername, ...caOption() }, () => resolve(s));
      s.once('error', reject);
    });
    this.sock = secure;
    this.buf = '';
    this.attach(secure);
  }

  close(): void {
    this.sock.destroy();
  }
}

function connectPlain(port: number, timeoutMs: number, host = ENV.mailserverHost): Promise<LineConn> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host, port });
    const t = setTimeout(() => {
      sock.destroy();
      reject(new Error(`connect ${host}:${port} timed out`));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(t);
      resolve(new LineConn(sock, timeoutMs));
    });
    sock.once('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

function connectTls(port: number, timeoutMs: number, host = ENV.mailserverHost): Promise<LineConn> {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port, servername: ENV.mailserverTlsName, ...caOption() });
    const t = setTimeout(() => {
      sock.destroy();
      reject(new Error(`connect ${host}:${port} timed out`));
    }, timeoutMs);
    sock.once('secureConnect', () => {
      clearTimeout(t);
      resolve(new LineConn(sock, timeoutMs));
    });
    sock.once('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
  });
}

function saslPlain(user: string, password: string): string {
  return Buffer.from(`\0${user}\0${password}`, 'utf8').toString('base64');
}

export interface ProbeOptions {
  timeoutMs?: number;
  host?: string;
  /** Submission only: open the session again when the server drops it before AUTH (default true). */
  retryBeforeAuth?: boolean;
}

/**
 * The submission session up to the EHLO after STARTTLS, i.e. everything before AUTH.
 *
 * On this Docker Desktop the VM clock now and then steps back by a second or two
 * (`docs/dms-notes.md` F15). If that happens while Dovecot reloads (every account change
 * triggers one), Dovecot waits before it launches its auth service again. In that moment
 * Postfix's submission smtpd finds no SASL socket ("fatal: no SASL authentication
 * mechanisms"), drops the connection (ECONNRESET) and is throttled for 60 s.
 *
 * Nothing has been sent and no login was tried at that point, so the session is opened again,
 * for up to 90 s. Only a reset, a close or a 421 counts. A timeout or a refusal (a ban) is never
 * retried, and badclient turns the retry off, so ban checks see every failure.
 */
async function openSubmission(opts: ProbeOptions): Promise<LineConn> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    let c: LineConn | undefined;
    try {
      c = await connectPlain(587, opts.timeoutMs ?? 60_000, opts.host);
      await expect(c, 220);
      c.write('EHLO runner.mailadmin.test\r\n');
      await expect(c, 250);
      c.write('STARTTLS\r\n');
      await expect(c, 220);
      await c.startTls(ENV.mailserverTlsName);
      c.write('EHLO runner.mailadmin.test\r\n');
      await expect(c, 250);
      return c;
    } catch (e) {
      c?.close();
      const err = e as NodeJS.ErrnoException;
      const dropped = err.code === 'ECONNRESET' || err.code === 'EPIPE' || /connection closed by peer|got: 421/.test(err.message);
      if (opts.retryBeforeAuth === false || !dropped || Date.now() > deadline) throw e;
      process.stderr.write(`[probe] submission dropped before AUTH (${err.code ?? err.message.split('\n')[0]}), opening it again\n`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

/**
 * A session that the server ends without an answer says nothing by itself: the reason is in
 * Dovecot's log, and that is gone when the run removes the stack. Such an error therefore
 * carries Dovecot's last log lines. The one cause found so far is a clock step
 * (`docs/dms-notes.md` F15, third effect; `imapLogin` below). Any other drop stays an error.
 */
async function withDovecotLog(e: unknown): Promise<unknown> {
  const err = e as NodeJS.ErrnoException;
  const dropped = err?.code === 'ECONNRESET' || err?.code === 'EPIPE' || /connection closed by peer/.test(err?.message ?? '');
  if (!dropped) return e;
  const at = new Date().toISOString();
  try {
    await new Promise((r) => setTimeout(r, 1000)); // Dovecot's own line about the drop comes a moment later
    const r = await exec(ENV.mailserverContainer, ['sh', '-c', 'grep -a " dovecot: " /var/log/mail/mail.log | tail -n 30'], { timeoutMs: 10_000 });
    const lines = r.stdout.toString('utf8').trimEnd();
    return Object.assign(new Error(`${err.message}\nseen at ${at}; Dovecot's last log lines:\n${lines}`, { cause: e }), { code: err.code });
  } catch {
    return e;
  }
}

/**
 * IMAP login (implicit TLS, port 993, AUTHENTICATE PLAIN). true when the server says OK.
 *
 * A session Dovecot drops is an error that carries Dovecot's log lines. One case is tried
 * again, once: the log shows that this login was lost to a clock step of the Docker Desktop
 * VM (`lostToClockStep`; Dovecot had accepted the password and could not start the `imap`
 * process while its master paused). The second attempt is announced on stderr, so the run log
 * shows every such case. Nothing else is retried: no refusal, no timeout, no other drop, and
 * nothing at all with `retryBeforeAuth: false` (badclient).
 */
export async function imapLogin(address: string, password: string, opts: ProbeOptions = {}): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    let c: LineConn | undefined;
    try {
      c = await connectTls(993, opts.timeoutMs ?? DEFAULT_TIMEOUT, opts.host);
      const greet = await c.readLine();
      if (!greet.startsWith('* OK')) throw new Error(`unexpected IMAP greeting: ${greet}`);
      c.write(`a1 AUTHENTICATE PLAIN ${saslPlain(address, password)}\r\n`);
      const r = await c.imapTagged('a1');
      c.write('a2 LOGOUT\r\n');
      return r.status === 'OK';
    } catch (e) {
      const withLog = await withDovecotLog(e);
      const again = attempt === 1 && opts.retryBeforeAuth !== false && withLog !== e && withLog instanceof Error && lostToClockStep(withLog.message, address);
      if (!again) throw withLog;
      process.stderr.write(`[probe] IMAP login of ${address} lost to a clock step (Dovecot: internal login failure while its master paused), logging in again\n`);
      await new Promise((r) => setTimeout(r, 3000));
    } finally {
      c?.close();
    }
  }
}

/** SMTP AUTH on the submission port (587, STARTTLS, AUTH PLAIN). true on 235. */
export async function smtpAuth(address: string, password: string, opts: ProbeOptions = {}): Promise<boolean> {
  const c = await openSubmission({ ...opts, timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT });
  try {
    c.write(`AUTH PLAIN ${saslPlain(address, password)}\r\n`);
    const r = await c.smtpReply();
    c.write('QUIT\r\n');
    return r.code === 235;
  } finally {
    c.close();
  }
}

async function expect(c: LineConn, code: number): Promise<{ code: number; text: string }> {
  const r = await c.smtpReply();
  if (r.code !== code) throw new Error(`expected ${code}, got: ${r.text}`);
  return r;
}

export interface MessageSpec {
  subject: string;
  body?: string;
  headers?: Record<string, string>;
}

function buildMessage(from: string, to: string, spec: MessageSpec): string {
  const id = `${randomBytes(8).toString('hex')}@runner.mailadmin.test`;
  const head: Record<string, string> = {
    From: `<${from}>`,
    To: `<${to}>`,
    Subject: spec.subject,
    Date: new Date().toUTCString().replace('GMT', '+0000'),
    'Message-ID': `<${id}>`,
    'MIME-Version': '1.0',
    'Content-Type': 'text/plain; charset=utf-8',
    ...(spec.headers ?? {}),
  };
  const body = (spec.body ?? `Test message: ${spec.subject}`).split(/\r?\n/).map((l) => (l.startsWith('.') ? `.${l}` : l));
  return `${Object.entries(head).map(([k, v]) => `${k}: ${v}`).join('\r\n')}\r\n\r\n${body.join('\r\n')}\r\n.\r\n`;
}

export interface DeliveryResult {
  accepted: boolean;
  /** The server's last reply: the queue id on success, the rejection otherwise. */
  reply: string;
}

/** Unauthenticated delivery on port 25, as a foreign MTA would do it. */
export async function deliver(
  from: string,
  to: string,
  subject: string,
  opts: ProbeOptions & { body?: string; headers?: Record<string, string> } = {},
): Promise<DeliveryResult> {
  const c = await connectPlain(25, opts.timeoutMs ?? 60_000, opts.host);
  try {
    await expect(c, 220);
    c.write('EHLO mx.outside.test\r\n');
    await expect(c, 250);
    c.write(`MAIL FROM:<${from}>\r\n`);
    const mf = await c.smtpReply();
    if (mf.code !== 250) return { accepted: false, reply: mf.text };
    c.write(`RCPT TO:<${to}>\r\n`);
    const rt = await c.smtpReply();
    if (rt.code !== 250) {
      c.write('QUIT\r\n');
      return { accepted: false, reply: rt.text };
    }
    c.write('DATA\r\n');
    await expect(c, 354);
    c.write(buildMessage(from, to, { subject, body: opts.body, headers: opts.headers }));
    const done = await c.smtpReply();
    c.write('QUIT\r\n');
    return { accepted: done.code === 250, reply: done.text };
  } finally {
    c.close();
  }
}

export interface AnnouncedDelivery {
  /** Where the session ended: refused at MAIL or RCPT, answered after DATA. */
  stage: 'mail' | 'rcpt' | 'data';
  code: number;
  reply: string;
  /** The SIZE limit the server announced in EHLO (null: no SIZE extension). */
  advertisedSize: number | null;
}

/**
 * Unauthenticated delivery on port 25 that announces the message's size
 * (`MAIL FROM:<…> SIZE=<n>`, RFC 1870), as a foreign MTA does. With a size the mailserver's
 * quota policy can refuse at RCPT (552, F17); `deliver` above never announces one, which is the
 * other half of the same check. `sizeBytes` defaults to the size of the message actually sent;
 * `bodyBytes` pads the body to about that many bytes.
 */
export async function deliverAnnounced(
  from: string,
  to: string,
  subject: string,
  opts: ProbeOptions & { sizeBytes?: number; bodyBytes?: number } = {},
): Promise<AnnouncedDelivery> {
  const pad = opts.bodyBytes ? `${'y'.repeat(76)}\n`.repeat(Math.ceil(opts.bodyBytes / 77)) : '';
  const body = opts.bodyBytes ? `${subject}\n${pad}` : undefined;
  const message = buildMessage(from, to, { subject, body });
  const size = opts.sizeBytes ?? Buffer.byteLength(message, 'latin1');
  const c = await connectPlain(25, opts.timeoutMs ?? 60_000, opts.host);
  try {
    await expect(c, 220);
    c.write('EHLO mx.outside.test\r\n');
    const ehlo = await expect(c, 250);
    const sizeLine = /^250[- ]SIZE(?: (\d+))?$/im.exec(ehlo.text);
    const advertisedSize = sizeLine ? Number(sizeLine[1] ?? 0) : null;
    c.write(`MAIL FROM:<${from}> SIZE=${size}\r\n`);
    const mf = await c.smtpReply();
    if (mf.code !== 250) return { stage: 'mail', code: mf.code, reply: mf.text, advertisedSize };
    c.write(`RCPT TO:<${to}>\r\n`);
    const rt = await c.smtpReply();
    if (rt.code !== 250) {
      c.write('QUIT\r\n');
      return { stage: 'rcpt', code: rt.code, reply: rt.text, advertisedSize };
    }
    c.write('DATA\r\n');
    await expect(c, 354);
    c.write(message);
    const done = await c.smtpReply();
    c.write('QUIT\r\n');
    return { stage: 'data', code: done.code, reply: done.text, advertisedSize };
  } finally {
    c.close();
  }
}

/** Authenticated submission on port 587 (STARTTLS, AUTH PLAIN). The envelope sender is the login. */
export async function submit(
  address: string,
  password: string,
  to: string,
  subject: string,
  opts: ProbeOptions & { body?: string; headers?: Record<string, string> } = {},
): Promise<DeliveryResult> {
  const c = await openSubmission(opts);
  try {
    c.write(`AUTH PLAIN ${saslPlain(address, password)}\r\n`);
    const auth = await c.smtpReply();
    if (auth.code !== 235) return { accepted: false, reply: auth.text };
    c.write(`MAIL FROM:<${address}>\r\n`);
    const mf = await c.smtpReply();
    if (mf.code !== 250) return { accepted: false, reply: mf.text };
    c.write(`RCPT TO:<${to}>\r\n`);
    const rt = await c.smtpReply();
    if (rt.code !== 250) return { accepted: false, reply: rt.text };
    c.write('DATA\r\n');
    await expect(c, 354);
    c.write(buildMessage(address, to, { subject, body: opts.body, headers: opts.headers }));
    const done = await c.smtpReply();
    c.write('QUIT\r\n');
    return { accepted: done.code === 250, reply: done.text };
  } finally {
    c.close();
  }
}

export interface StoredMessage {
  /** Maildir folder: '' for INBOX, '.Junk' etc. */
  folder: string;
  file: string;
  subject: string;
  headers: string;
  body: string;
}

/**
 * Reads every message in the Maildir of `address` straight from the mailserver's
 * mail volume (`/var/mail/<domain>/<local>`), INBOX and all folders. Works for a
 * deactivated mailbox too, because it does not go through Dovecot's user database.
 * The Python script is a constant; the directory arrives as an argument.
 */
const READ_MAILDIR = `
import email, email.policy, json, os, sys
root = sys.argv[1]
out = []
if os.path.isdir(root):
    for dirpath, dirnames, filenames in os.walk(root):
        if os.path.basename(dirpath) not in ('cur', 'new'):
            continue
        folder = os.path.relpath(os.path.dirname(dirpath), root)
        folder = '' if folder == '.' else folder
        for name in filenames:
            path = os.path.join(dirpath, name)
            with open(path, 'rb') as fh:
                raw = fh.read()
            msg = email.message_from_bytes(raw, policy=email.policy.default)
            head, _, _ = raw.partition(b'\\n\\n')
            try:
                part = msg.get_body(preferencelist=('plain', 'html'))
                body = part.get_content() if part is not None else ''
            except Exception:
                body = raw.decode('utf-8', 'replace')
            out.append({'folder': folder, 'file': os.path.relpath(path, root), 'mtime': os.path.getmtime(path),
                        'subject': str(msg.get('subject', '')), 'headers': head.decode('utf-8', 'replace'), 'body': body})
out.sort(key=lambda m: m['mtime'])
print(json.dumps(out))
`;

function maildirOf(address: string): string {
  const at = address.lastIndexOf('@');
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (!local || !domain || /[/]|^\.\.?$/.test(local) || /[/]|^\.\.?$/.test(domain)) throw new Error(`bad address ${address}`);
  return `/var/mail/${domain}/${local}`;
}

export async function readMailbox(address: string): Promise<StoredMessage[]> {
  const r = await exec(ENV.mailserverContainer, ['python3', '-c', READ_MAILDIR, maildirOf(address)]);
  if (r.exitCode !== 0) throw new Error(`reading the Maildir of ${address} failed: ${r.stderr.toString()}`);
  const list = JSON.parse(r.stdout.toString('utf8')) as Array<StoredMessage & { mtime: number }>;
  return list.map(({ folder, file, subject, headers, body }) => ({ folder, file, subject, headers, body }));
}

/**
 * Hands deferred mail to delivery again (`postqueue -f`). On this Docker Desktop the VM clock
 * now and then steps back by a second or two; Dovecot then waits that long before it launches
 * services again, an LMTP hand-over in that moment is deferred (4.4.2 "lost connection …
 * while receiving the initial server greeting"), and Postfix would retry only minutes later.
 * The mail waits flush the queue every 10 s, so such a deferral costs seconds, not the test.
 */
export async function flushQueue(): Promise<void> {
  await exec(ENV.mailserverContainer, ['postqueue', '-f']).catch(() => undefined);
}

export async function waitForMail(
  address: string,
  match: (m: { subject: string; body: string; headers: string }) => boolean,
  timeoutMs = 60_000,
): Promise<StoredMessage> {
  const deadline = Date.now() + timeoutMs;
  let flushed = Date.now();
  for (;;) {
    const found = (await readMailbox(address)).find(match);
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`no matching mail for ${address} within ${timeoutMs} ms`);
    if (Date.now() - flushed > 10_000) {
      await flushQueue();
      flushed = Date.now();
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** `cat` a file inside the mailserver container. Decoded as latin1, so it maps byte for byte. */
export async function mailserverFile(path: string): Promise<string> {
  return (await mailserverFileBytes(path)).toString('latin1');
}

export async function mailserverFileBytes(path: string): Promise<Buffer> {
  const r = await exec(ENV.mailserverContainer, ['cat', '--', path]);
  if (r.exitCode !== 0) throw new Error(`cat ${path}: ${r.stderr.toString()}`);
  return r.stdout;
}
