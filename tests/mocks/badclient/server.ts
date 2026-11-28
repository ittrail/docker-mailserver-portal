/**
 * A client at an address fail2ban does NOT ignore (10.231.77.66). The runner asks it over
 * HTTP to make real login attempts against the mailserver, so bans come from genuine
 * failed logins rather than from injected log lines.
 *
 *   POST /attempt { proto: 'imap'|'smtp', user, password, count?, timeoutMs? }
 *        → { results: Array<'ok'|'fail'|'error:<message>'> }
 */
import http from 'node:http';
import { imapLogin, smtpAuth } from '../../lib/probes.js';

const PORT = Number(process.env.PORT ?? 8080);

async function attempt(proto: string, user: string, password: string, timeoutMs: number): Promise<string> {
  try {
    const ok =
      proto === 'smtp' ? await smtpAuth(user, password, { timeoutMs, retryBeforeAuth: false }) : await imapLogin(user, password, { timeoutMs, retryBeforeAuth: false });
    return ok ? 'ok' : 'fail';
  } catch (e) {
    return `error:${(e as Error).message}`;
  }
}

http
  .createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        if (req.method === 'GET' && req.url === '/healthz') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end('{"ok":true}');
        }
        if (req.method !== 'POST' || req.url !== '/attempt') {
          res.writeHead(404);
          return res.end();
        }
        const b = JSON.parse(Buffer.concat(chunks).toString() || '{}') as {
          proto?: string;
          user?: string;
          password?: string;
          count?: number;
          timeoutMs?: number;
        };
        const results: string[] = [];
        for (let i = 0; i < Math.min(b.count ?? 1, 50); i++) {
          results.push(await attempt(b.proto ?? 'imap', b.user ?? '', b.password ?? '', b.timeoutMs ?? 15_000));
        }
        const s = JSON.stringify({ results });
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) });
        res.end(s);
      })().catch((e: unknown) => {
        res.writeHead(500);
        res.end(String(e));
      });
    });
  })
  .listen(PORT, '0.0.0.0');
