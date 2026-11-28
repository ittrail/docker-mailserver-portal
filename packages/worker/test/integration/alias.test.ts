import test from 'node:test';
import assert from 'node:assert/strict';
import type { AliasInfo } from '@mailadmin/contract';
import { PATHS } from '../../src/mailserver/paths.js';
import { SENDER, admin, deliver, integration, maildir, uid, waitForMail } from './helpers.js';

const i = integration();

test('alias add/remove on the real image: mail arrives, then is rejected; other lines unchanged', { timeout: 600_000 }, async () => {
  const alias = `news-${uid()}@mu.test`;
  const before = (await i.cat(PATHS.virtual))!;
  const info = (await i.run('alias.addTarget', { kind: 'domain_admin', id: 'max@mu.test', domains: ['mu.test'], protectedAddresses: [] }, { alias, target: 'mia@mu.test' })) as AliasInfo;
  assert.deepEqual(info.targets, ['mia@mu.test']);
  const mid = (await i.cat(PATHS.virtual))!;
  assert.ok(mid.startsWith(before.endsWith('\n') ? before : before + '\n'), 'every old line unchanged, in order');
  assert.equal(mid.slice(mid.length - `${alias} mia@mu.test\n`.length), `${alias} mia@mu.test\n`);

  const s = `itest-alias-${uid()}`;
  assert.equal(await deliver(i, SENDER, alias, s), 'queued');
  assert.ok(await waitForMail(i, maildir('mia@mu.test'), s), 'mail to the new alias reached the target');

  const r = (await i.run('alias.removeTarget', admin, { alias, target: 'mia@mu.test' })) as { alias: AliasInfo | null };
  assert.equal(r.alias, null);
  const after = (await i.cat(PATHS.virtual))!;
  assert.equal(after.split('\n').filter((l) => l !== '').join('\n'), before.split('\n').filter((l) => l !== '').join('\n'));
  assert.equal(await deliver(i, SENDER, alias, `itest-alias-gone-${uid()}`), 'rejected');
});

test('a forward on an existing mailbox and the comma line, then back', async () => {
  const before = (await i.cat(PATHS.virtual))!;
  await i.run('alias.addTarget', admin, { alias: 'office@alpha.test', target: 'dora@alpha.test' });
  assert.ok((await i.cat(PATHS.virtual))!.split('\n').includes('office@alpha.test anna@alpha.test,boss@alpha.test,carl@alpha.test,dora@alpha.test'));
  await i.run('alias.removeTarget', admin, { alias: 'office@alpha.test', target: 'dora@alpha.test' });
  assert.equal(await i.cat(PATHS.virtual), before);
});
