import test from 'node:test';
import assert from 'node:assert/strict';
import type { MailboxInfo, TrashItem } from '@mailadmin/contract';
import { PATHS } from '../../src/mailserver/paths.js';
import { SENDER, admin, authOk, deliver, integration, maildir, uid, waitForMail } from './helpers.js';

const i = integration();
const ADDRESS = `it-${uid()}@mu.test`;
const P1 = 'Itest-First-Pass-01';
const P2 = 'Itest-Second-Pass-02';
const P3 = 'Itest-Restored-Pass-03';

test('mailbox life cycle on the real image', { timeout: 900_000 }, async (t) => {
  const virtualBefore = await i.cat(PATHS.virtual);

  await t.test('create → login works, mail arrives', async () => {
    const info = (await i.run('mailbox.create', admin, { address: ADDRESS, password: P1 })) as MailboxInfo;
    assert.equal(info.status, 'active');
    assert.equal(await authOk(i, ADDRESS, P1), true);
    assert.equal(await authOk(i, ADDRESS, 'Itest-Wrong-Pass-00'), false);
    const s = `itest-create-${uid()}`;
    assert.equal(await deliver(i, SENDER, ADDRESS, s), 'queued');
    assert.ok(await waitForMail(i, maildir(ADDRESS), s), 'delivered into the new mailbox');
  });

  await t.test('setPassword → old fails, new works', async () => {
    await i.run('mailbox.setPassword', admin, { address: ADDRESS, password: P2 });
    assert.equal(await authOk(i, ADDRESS, P1), false);
    assert.equal(await authOk(i, ADDRESS, P2), true);
  });

  await t.test('deactivate → no login, mail rejected, mail data untouched; reactivate → old password works again', async () => {
    const before = (await i.sh(['sh', '-c', 'find "$1" -type f | wc -l', 'sh', maildir(ADDRESS)])).stdout.trim();
    const d = (await i.run('mailbox.deactivate', admin, { address: ADDRESS })) as MailboxInfo;
    assert.equal(d.status, 'deactivated');
    assert.equal(await authOk(i, ADDRESS, P2), false);
    assert.equal(await deliver(i, SENDER, ADDRESS, `itest-deact-${uid()}`), 'rejected');
    // STARTTLS first: with the stack's certificate (v0.2) Postfix offers AUTH only after it.
    // swaks marks an error reply `<**` in plain text and `<~*` inside TLS.
    const smtpAuth = await i.sh(['swaks', '--server', '127.0.0.1', '--port', '587', '--tls', '--auth', 'PLAIN', '--auth-user', ADDRESS, '--auth-password', P2, '--from', ADDRESS, '--to', 'mia@mu.test', '--quit-after', 'AUTH']);
    assert.match(smtpAuth.stdout + smtpAuth.stderr, /<[*~]\*\s+535/, 'SMTP AUTH refused');
    const after = (await i.sh(['sh', '-c', 'find "$1" -type f | wc -l', 'sh', maildir(ADDRESS)])).stdout.trim();
    assert.equal(after, before);
    assert.ok((await i.cat(PATHS.deactivated))!.includes(`${ADDRESS}|{SHA512-CRYPT}$6$`));

    const r = (await i.run('mailbox.reactivate', admin, { address: ADDRESS })) as MailboxInfo;
    assert.equal(r.status, 'active');
    assert.equal(await authOk(i, ADDRESS, P2), true);
    const s = `itest-react-${uid()}`;
    assert.equal(await deliver(i, SENDER, ADDRESS, s), 'queued');
    assert.ok(await waitForMail(i, maildir(ADDRESS), s));
  });

  let item: TrashItem;
  await t.test('delete → account gone, mail directory in the trash, aliases unchanged', async () => {
    item = (await i.run('mailbox.delete', admin, { address: ADDRESS })) as TrashItem;
    assert.equal(await authOk(i, ADDRESS, P2), false);
    assert.equal((await i.sh(['test', '-e', maildir(ADDRESS)])).exitCode, 1);
    const inTrash = await i.sh(['sh', '-c', 'grep -rlF itest-create "$1/new" "$1/cur" 2>/dev/null | wc -l', 'sh', `${PATHS.trashDir}/${item.id}/maildir`]);
    assert.equal(inTrash.stdout.trim(), '1');
    assert.equal(await i.cat(PATHS.virtual), virtualBefore);
    assert.ok(item.sizeBytes! > 0);
    const listed = (await i.run('trash.list', admin, { domain: 'mu.test' })) as TrashItem[];
    assert.ok(listed.some((x) => x.id === item.id));
  });

  await t.test('restore → login with the new password, old mail back', async () => {
    const info = (await i.run('mailbox.restore', admin, { trashId: item.id, password: P3 })) as MailboxInfo;
    assert.equal(info.status, 'active');
    assert.equal(await authOk(i, ADDRESS, P3), true);
    const back = await i.sh(['sh', '-c', 'grep -rlF itest-create "$1/new" "$1/cur" 2>/dev/null | wc -l', 'sh', maildir(ADDRESS)]);
    assert.equal(back.stdout.trim(), '1');
    assert.equal((await i.sh(['test', '-e', `${PATHS.trashDir}/${item.id}`])).exitCode, 1);
  });

  await t.test('the mail directory belongs to the vmail user after the round trip', async () => {
    const st = await i.sh(['stat', '-c', '%U:%G', '--', maildir(ADDRESS)]);
    assert.equal(st.stdout.trim(), 'docker:docker');
  });

  await t.test('clean up', async () => {
    await i.run('mailbox.delete', admin, { address: ADDRESS });
  });
});

test('read tasks against the real image', async () => {
  const st = (await i.run('status.get', admin)) as { mailserver: { running: boolean; version: string } };
  assert.equal(st.mailserver.running, true);
  assert.equal(st.mailserver.version, 'v16.0.1');
  const list = (await i.run('mailboxes.list', admin, { domain: 'alpha.test' })) as MailboxInfo[];
  assert.ok(list.some((m) => m.address === 'anna@alpha.test' && m.usedBytes !== null && m.messages !== null));
  const domains = (await i.run('domains.list', admin)) as Array<{ name: string; mailboxes: number; dkimActiveSelector: string | null }>;
  const beta = domains.find((d) => d.name === 'beta.test')!;
  assert.equal(beta.mailboxes, 2);
  assert.equal(beta.dkimActiveSelector, 'mail');
});
