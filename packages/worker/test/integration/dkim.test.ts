import test from 'node:test';
import assert from 'node:assert/strict';
import type { DkimState } from '@mailadmin/contract';
import { KEY_TABLE, SIGNING_TABLE } from '../../src/mailserver/dkim.js';
import { admin, deliver, integration, maildir, uid, waitForMail } from './helpers.js';

const i = integration();
const DOMAIN = 'gamma.test';

async function signatureSelector(from: string): Promise<string | null> {
  const s = `itest-dkim-${uid()}`;
  assert.equal(await deliver(i, from, 'mia@mu.test', s), 'queued');
  const file = await waitForMail(i, maildir('mia@mu.test'), s);
  assert.ok(file, 'delivered');
  const r = await i.sh(['sh', '-c', 'sed -n "/^DKIM-Signature:/,/^[^ \t]/p" "$1" | tr -d "\n\t "', 'sh', file!]);
  const m = /;s=([a-z0-9]+);/.exec(r.stdout);
  return m ? m[1]! : null;
}

test('DKIM key change on the real image', { timeout: 600_000 }, async (t) => {
  const tables = async () => [await i.cat(KEY_TABLE), await i.cat(SIGNING_TABLE), await i.cat('/etc/opendkim/KeyTable'), await i.cat('/etc/opendkim/SigningTable')];
  const start = await tables();
  let selector = '';

  await t.test('createPending → tables unchanged, key files exist', async () => {
    const st = (await i.run('dkim.createPending', admin, { domain: DOMAIN })) as DkimState;
    selector = st.pending!.selector;
    assert.match(selector, /^mail\d{6}[a-z]*$/);
    assert.equal(st.pending!.bits, 2048);
    assert.match(st.pending!.dnsValue, /^v=DKIM1; h=sha256; k=rsa; p=[A-Za-z0-9+/]+=*$/);
    assert.equal(st.active!.selector, 'mail');
    assert.deepEqual(await tables(), start);
    assert.equal((await i.sh(['test', '-s', `/tmp/docker-mailserver/opendkim/keys/${DOMAIN}/${selector}.private`])).exitCode, 0);
    assert.equal(await signatureSelector(`it@${DOMAIN}`), 'mail', 'still signing with the old key');
  });

  await t.test('activatePending → mail for the domain is signed with the new selector, another domain still with mail', async () => {
    const st = (await i.run('dkim.activatePending', admin, { domain: DOMAIN })) as DkimState;
    assert.equal(st.active!.selector, selector);
    assert.equal(st.pending, null);
    assert.deepEqual(st.retired.map((r) => r.selector), ['mail']);
    assert.equal(await signatureSelector(`it@${DOMAIN}`), selector);
    assert.equal(await signatureSelector('it@beta.test'), 'mail');
    const [kt, stt] = await tables();
    assert.equal(kt!.split('\n').filter((l) => !l.includes(DOMAIN)).join('\n'), start[0]!.split('\n').filter((l) => !l.includes(DOMAIN)).join('\n'));
    assert.equal(stt!.split('\n').filter((l) => !l.includes(DOMAIN)).join('\n'), start[1]!.split('\n').filter((l) => !l.includes(DOMAIN)).join('\n'));
    // The self-check never produced a message anywhere.
    const leaked = await i.sh(['sh', '-c', 'grep -rlF "mailadmin DKIM self-check" /var/mail | wc -l; postqueue -p | tail -1']);
    assert.match(leaked.stdout, /^0\n/);
  });

  await t.test('createPending again → next selector; discardPending removes its files', async () => {
    const st = (await i.run('dkim.createPending', admin, { domain: DOMAIN })) as DkimState;
    const next = st.pending!.selector;
    assert.notEqual(next, selector);
    const gone = (await i.run('dkim.discardPending', admin, { domain: DOMAIN })) as DkimState;
    assert.equal(gone.pending, null);
    assert.equal((await i.sh(['test', '-e', `/tmp/docker-mailserver/opendkim/keys/${DOMAIN}/${next}.private`])).exitCode, 1);
  });
});
