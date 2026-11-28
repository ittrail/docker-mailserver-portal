/**
 * TLS edge playing Nginx Proxy Manager: terminates TLS with the test CA's certificate and
 * proxies by Host header, setting the headers NPM's proxy template sets:
 *   Host $host; X-Forwarded-Scheme $scheme; X-Forwarded-Proto $scheme;
 *   X-Forwarded-For $proxy_add_x_forwarded_for; X-Real-IP $remote_addr
 * Port 80 redirects to https like NPM's "Force SSL".
 *
 * EDGE_ROUTES=host=http://upstream:port,host2=http://…
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const routes = new Map<string, URL>();
for (const part of (process.env.EDGE_ROUTES ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
  const [host, target] = part.split('=');
  if (host && target) routes.set(host.toLowerCase(), new URL(target));
}

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']);

function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level: 'info', ...fields }));
}

function proxy(req: http.IncomingMessage, res: http.ServerResponse): void {
  const host = (req.headers.host ?? '').split(':')[0]?.toLowerCase() ?? '';
  const target = routes.get(host);
  if (!target) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('unknown host\n');
    return;
  }
  const client = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
  const headers: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && v !== undefined) headers[k] = v;
  const prior = req.headers['x-forwarded-for'];
  headers['x-forwarded-for'] = prior ? `${Array.isArray(prior) ? prior.join(', ') : prior}, ${client}` : client;
  headers['x-forwarded-proto'] = 'https';
  headers['x-forwarded-scheme'] = 'https';
  headers['x-real-ip'] = client;
  headers.host = req.headers.host ?? host;

  const up = http.request(
    { hostname: target.hostname, port: target.port || 80, method: req.method, path: req.url, headers },
    (upRes) => {
      const h: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(upRes.headers)) if (!HOP.has(k) && v !== undefined) h[k] = v;
      res.writeHead(upRes.statusCode ?? 502, h);
      upRes.pipe(res);
      // Route pattern only, never the URL: paths carry tokens.
      log({ msg: 'proxied', host, method: req.method, status: upRes.statusCode });
    },
  );
  up.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/html' });
      res.end('<html><body><h1>502 Bad Gateway</h1></body></html>\n');
    } else res.destroy();
    log({ msg: 'upstream error', host });
  });
  req.pipe(up);
}

https
  .createServer({ cert: fs.readFileSync(process.env.TLS_CERT ?? '/pki/edge.crt'), key: fs.readFileSync(process.env.TLS_KEY ?? '/pki/edge.key') }, proxy)
  .listen(443, '0.0.0.0');

http
  .createServer((req, res) => {
    res.writeHead(301, { location: `https://${(req.headers.host ?? '').split(':')[0]}${req.url ?? '/'}` });
    res.end();
  })
  .listen(80, '0.0.0.0');

log({ msg: 'edge listening', routes: Object.fromEntries([...routes].map(([h, u]) => [h, u.origin])) });
