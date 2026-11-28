/**
 * Behind a proxy that TRUSTED_PROXIES does not name, every visitor
 * counts as the proxy's address (limits, audit log). The default stays "no proxy", so the
 * portal says so in the log the first time it sees X-Forwarded-For from such a peer.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, rawRequest, type TestApp } from '../helpers.js';

const apps: TestApp[] = [];
after(async () => {
  for (const a of apps) await a.close();
});

async function app(env: Record<string, string> = {}): Promise<TestApp> {
  const a = await startApp({ env });
  apps.push(a);
  return a;
}

const hints = (a: TestApp) => a.logs.filter((l) => l.level === 'warn' && /TRUSTED_PROXIES/.test(l.msg));

test('X-Forwarded-For from a peer that is not trusted: one warn line per process, naming the peer and the variable', async () => {
  const a = await app({ TRUSTED_PROXIES: '' });
  assert.equal((await rawRequest(a.url, '/', { host: 'mailadmin.test' })).status, 200);
  assert.equal(hints(a).length, 0, 'no header, no line');
  await rawRequest(a.url, '/', { host: 'mailadmin.test', headers: { 'x-forwarded-for': '198.51.100.7, 203.0.113.99' } });
  await rawRequest(a.url, '/setup', { host: 'mailadmin.test', headers: { 'x-forwarded-for': '198.51.100.8' } });
  await rawRequest(a.url, '/mail/config-v1.1.xml', { host: 'autoconfig.alpha.test', headers: { 'x-forwarded-for': '198.51.100.9' } });
  const lines = hints(a);
  assert.equal(lines.length, 1, 'once');
  assert.equal(lines[0]!.peer, '127.0.0.1');
  assert.equal(lines[0]!.variable, 'TRUSTED_PROXIES');
  assert.match(lines[0]!.msg, /every visitor counts as this address/);
  for (const raw of a.rawLogs) assert.doesNotMatch(raw, /198\.51\.100|203\.0\.113\.99/, 'no header value of the client');
});

test('a peer TRUSTED_PROXIES names, or a set variable that names another peer', async () => {
  const trusted = await app({ TRUSTED_PROXIES: '127.0.0.1' });
  await rawRequest(trusted.url, '/', { host: 'mailadmin.test', headers: { 'x-forwarded-for': '198.51.100.7' } });
  assert.equal(hints(trusted).length, 0, 'the proxy is named: nothing to say');
  const other = await app({ TRUSTED_PROXIES: '10.255.255.1' });
  await rawRequest(other.url, '/', { host: 'mailadmin.test', headers: { 'x-forwarded-for': '198.51.100.7' } });
  assert.equal(hints(other).length, 1, 'the variable is set, but not to this peer');
  assert.equal(hints(other)[0]!.peer, '127.0.0.1');
});
