import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../../src/log.js';
import { hashPassword, verifyPassword } from '../../src/mailserver/password.js';
import { PATHS } from '../../src/mailserver/paths.js';
import { admin, authOk, integration, uid } from './helpers.js';

const i = integration();
const quiet = createLogger('error', () => undefined);

test('a hash from hashPassword lets Dovecot log in (doveadm auth test)', async () => {
  const address = `pw-${uid()}@mu.test`;
  const password = `-lead 'q' "dq" $d \`b\` \\bs |pipe x`; // shell metacharacters and a leading dash
  await i.run('mailbox.create', admin, { address, password });
  try {
    assert.equal(await authOk(i, address, password), true);
    assert.equal(await authOk(i, address, password + 'x'), false);
    const line = (await i.cat(PATHS.accounts))!.split('\n').find((l) => l.startsWith(address + '|'))!;
    assert.match(line, /^pw-[0-9a-f]{8}@mu\.test\|\{SHA512-CRYPT\}\$6\$[./0-9A-Za-z]{16}\$[./0-9A-Za-z]{86}$/);
  } finally {
    await i.run('mailbox.delete', admin, { address });
  }
});

test('hashes made by the image verify with verifyPassword (doveadm pw, with and without rounds)', async () => {
  for (const args of [[], ['-r', '10000'], ['-r', '5000']]) {
    const r = await i.sh(['doveadm', 'pw', '-s', 'SHA512-CRYPT', ...args, '-p', 'Itest-Image-Pass-1']);
    const stored = r.stdout.trim();
    assert.match(stored, /^\{SHA512-CRYPT\}\$6\$/);
    assert.equal(verifyPassword('Itest-Image-Pass-1', stored, quiet), true, args.join(' '));
    assert.equal(verifyPassword('Itest-Image-Pass-2', stored, quiet), false);
  }
});

test('setup email add (the operator\'s path) → mailbox.verifyPassword is valid; our own hash verifies in Dovecot', async () => {
  const address = `setup-${uid()}@mu.test`;
  const r = await i.sh(['setup', 'email', 'add', address, 'Itest-Setup-Pass-1']);
  assert.equal(r.exitCode, 0, r.stdout + r.stderr);
  try {
    // The image's change detector applies it within a few seconds.
    let valid = false;
    for (let n = 0; n < 30 && !valid; n++) {
      valid = ((await i.run('mailbox.verifyPassword', { kind: 'mailbox', id: address }, { address, password: 'Itest-Setup-Pass-1' })) as { valid: boolean }).valid;
      if (!valid) await new Promise((res) => setTimeout(res, 1000));
    }
    assert.equal(valid, true);
    const wrong = (await i.run('mailbox.verifyPassword', { kind: 'mailbox', id: address }, { address, password: 'Itest-Setup-Pass-2' })) as { valid: boolean };
    assert.equal(wrong.valid, false);
  } finally {
    await i.run('mailbox.delete', admin, { address });
  }
  const own = hashPassword('Itest-Own-Hash-1');
  const check = await i.sh(['doveadm', 'pw', '-t', own, '-p', 'Itest-Own-Hash-1']);
  assert.match(check.stdout + check.stderr, /verified/);
});
