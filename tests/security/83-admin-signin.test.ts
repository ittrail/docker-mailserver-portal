/**
 * `ADMIN_SIGNIN` has no default. portal-min (the required variables
 * only) carries `ADMIN_SIGNIN=stack` and starts; copies of it (lib/docker createLike: no
 * network, removed afterwards) show what an operator sees when the line is missing or wrong,
 * and that each mode asks only for its own settings. Needs the 0.3.0 portal image.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { ENV } from '../lib/env.js';
import { createLike, exec, inspect, logs, remove, start, waitExit } from '../lib/docker.js';
import { PH } from '../lib/v03.js';

const COPY = 'mailadmin-test-portal-min-signin-check';
const SECRETS = ['test-only-worker-token-0123456789abcdef0123', 'ssk_test_mailadmin_min_not_registered_00000', 'Dummy-mailadmin-portal-0001'];
const STACK_ONLY = ['OIDC_ISSUER', 'PLATFORM_URL', 'APP_KEY', 'APP_ID'];

after(async () => {
  await remove(COPY);
});

type Env = string[];
const without = (...names: string[]) => (env: Env) => env.filter((e) => !names.includes(e.split('=')[0]!));
const setting = (pairs: Record<string, string>) => (env: Env) => [...env.filter((e) => !(e.split('=')[0]! in pairs)), ...Object.entries(pairs).map(([k, v]) => `${k}=${v}`)];

async function startCopy(mutate: (env: Env) => Env): Promise<{ exitCode: number; log: string; line: { level: string; msg: string } }> {
  await remove(COPY);
  await createLike(ENV.portalMinContainer, COPY, mutate);
  await start(COPY);
  const exitCode = await waitExit(COPY, 60_000);
  const log = await logs(COPY);
  const lines = log.split('\n').filter((l) => l.trim() !== '');
  assert.equal(lines.length, 1, `one log line expected:\n${log}`);
  for (const secret of SECRETS) assert.equal(log.includes(secret), false, 'a secret value in the log');
  return { exitCode, log, line: JSON.parse(lines[0]!) as { level: string; msg: string } };
}

test('portal-min carries ADMIN_SIGNIN=stack and runs (the minimal profile needs the new line and starts with it)', async () => {
  const info = await inspect(ENV.portalMinContainer);
  assert.ok(info, 'portal-min');
  assert.ok((info.Config.Env as string[]).includes('ADMIN_SIGNIN=stack'), 'ADMIN_SIGNIN=stack in portal-min');
  assert.equal(info.State.Running, true);
  assert.equal((await fetch(`${ENV.portalMinUrl}/healthz`)).status, 200);
});

test('without ADMIN_SIGNIN: exit 1, one log line that names the setting and its three values, and nothing else', async () => {
  const r = await startCopy(without('ADMIN_SIGNIN'));
  assert.equal(r.exitCode, 1);
  assert.equal(r.line.level, 'error');
  assert.match(r.line.msg, /ADMIN_SIGNIN is required: stack, oidc or off/);
  // the other settings are all there: none of them may be named
  for (const other of ['PUBLIC_URL', 'WORKER_TOKEN', 'OIDC_ISSUER', 'PLATFORM_URL', 'APP_KEY', 'SMTP_USER', 'MAIL_SERVER_NAME', 'MAIL_SERVER_IP']) {
    assert.equal(r.line.msg.includes(other), false, `${other} named although it is set: ${r.line.msg}`);
  }
});

test('an unknown value (keycloak): exit 1, the line names the three values', async () => {
  const r = await startCopy(setting({ ADMIN_SIGNIN: 'keycloak' }));
  assert.equal(r.exitCode, 1);
  assert.match(r.line.msg, /ADMIN_SIGNIN must be stack, oidc or off/);
});

test('mode oidc without client id and secret, and without the stack\'s settings: it asks for the two, not for PLATFORM_URL, APP_KEY or APP_ID', async () => {
  const r = await startCopy((env) => setting({ ADMIN_SIGNIN: 'oidc' })(without('OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'PLATFORM_URL', 'APP_KEY', 'APP_ID')(env)));
  assert.equal(r.exitCode, 1);
  assert.match(r.line.msg, /OIDC_CLIENT_ID is required/);
  assert.match(r.line.msg, /OIDC_CLIENT_SECRET is required/);
  for (const name of ['PLATFORM_URL', 'APP_KEY', 'APP_ID', 'OIDC_ISSUER']) assert.equal(r.line.msg.includes(name), false, `mode oidc asked for ${name}: ${r.line.msg}`);
});

test('mode oidc with OIDC_SCOPES lacking email: exit 1, the line names the setting (the portal needs the address from the token)', async () => {
  const r = await startCopy((env) =>
    setting({ ADMIN_SIGNIN: 'oidc', OIDC_CLIENT_ID: 'mailadmin-scope-check', OIDC_CLIENT_SECRET: 'test-only-scope-check-secret-000000', OIDC_SCOPES: 'openid profile' })(without('PLATFORM_URL', 'APP_KEY', 'APP_ID')(env)),
  );
  assert.equal(r.exitCode, 1);
  // portal report and source (config.ts): "must contain openid and email"
  assert.match(r.line.msg, /OIDC_SCOPES must contain openid and email/);
  assert.equal(r.line.msg.includes('test-only-scope-check-secret'), false, 'the client secret in the problem line');
});

test('mode off with the mailbox password and no BOOTSTRAP_SERVER_ADMINS: exit 1, the line names it (nobody could get in)', async () => {
  const r = await startCopy((env) => setting({ ADMIN_SIGNIN: 'off', ADMIN_MAILBOX_SIGNIN: 'on' })(without('BOOTSTRAP_SERVER_ADMINS', ...STACK_ONLY)(env)));
  assert.equal(r.exitCode, 1);
  assert.match(r.line.msg, /BOOTSTRAP_SERVER_ADMINS must name at least one valid address/);
  for (const name of STACK_ONLY) assert.equal(r.line.msg.includes(name), false, `mode off asked for ${name}`);
});

test('both off: the portal starts without any sign-in setting and warns once in its log', async () => {
  await remove(COPY);
  await createLike(ENV.portalMinContainer, COPY, (env) => setting({ ADMIN_SIGNIN: 'off' })(without(...STACK_ONLY)(env)));
  await start(COPY);
  // no network in the copy: it cannot reach the worker, which the portal survives (status page)
  await new Promise((r) => setTimeout(r, 8000));
  const info = await inspect(COPY);
  const log = await logs(COPY);
  assert.equal(info?.State.Running, true, `the portal stopped with both ways off:\n${log}`);
  const warns = log.split('\n').filter((l) => l.trim().startsWith('{')).map((l) => JSON.parse(l) as { level: string; msg: string }).filter((l) => l.level === 'warn');
  // the text read in the source (PH.bothOffWarning), to be confirmed by the portal report
  assert.equal(warns.filter((w) => PH.bothOffWarning.test(w.msg)).length, 1, `not exactly one warning "no admin sign-in is switched on":\n${log}`);
  // portal report: with both ways off every /admin… path answers 404 with admin-not-set-up.
  // The copy has no network, so ask it over its own loopback, under its own host name.
  const host = new URL(ENV.portalMinUrl).hostname;
  const probe = `const h=require('http');let n=0;const out=[];for(const p of ['/admin','/admin/login','/admin/admins']){h.get({host:'127.0.0.1',port:8080,path:p,headers:{host:'${host}'}},(r)=>{let b='';r.on('data',(d)=>{b+=d});r.on('end',()=>{out.push(p+' '+r.statusCode+' '+(b.includes('data-testid="admin-not-set-up"')?'not-set-up':'other'));if(++n===3)console.log(out.sort().join('\\n'))})}).on('error',(e)=>{out.push(p+' error '+e.message);if(++n===3)console.log(out.sort().join('\\n'))})}`;
  const r = await exec(COPY, ['node', '-e', probe], { user: 'node' });
  assert.deepEqual(r.stdout.toString().trim().split('\n'), ['/admin 404 not-set-up', '/admin/admins 404 not-set-up', '/admin/login 404 not-set-up'], r.stderr.toString());
  await remove(COPY);
});
