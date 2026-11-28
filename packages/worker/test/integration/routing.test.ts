/**
 * Contract 1.1.0 on the real image: MailboxInfo.redirectedTo (docs/dms-notes.md F5), identity
 * lines through alias.addTarget, AliasInfo.loginPasswordOf (F11).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AliasInfo, MailboxInfo } from '@mailadmin/contract';
import { PATHS } from '../../src/mailserver/paths.js';
import { SENDER, admin, deliver, integration, maildir, sleep, uid, waitForMail } from './helpers.js';

const i = integration();
const CATCH_ALL_TARGET = 'lea@lambda.test'; // seed: `@lambda.test lea@lambda.test`

async function sendAndFind(to: string): Promise<{ own: boolean; catchAll: boolean }> {
  const s = `itest-route-${uid()}`;
  assert.equal(await deliver(i, SENDER, to, s), 'queued');
  // Poll both mailboxes until the message shows up in either; then look at both once more.
  const deadline = Date.now() + 60_000;
  let own = false;
  let catchAll = false;
  while (!own && !catchAll && Date.now() < deadline) {
    own = (await waitForMail(i, maildir(to), s, 1)) !== null;
    catchAll = (await waitForMail(i, maildir(CATCH_ALL_TARGET), s, 1)) !== null;
    if (!own && !catchAll) await sleep(1000);
  }
  assert.ok(own || catchAll, 'the message was delivered somewhere');
  await sleep(2000); // a second copy (if any) would arrive with the first
  own = (await waitForMail(i, maildir(to), s, 1)) !== null;
  catchAll = (await waitForMail(i, maildir(CATCH_ALL_TARGET), s, 1)) !== null;
  return { own, catchAll };
}

test('redirectedTo and identity lines in a catch-all domain', { timeout: 600_000 }, async (t) => {
  const address = `rd-${uid()}@lambda.test`;
  const virtualBefore = (await i.cat(PATHS.virtual))!;

  await t.test('(a) a new mailbox without its own line reports the catch-all target, and mail really goes there', async () => {
    const info = (await i.run('mailbox.create', admin, { address, password: 'Itest-Route-Pass-1' })) as MailboxInfo;
    assert.deepEqual(info.redirectedTo, [CATCH_ALL_TARGET]);
    assert.deepEqual(((await i.run('mailbox.get', admin, { address })) as MailboxInfo).redirectedTo, [CATCH_ALL_TARGET]);
    assert.deepEqual(await sendAndFind(address), { own: false, catchAll: true });
  });

  await t.test('identity line: addTarget addr → addr is written, mailbox_forward with a local copy; mail now stays in the mailbox', async () => {
    const info = (await i.run('alias.addTarget', admin, { alias: address, target: address })) as AliasInfo;
    assert.equal(info.kind, 'mailbox_forward');
    assert.equal(info.keepsLocalCopy, true);
    assert.equal(info.loginPasswordOf, null);
    const after = (await i.cat(PATHS.virtual))!;
    assert.equal(after, virtualBefore + `${address} ${address}\n`);
    assert.equal(((await i.run('mailbox.get', admin, { address })) as MailboxInfo).redirectedTo, null);
    assert.deepEqual(await sendAndFind(address), { own: true, catchAll: false });
  });

  await t.test('removeTarget of the pair removes the line; mail goes to the catch-all again', async () => {
    const r = (await i.run('alias.removeTarget', admin, { alias: address, target: address })) as { alias: AliasInfo | null };
    assert.equal(r.alias, null);
    assert.equal(await i.cat(PATHS.virtual), virtualBefore);
    assert.deepEqual(((await i.run('mailbox.get', admin, { address })) as MailboxInfo).redirectedTo, [CATCH_ALL_TARGET]);
    assert.deepEqual(await sendAndFind(address), { own: false, catchAll: true });
  });

  await t.test('clean up', async () => {
    await i.run('mailbox.delete', admin, { address });
  });
});

test('(b) loginPasswordOf: frida/ida — the alias login really takes the OTHER mailbox\'s password', { timeout: 600_000 }, async () => {
  const u = uid();
  const frida = `frida${u}@mu.test`;
  const ida = `ida${u}@mu.test`;
  const alias = `info${u}@mu.test`;
  const FRIDA_PW = 'Itest-Frida-Pass-1';
  const IDA_PW = 'Itest-Ida-Pass-2';
  // frida first, so its line comes first in the accounts file; "frida…" contains "ida…".
  await i.run('mailbox.create', admin, { address: frida, password: FRIDA_PW });
  await i.run('mailbox.create', admin, { address: ida, password: IDA_PW });
  try {
    const info = (await i.run('alias.addTarget', admin, { alias, target: ida })) as AliasInfo;
    assert.equal(info.loginPasswordOf, frida);
    const listed = (await i.run('aliases.list', admin, { domain: 'mu.test' })) as AliasInfo[];
    assert.equal(listed.find((a) => a.alias === alias)!.loginPasswordOf, frida);

    // What the image does with it: Dovecot's userdb gets `alias:<frida's hash>:…:home=ida`.
    // The worker waited for "applied"; the userdb is rebuilt in the same detector round.
    let login = await i.sh(['doveadm', 'auth', 'login', '--', alias, FRIDA_PW]);
    for (let n = 0; n < 20 && login.exitCode !== 0; n++) {
      await new Promise((r) => setTimeout(r, 1000));
      login = await i.sh(['doveadm', 'auth', 'login', '--', alias, FRIDA_PW]);
    }
    assert.equal(login.exitCode, 0, login.stdout + login.stderr);
    assert.match(login.stdout + login.stderr, new RegExp(`home=/var/mail/mu\\.test/ida${u}/home`));
    const own = await i.sh(['doveadm', 'auth', 'login', '--', alias, IDA_PW]);
    assert.notEqual(own.exitCode, 0, "ida's own password does NOT open the alias login");
  } finally {
    await i.run('alias.removeTarget', admin, { alias, target: ida }).catch(() => undefined);
    await i.run('mailbox.delete', admin, { address: ida });
    await i.run('mailbox.delete', admin, { address: frida });
  }
});
