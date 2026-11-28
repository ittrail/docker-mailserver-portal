/**
 * The example stack of `deploy/`: `deploy/compose.yaml` with the values of `deploy/env.example`.
 *
 * Nothing of it is started here. `tests/run.sh` renders it on the host with
 * `docker compose config` and hands the results to the runner as RESULTS_DIR/compose-check/:
 *
 *   compose.yaml, env.example        the two files as they stand in `deploy/`
 *   portal.package.json,
 *   worker.package.json              the two programs' package files (their versions)
 *   values.env                       an env file with an invented value for every required name
 *   rendered.json|.exit|.err         `config --format json` with values.env
 *   empty.exit|.err                  the same with an env file of no lines
 *   example.exit|.err                the same with env.example as it ships (no value filled in)
 *   missing/<NAME>.exit|.err         the same with values.env less the line of <NAME>
 *
 * The mail server image is compared with the one this test stack runs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ENV } from '../lib/env.js';
import { inspect } from '../lib/docker.js';

const DIR = path.join(ENV.resultsDir, 'compose-check');

interface Service {
  image?: string;
  build?: unknown;
  container_name?: string;
  ports?: Array<{ target: number; published?: string; host_ip?: string }>;
  networks?: Record<string, unknown>;
  volumes?: Array<{ type: string; source?: string; target: string }>;
  cap_drop?: string[];
  cap_add?: string[];
  read_only?: boolean;
  security_opt?: string[];
  user?: string;
  environment?: Record<string, string | null>;
  tmpfs?: string[];
  group_add?: string[];
}
interface Compose {
  services: Record<string, Service>;
  networks?: Record<string, { internal?: boolean }>;
  volumes?: Record<string, unknown>;
}

function read(name: string): string {
  const file = path.join(DIR, name);
  assert.ok(fs.existsSync(file), `${file} is missing: run the security suite through tests/run.sh, which renders the example stack`);
  return fs.readFileSync(file, 'utf8');
}

/** How one `docker compose config` ended: its exit code and what it wrote to stderr. */
function outcome(name: string): { exit: number; err: string } {
  return { exit: Number(read(`${name}.exit`).trim()), err: read(`${name}.err`) };
}

/** The example stack as Compose reads it with a value for every required name. */
function load(): Compose {
  const r = outcome('rendered');
  assert.equal(r.exit, 0, `docker compose config failed for deploy/compose.yaml: ${r.err.trim() || '(no message)'}`);
  return JSON.parse(read('rendered.json')) as Compose;
}

/** `NAME=value` lines of an env file; comment lines and blank lines left out. */
function envLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trimEnd());
    if (m) out[m[1]!] = m[2]!;
  }
  return out;
}

const SOCKET = '/var/run/docker.sock';
const hasSocket = (s: Service): boolean => (s.volumes ?? []).some((v) => v.target === SOCKET || v.source === SOCKET);
const PAIR = ['mailadmin-portal', 'mailadmin-worker'] as const;

/** What the operator must write into the env file: Compose stops without any one of them. */
const REQUIRED_VALUES = ['BOOTSTRAP_SERVER_ADMINS', 'DOCKER_GID', 'MAIL_SERVER_IP', 'MAIL_SERVER_NAME', 'PUBLIC_URL', 'SMTP_FROM', 'SMTP_PASSWORD', 'SMTP_USER', 'WORKER_TOKEN'];

test('example stack: it is valid and whole', async () => {
  const c = load();
  assert.deepEqual(Object.keys(c.services).sort(), ['mailadmin-portal', 'mailadmin-worker', 'mailserver']);
  for (const [name, s] of Object.entries(c.services)) {
    assert.equal(s.build, undefined, `${name}: the example runs published images, it builds nothing`);
    for (const v of s.volumes ?? []) {
      if (v.type === 'volume') assert.ok(v.source && v.source in (c.volumes ?? {}), `${name}: volume ${v.source} is not declared`);
    }
    for (const n of Object.keys(s.networks ?? {})) assert.ok(n in (c.networks ?? {}), `${name}: network ${n} is not declared`);
  }

  // The mail server: named by version and by digest, and both are the ones tested here.
  const image = c.services['mailserver']!.image ?? '';
  const m = /^ghcr\.io\/docker-mailserver\/docker-mailserver:(\d+\.\d+\.\d+)@(sha256:[0-9a-f]{64})$/.exec(image);
  assert.ok(m, `mailserver: image must be ghcr.io/docker-mailserver/docker-mailserver:<x.y.z>@sha256:<digest>, is ${image}`);
  const tested = await inspect(ENV.mailserverContainer);
  assert.ok(tested, `${ENV.mailserverContainer} is not running`);
  const testedImage: string = tested.Config.Image;
  assert.equal(m[2], /@(sha256:[0-9a-f]{64})$/.exec(testedImage)?.[1], `the digest of the example is not the one the test stack runs (${testedImage})`);
  assert.equal(`v${m[1]}`, tested.Config.Labels['org.opencontainers.image.version'], 'the version in the tag is not the version that digest reports about itself');

  // The env file: every name the compose file takes from it stands in env.example. The
  // required ones are lines to fill in; the others (a default, or a setting that is
  // commented out in the compose file) are commented out there too. Nothing else is in it.
  const text = read('compose.yaml');
  const active = text.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
  const names = (s: string, re: RegExp): string[] => [...new Set([...s.matchAll(re)].map((x) => x[1]!))].sort();
  const required = names(active, /\$\{([A-Z][A-Z0-9_]*):\?/g);
  const used = names(text, /\$\{([A-Z][A-Z0-9_]*)/g);
  const example = read('env.example');
  const toFill = envLines(example);
  const offered = names(example, /^#? ?([A-Z][A-Z0-9_]*)=/gm);
  assert.deepEqual(Object.keys(toFill).sort(), required, 'the lines to fill in of env.example are the values the compose file requires');
  for (const [name, value] of Object.entries(toFill)) assert.equal(value, '', `env.example: ${name} ships with a value`);
  assert.deepEqual(offered, used, 'env.example shows exactly the names compose.yaml reads from the env file');
});

test('example stack: the worker has no ports, sits only on mailadmin-internal, that network is internal, and only the worker has the Docker socket', () => {
  const c = load();
  const w = c.services['mailadmin-worker']!;
  assert.equal((w.ports ?? []).length, 0, 'the worker publishes no port');
  assert.deepEqual(Object.keys(w.networks ?? {}), ['mailadmin-internal']);
  assert.equal(c.networks?.['mailadmin-internal']?.internal, true, 'mailadmin-internal is internal: true');
  assert.deepEqual(Object.keys(c.services).filter((name) => hasSocket(c.services[name]!)), ['mailadmin-worker'], 'services with the Docker socket');
  // The socket's group comes from the env file, with no default in the compose file.
  const values = envLines(read('values.env'));
  assert.deepEqual(w.group_add, [values.DOCKER_GID], 'group_add is DOCKER_GID of the env file');
});

test('example stack: the portal has no Docker socket and no mail server volume, is published on 127.0.0.1 only, read-only root, non-root, tmpfs /tmp', () => {
  const c = load();
  const p = c.services['mailadmin-portal']!;
  const ms = c.services['mailserver']!;
  assert.equal(hasSocket(p), false, 'no socket in the portal');
  const msSources = new Set((ms.volumes ?? []).map((v) => v.source).filter(Boolean));
  for (const v of p.volumes ?? []) assert.equal(msSources.has(v.source), false, `the portal mounts the mail server's ${v.source}`);
  const ports = p.ports ?? [];
  assert.deepEqual(ports.map((x) => x.target), [8080], 'one published port, the portal\'s 8080');
  for (const x of ports) assert.equal(x.host_ip, '127.0.0.1', `port ${x.published}:${x.target} is published on ${x.host_ip ?? 'every address'}`);
  assert.equal(p.read_only, true, 'read-only root');
  assert.match(p.user ?? '', /^[1-9]\d*(:[1-9]\d*)?$/, `user must be set and not root, is ${JSON.stringify(p.user)}`);
  assert.ok((p.tmpfs ?? []).some((t) => t === '/tmp' || t.startsWith('/tmp:')), 'tmpfs /tmp');
  assert.ok(Object.keys(p.networks ?? {}).includes('mailadmin-internal'), 'the portal reaches the worker');
});

test('example stack: both drop all capabilities, add none, no-new-privileges; both images are ghcr.io/ittrail/docker-mailserver-portal… at v<version of package.json>, never latest', () => {
  const c = load();
  const NAMES = { 'mailadmin-portal': 'ghcr.io/ittrail/docker-mailserver-portal', 'mailadmin-worker': 'ghcr.io/ittrail/docker-mailserver-portal-worker' } as const;
  const FILES = { 'mailadmin-portal': 'portal.package.json', 'mailadmin-worker': 'worker.package.json' } as const;
  for (const name of PAIR) {
    const s = c.services[name]!;
    assert.deepEqual(s.cap_drop, ['ALL'], `${name}: cap_drop`);
    assert.equal((s.cap_add ?? []).length, 0, `${name}: cap_add`);
    assert.ok((s.security_opt ?? []).some((o) => /^no-new-privileges(:true)?$/.test(o)), `${name}: no-new-privileges`);
    const version = (JSON.parse(read(FILES[name])) as { version: string }).version;
    const image = s.image ?? '';
    // by tag; a digest behind it (as the installation guide shows) is welcome
    assert.equal(image.replace(/@sha256:[0-9a-f]{64}$/, ''), `${NAMES[name]}:v${version}`, `${name}: image`);
  }
  for (const [name, s] of Object.entries(c.services)) {
    const tag = /^[^@]*?(?::([^:/@]+))?(?:@.*)?$/.exec(s.image ?? '')?.[1];
    assert.ok(tag !== undefined && tag !== 'latest', `${name}: image ${s.image} names no fixed version`);
  }
});

/** Every variable the portal reads (packages/portal/src/config.ts, its README "Environment"). */
const PORTAL_VARS = new Set([
  'ADMIN_SIGNIN', 'ADMIN_MAILBOX_SIGNIN', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_SCOPES', 'OIDC_EMAIL_VERIFIED',
  'PUBLIC_URL', 'MAIL_SERVER_NAME', 'MAIL_SERVER_IP', 'WORKER_TOKEN', 'OIDC_ISSUER', 'PLATFORM_URL', 'APP_KEY', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM',
  'PORT', 'DATA_DIR', 'SERVER_LABEL', 'TRUSTED_PROXIES', 'OPERATOR_NAME', 'SIGNIN_NAME', 'WEBMAIL_URL', 'TIME_ZONE',
  'CLIENT_IMAP', 'CLIENT_POP3', 'CLIENT_SMTP', 'CLIENT_SIEVE', 'APPLE_PROFILE_SIGNING', 'RL_SETUP_PER_IP', 'RL_SETUP_WINDOW_SECONDS',
  'WORKER_URL', 'OIDC_DISCOVERY_URL', 'OIDC_TOKEN_ENDPOINT', 'APP_ID', 'BOOTSTRAP_SERVER_ADMINS', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_TLS_SERVERNAME', 'SMTP_TLS_CA_FILE',
  'MAIL_RETRY_DELAYS_SECONDS', 'DNS_SPF_SUGGESTION', 'DNS_DMARC_SUGGESTION', 'DNS_PUBLIC_RESOLVERS', 'DNS_SERVER_OVERRIDE', 'DNS_CHECK_HOUR_UTC',
  'RESET_LINK_TTL_SECONDS', 'ADMIN_LINK_TTL_SECONDS', 'RECOVERY_CONFIRM_TTL_SECONDS', 'MAILBOX_SESSION_SECONDS', 'ADMIN_SESSION_IDLE_SECONDS', 'ADMIN_SESSION_MAX_SECONDS',
  'RL_PASSWORD_PER_ADDRESS', 'RL_PASSWORD_PER_IP', 'RL_PASSWORD_WINDOW_SECONDS', 'RL_LINK_PER_ADDRESS', 'RL_LINK_PER_IP', 'RL_LINK_WINDOW_SECONDS',
  'LOGIN_MIN_RESPONSE_MS', 'AUDIT_RETENTION_DAYS', 'DKIM_RETIRE_REMINDER_DAYS', 'LOG_LEVEL',
]);
/** Required in every sign-in mode. */
const PORTAL_REQUIRED = ['PUBLIC_URL', 'MAIL_SERVER_NAME', 'MAIL_SERVER_IP', 'WORKER_TOKEN', 'ADMIN_SIGNIN', 'SMTP_USER', 'SMTP_PASSWORD', 'SMTP_FROM'];
/** What each mode requires on top, and what it reads of the sign-in settings; a mode ignores the rest. */
const MODES: Record<string, { required: string[]; reads: string[] }> = {
  stack: { required: ['OIDC_ISSUER', 'PLATFORM_URL', 'APP_KEY'], reads: ['OIDC_ISSUER', 'OIDC_DISCOVERY_URL', 'OIDC_TOKEN_ENDPOINT', 'APP_ID', 'PLATFORM_URL', 'APP_KEY'] },
  oidc: { required: ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'], reads: ['OIDC_ISSUER', 'OIDC_DISCOVERY_URL', 'OIDC_TOKEN_ENDPOINT', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'OIDC_SCOPES', 'OIDC_EMAIL_VERIFIED'] },
  // without a sign-in service only the bootstrap addresses get in, so the list must not be empty
  off: { required: ['BOOTSTRAP_SERVER_ADMINS'], reads: [] },
};
const SIGNIN_SETTINGS = new Set(Object.values(MODES).flatMap((m) => m.reads));
/** Every variable the worker reads (packages/worker/src/config.ts, its README). */
const WORKER_VARS = new Set(['WORKER_TOKEN', 'MAILSERVER_CONTAINER', 'PORT', 'DOCKER_SOCKET', 'WORKER_READ_ONLY', 'MAX_DELETES_PER_HOUR', 'TRASH_RETENTION_DAYS', 'BACKUP_KEEP', 'DKIM_KEY_BITS', 'LOG_LEVEL']);

test('example stack: the portal gets every setting its sign-in mode requires and none it does not read; the worker\'s MAILSERVER_CONTAINER is the mail server\'s container_name; WORKER_READ_ONLY is "true"', () => {
  const c = load();
  const p = c.services['mailadmin-portal']!.environment ?? {};
  const w = c.services['mailadmin-worker']!.environment ?? {};
  const ms = c.services['mailserver']!;

  // The one mode that needs no other service: no sign-in service, the mailbox password.
  assert.equal(p.ADMIN_SIGNIN, 'off', 'ADMIN_SIGNIN');
  assert.equal(p.ADMIN_MAILBOX_SIGNIN, 'on', 'ADMIN_MAILBOX_SIGNIN');
  const mode = MODES[p.ADMIN_SIGNIN]!;
  for (const name of [...PORTAL_REQUIRED, ...mode.required]) assert.ok((p[name] ?? '').trim() !== '', `portal: ${name} is required in mode ${p.ADMIN_SIGNIN}`);
  // a misspelt optional variable would be ignored silently, and so would a setting of another mode
  assert.deepEqual(Object.keys(p).filter((k) => !PORTAL_VARS.has(k)), [], 'portal: variables it does not read');
  assert.deepEqual(Object.keys(p).filter((k) => SIGNIN_SETTINGS.has(k) && !mode.reads.includes(k)), [], `portal: settings mode ${p.ADMIN_SIGNIN} does not read`);

  assert.deepEqual(Object.keys(w).filter((k) => !WORKER_VARS.has(k)), [], 'worker: variables it does not read');
  assert.ok((ms.container_name ?? '') !== '', 'the mail server has a fixed container_name');
  assert.equal(w.MAILSERVER_CONTAINER, ms.container_name, 'worker: MAILSERVER_CONTAINER');
  assert.equal(w.WORKER_READ_ONLY, 'true', 'the worker starts read-only');
  // ... and it is the first setting of the worker as the file is written, where nobody overlooks it
  const lines = read('compose.yaml').split('\n');
  const service = lines.findIndex((l) => /^ {2}mailadmin-worker:\s*$/.test(l));
  const env = lines.findIndex((l, i) => i > service && /^ {4}environment:\s*$/.test(l));
  assert.ok(service >= 0 && env > service, 'compose.yaml: mailadmin-worker has an environment block');
  const first = lines.slice(env + 1).find((l) => l.trim() !== '' && !l.trim().startsWith('#'));
  assert.equal(first?.trim(), 'WORKER_READ_ONLY: "true"', 'the first setting of the worker');

  // Both sides hold the same token, and no secret of the pair reaches the mail server.
  const values = envLines(read('values.env'));
  assert.equal(p.WORKER_TOKEN, values.WORKER_TOKEN);
  assert.equal(w.WORKER_TOKEN, values.WORKER_TOKEN);
  const mailserverEnv = JSON.stringify(ms.environment ?? {});
  for (const name of ['WORKER_TOKEN', 'SMTP_PASSWORD']) assert.equal(mailserverEnv.includes(values[name]!), false, `${name} reaches the mail server's environment`);
});

test('example stack: with an empty env file docker compose stops and names the missing value', () => {
  // with every value: it renders (otherwise the cases below would fail for another reason)
  assert.equal(outcome('rendered').exit, 0, 'with a value for every name docker compose config succeeds');

  const names = (err: string): string[] => REQUIRED_VALUES.filter((n) => new RegExp(`\\b${n}\\b`).test(err));
  for (const which of ['empty', 'example']) {
    const r = outcome(which);
    assert.notEqual(r.exit, 0, `${which} env file: docker compose config must fail`);
    assert.ok(names(r.err).length > 0, `${which} env file: the message names no required value: ${r.err.trim()}`);
  }

  // each required value on its own: the others set, this one missing
  const dir = path.join(DIR, 'missing');
  const tried = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.exit')).map((f) => f.slice(0, -'.exit'.length)).sort() : [];
  assert.deepEqual(tried, REQUIRED_VALUES, 'the values the compose file requires (${NAME:?…})');
  for (const name of REQUIRED_VALUES) {
    const r = outcome(`missing/${name}`);
    assert.notEqual(r.exit, 0, `without ${name} docker compose config must fail`);
    assert.deepEqual(names(r.err), [name], `without ${name} the message must name it and no other: ${r.err.trim()}`);
  }
});
