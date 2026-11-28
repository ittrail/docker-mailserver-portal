/**
 * After the whole run (this file runs last; tests/run.sh runs the security suite after the
 * browser suite): no password, token, session id or hash in the logs of any container of
 * the project.
 *
 * What is searched: every password of the seed, the awkward passwords of the contract suite,
 * every secret a test noted while it ran (new passwords, link tokens, session ids; also from
 * the browser suite), the worker token, the app keys, the portal's SMTP password and the
 * client secret the sign-in stand-in handed out; plus any `$6$`/`{SHA512-CRYPT}` hash.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { logs, projectContainers } from '../lib/docker.js';
import { MAILBOXES } from '../lib/fixtures.js';
import { AWKWARD_PASSWORDS } from '../lib/worker.js';
import { secretsSeen } from '../lib/secrets.js';
import { signinControl } from '../lib/signin.js';
import { ENV } from '../lib/env.js';
import { DEX_USERS } from '../lib/dex.js';

const APP_KEYS = [
  'ssk_test_mailadmin_dummy_app_key_0000000000', 'ssk_test_mailadmin_alt_dummy_app_key_00000', 'ssk_test_mailadmin_ro_dummy_app_key_000000', 'ssk_test_mailadmin_min_not_registered_00000',
  // v0.3: portal-both's, and the bait key portal-oidc carries but must never use
  'ssk_test_mailadmin_both_dummy_app_key_0000', 'ssk_test_mailadmin_oidc_bait_app_key_00000',
];
/** Every service tests/run.sh starts for the security suite (profiles pair and minimal); the runner comes on top. */
const SERVICES = ['seed', 'mailserver', 'dns', 'signin', 'edge', 'echo', 'badclient', 'dex', 'worker', 'worker-ro', 'worker-breaker', 'portal', 'portal-alt', 'portal-ro', 'portal-min'];
/** Profile v03: scanned when it runs; if one of them runs, all of them must. */
const V03_SERVICES = ['portal-oidc', 'portal-oidc-ignore', 'portal-dex', 'portal-pw', 'portal-both'];

test('no container log of the project contains a password, a token, a session id or a password hash', async (t) => {
  const state = await signinControl.state();
  const clientSecrets = ((state.clients ?? []) as Array<{ secret?: string }>).map((c) => c.secret ?? '').filter(Boolean);
  const secrets = new Map<string, string>();
  for (const m of MAILBOXES) secrets.set(m.password, `password of ${m.address}`);
  for (const p of AWKWARD_PASSWORDS) secrets.set(p, 'an awkward test password');
  for (const s of secretsSeen()) secrets.set(s, 'a secret noted by a test');
  secrets.set(ENV.workerToken, 'the worker token');
  for (const k of APP_KEYS) secrets.set(k, 'an app key');
  for (const s of clientSecrets) secrets.set(s, 'the OIDC client secret');
  // v0.3: the secrets of mode oidc and the
  // passwords of Dex's static users
  secrets.set(ENV.oidcFixedClientSecret, "the secret of the stand-in's fixed OIDC client");
  secrets.set(ENV.dexClientSecret, 'the Dex client secret');
  for (const u of DEX_USERS) secrets.set(u.password, `the Dex password of ${u.email}`);

  const containers = await projectContainers();
  assert.ok(containers.length >= 10, `containers of the project: ${containers.join(', ')}`);
  const missing = SERVICES.map((s) => `mailadmin-test-${s}-1`).filter((c) => !containers.includes(c));
  assert.deepEqual(missing, [], `services whose log would not be scanned (found: ${containers.join(', ')})`);
  const v03 = V03_SERVICES.map((s) => `mailadmin-test-${s}-1`);
  const v03Running = v03.filter((c) => containers.includes(c));
  if (v03Running.length > 0) assert.deepEqual(v03Running, v03, 'profile v03 runs only in part');
  else t.diagnostic('profile v03 is not running: the logs of its four portals were not scanned');
  const found: string[] = [];
  let bytes = 0;
  for (const c of containers) {
    // the stand-ins print their own test data on purpose; the seed prints nothing secret either, but is checked too
    const text = await logs(c);
    bytes += text.length;
    for (const [secret, what] of secrets) if (secret.length >= 8 && text.includes(secret)) found.push(`${c}: ${what}`);
    if (/\{SHA512-CRYPT\}|\$6\$(rounds=\d+\$)?[./0-9A-Za-z]{8,16}\$[./0-9A-Za-z]{20,}/.test(text)) found.push(`${c}: a SHA512-CRYPT hash`);
    if (/BEGIN (RSA )?PRIVATE KEY/.test(text)) found.push(`${c}: a private key`);
    // v0.3: Dex's static users carry bcrypt hashes (written by the seed into its volume, never printed)
    if (/\$2[aby]\$\d\d\$[./0-9A-Za-z]{53}/.test(text)) found.push(`${c}: a bcrypt hash`);
  }
  t.diagnostic(`${containers.length} containers, ${(bytes / 1024).toFixed(0)} kB of logs, ${secrets.size} secrets searched`);
  assert.deepEqual([...new Set(found)], []);
});
