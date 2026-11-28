/**
 * The limit of the public setup routes (one limit per client address,
 * default 30 in 15 minutes, above it 429), on portal-alt with RL_SETUP_PER_IP=4 (compose.yaml)
 * and the default window of 900 s. portal-alt keeps its database on a tmpfs, so a restart
 * before each case starts the counters at zero and the domain and signing caches empty.
 *
 * Beyond the limit, autoconfig and autodiscover answer a plain 429 with Retry-After, the Apple
 * form the /setup page with status 429 (`setup-limited`). A limited request reaches no worker:
 * the portal's own log (LOG_LEVEL=debug) names every worker call with the request id of the
 * request that made it, and no call carries the id of a limited request; worker-breaker (behind
 * portal-alt) logs every signature, and none is added by a limited request.
 *
 * Budgets: there is one bucket per route (setup-apple, setup-autoconfig,
 * setup-autodiscover), and the portal counts them apart; the last case pins that.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../lib/env.js';
import { logs } from '../lib/docker.js';
import { HttpClient } from '../lib/http.js';
import { has, PORTAL_ALT_CONTAINER, PORTAL_ALT_URL, restartPortal } from '../lib/portal.js';
import { appleProfile, AUTOCONFIG, AUTOCONFIG_WELL_KNOWN, AUTODISCOVER, autodiscoverRequest } from '../lib/setup.js';

const ALT = PORTAL_ALT_URL;
const LIMIT = 4;
const WINDOW = 900;

interface Line { msg: string; reqId?: string; route?: string | null; status?: number; task?: string; [k: string]: unknown }

/**
 * portal-alt's log lines of the current process only: everything after its last "portal
 * listening" line. `since` alone (whole seconds, one second of margin) also returned the last
 * requests of the case before, made in the second before the restart.
 */
async function altLog(sinceSec: number): Promise<Line[]> {
  const lines = (await logs(PORTAL_ALT_CONTAINER, { since: sinceSec }))
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => {
      try {
        return JSON.parse(l) as Line;
      } catch {
        return null;
      }
    })
    .filter((l): l is Line => l !== null);
  const start = lines.map((l) => l.msg).lastIndexOf('portal listening');
  assert.ok(start >= 0, 'no "portal listening" line since the restart');
  return lines.slice(start + 1);
}

const WORKER_LINES = new Set(['worker call', 'worker refused', 'worker unreachable', 'worker answered something that is no WorkerResponse', 'refused before the worker']);

/** The request lines of a route, in order, and the worker calls made under each request id. */
function requestsOf(lines: Line[], routes: string[]): Array<{ reqId: string; status: number; calls: string[] }> {
  return lines
    .filter((l) => l.msg === 'request' && routes.includes(String(l.route)))
    .map((l) => ({ reqId: String(l.reqId), status: Number(l.status), calls: lines.filter((w) => WORKER_LINES.has(w.msg) && w.reqId === l.reqId).map((w) => `${w.msg} ${w.task ?? ''}`.trim()) }));
}

async function freshAlt(): Promise<number> {
  const since = Math.floor(Date.now() / 1000) - 1;
  await restartPortal(PORTAL_ALT_CONTAINER, ALT);
  return since;
}

const signatures = async () => ((await logs(ENV.workerBreakerContainer)).match(/"profile signed"/g) ?? []).length;

function assertPlain429(r: { status: number; headers: Headers; body: string }, label: string): number {
  assert.equal(r.status, 429, `${label}: status`);
  assert.match(r.headers.get('content-type') ?? '', /^text\/plain/, `${label}: content type`);
  assert.equal(r.body, '429', `${label}: body`);
  assert.equal(r.headers.get('cache-control'), 'no-store', `${label}: Cache-Control`);
  assert.equal(r.headers.getSetCookie().length, 0, `${label}: a cookie`);
  return retryAfter(r.headers, label);
}

function retryAfter(h: Headers, label: string): number {
  const v = h.get('retry-after') ?? '';
  assert.match(v, /^\d+$/, `${label}: Retry-After ${JSON.stringify(v)}`);
  const n = Number(v);
  assert.ok(n >= 1 && n <= WINDOW, `${label}: Retry-After ${n} outside 1..${WINDOW}`);
  return n;
}

test(`POST /setup/apple: ${LIMIT} requests per client address are answered, then the /setup page with status 429 (setup-limited, Retry-After); a limited request asks no worker and signs nothing`, async () => {
  const since = await freshAlt();
  const first = await appleProfile({ address: 'carl@alpha.test' }, { base: ALT });
  assert.notEqual(first.kind, 'page', `the first request gives a profile (status ${first.status})`);
  for (let i = 2; i <= LIMIT; i++) {
    const r = await appleProfile({ address: 'not an address' }, { base: ALT });
    assert.equal(r.status, 200, `#${i}`);
    assert.ok(has(r.bytes.toString('utf8'), 'setup-apple-refused'), `#${i}: refused as usual`);
  }
  const signedBefore = await signatures();
  for (const n of [LIMIT + 1, LIMIT + 2]) {
    const r = await appleProfile({ address: 'carl@alpha.test' }, { base: ALT });
    assert.equal(r.status, 429, `#${n}: status`);
    assert.equal(r.kind, 'page', `#${n}: a profile came back`);
    assert.match(r.headers.get('content-type') ?? '', /^text\/html/);
    assert.equal(r.headers.get('content-disposition'), null);
    const body = r.bytes.toString('utf8');
    assert.ok(has(body, 'setup-limited'), `#${n}: no setup-limited notice`);
    assert.ok(has(body, 'setup-apple-form'), `#${n}: the form is shown again`);
    retryAfter(r.headers, `#${n}`);
  }
  assert.equal(await signatures(), signedBefore, 'worker-breaker signed a profile for a limited request');

  const reqs = requestsOf(await altLog(since), ['/setup/apple']);
  assert.deepEqual(reqs.map((r) => r.status), [200, 200, 200, 200, 429, 429]);
  assert.ok(reqs[0]!.calls.includes('worker call domains.list'), `the first request (cold cache) asked the worker: ${reqs[0]!.calls.join(', ')}`);
  for (const r of reqs.filter((x) => x.status === 429)) assert.deepEqual(r.calls, [], `a limited request reached the worker: ${r.calls.join(', ')}`);
});

test(`autoconfig: both paths share one count; ${LIMIT} answered, then a plain 429 with Retry-After and no worker call — also for a hosted domain whose list was never fetched`, async () => {
  const since = await freshAlt();
  const c = new HttpClient(ALT);
  // malformed addresses: counted, answered 404, no lookup, so the domain list stays unfetched
  for (let i = 1; i <= LIMIT; i++) {
    const r = await c.raw('GET', `${i % 2 ? AUTOCONFIG : AUTOCONFIG_WELL_KNOWN}?emailaddress=${encodeURIComponent('not an address')}`);
    assert.equal(r.status, 404, `#${i}`);
  }
  assertPlain429(await c.raw('GET', `${AUTOCONFIG}?emailaddress=carl%40alpha.test`), `#${LIMIT + 1}`);
  assertPlain429(await c.raw('GET', `${AUTOCONFIG_WELL_KNOWN}?emailaddress=carl%40alpha.test`), `#${LIMIT + 2} (other path)`);
  const reqs = requestsOf(await altLog(since), [AUTOCONFIG, AUTOCONFIG_WELL_KNOWN]);
  assert.deepEqual(reqs.map((r) => r.status), [404, 404, 404, 404, 429, 429]);
  for (const r of reqs) assert.deepEqual(r.calls, [], `a request reached the worker: ${r.calls.join(', ')}`);
});

test(`autodiscover: ${LIMIT} answered, then a plain 429 with Retry-After before the body is read; GET still 405`, async () => {
  const since = await freshAlt();
  const c = new HttpClient(ALT);
  const post = (address: string) => c.raw('POST', AUTODISCOVER, { body: autodiscoverRequest(address), headers: { 'content-type': 'text/xml' } });
  for (let i = 1; i <= LIMIT; i++) assert.equal((await post('notanaddress')).status, 404, `#${i}`);
  assertPlain429(await post('carl@alpha.test'), `#${LIMIT + 1}`);
  assertPlain429(await c.raw('POST', AUTODISCOVER, { body: 'x'.repeat(20_000), headers: { 'content-type': 'text/xml' } }), `#${LIMIT + 2} (over the body limit: still 429, not 413)`);
  const get = await c.raw('GET', AUTODISCOVER);
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST');
  const reqs = requestsOf(await altLog(since), [AUTODISCOVER]);
  assert.deepEqual(reqs.filter((r) => r.status !== 405).map((r) => r.status), [404, 404, 404, 404, 429, 429]);
  for (const r of reqs) assert.deepEqual(r.calls, [], `a request reached the worker: ${r.calls.join(', ')}`);
});

test('the budgets are per route (buckets setup-apple, setup-autoconfig, setup-autodiscover): autoconfig used up, autodiscover and the Apple form still answer, and they do ask the worker', async () => {
  const since = await freshAlt();
  const c = new HttpClient(ALT);
  for (let i = 1; i <= LIMIT; i++) assert.equal((await c.raw('GET', `${AUTOCONFIG}?emailaddress=not-an-address`)).status, 404);
  assertPlain429(await c.raw('GET', `${AUTOCONFIG}?emailaddress=carl%40alpha.test`), 'autoconfig over its limit');
  const ad = await c.raw('POST', AUTODISCOVER, { body: autodiscoverRequest('carl@alpha.test'), headers: { 'content-type': 'text/xml' } });
  assert.equal(ad.status, 200, 'autodiscover after the autoconfig budget is used up');
  const apple = await appleProfile({ address: 'carl@alpha.test' }, { base: ALT });
  assert.notEqual(apple.kind, 'page', `the Apple form after the autoconfig budget is used up (status ${apple.status})`);
  const lines = await altLog(since);
  const [adReq] = requestsOf(lines, [AUTODISCOVER]);
  assert.ok(adReq?.calls.includes('worker call domains.list'), `autodiscover (cold cache) asked the worker: ${adReq?.calls.join(', ')}`);
});
