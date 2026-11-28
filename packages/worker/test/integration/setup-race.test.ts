/**
 * The operator's `setup email add` running at the same moment as a worker write, on the
 * real image. The compare-and-swap (one exec: hash the live file, then `mv`) must never
 * drop the operator's line: the worker re-reads and re-applies instead.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { accounts, parseAccounts } from '../../src/mailserver/accounts.js';
import { PATHS } from '../../src/mailserver/paths.js';
import { admin, integration, sleep, uid } from './helpers.js';

const i = integration();
const ROUNDS = 20;

test(`setup email add concurrently with a worker write, ${ROUNDS} rounds: no account line is ever lost`, { timeout: 1_200_000 }, async () => {
  const u = uid();
  const before = accounts(parseAccounts((await i.cat(PATHS.accounts))!)).map((a) => a.address);
  const expected = new Set(before);
  const setupFailures: string[] = [];

  for (let n = 0; n < ROUNDS; n++) {
    const op = `op${u}-${n}@mu.test`;
    const wk = `wk${u}-${n}@mu.test`;
    expected.add(op);
    expected.add(wk);
    // Spread the operator's append over the worker's read → write → swap window.
    const delay = Math.floor(Math.random() * 900);
    const [setup] = await Promise.all([
      sleep(delay).then(() => i.sh(['setup', 'email', 'add', op, 'Itest-Setup-Race-1'])),
      i.run('mailbox.create', admin, { address: wk, password: 'Itest-Worker-Race-1' }),
    ]);
    if (setup.exitCode !== 0) setupFailures.push(`${op}: exit ${setup.exitCode} ${setup.stdout}${setup.stderr}`.slice(0, 300));

    const text = (await i.cat(PATHS.accounts))!;
    const now = accounts(parseAccounts(text));
    const have = new Set(now.map((a) => a.address));
    const missing = [...expected].filter((a) => !have.has(a));
    assert.deepEqual(missing, [], `round ${n} (operator delay ${delay} ms): lines lost`);
    // Nothing glued together (docs/dms-notes.md F9): every account line is `address|{SCHEME}hash`.
    for (const a of now) assert.match(a.rest, /^\{[A-Z0-9-]+\}\S+$/, `round ${n}: malformed line for ${a.address}`);
    assert.ok(text.endsWith('\n'));
  }
  assert.deepEqual(setupFailures, []);
  console.log(`# setup-race: ${ROUNDS} rounds, the compare-and-swap refused ${i.stats.staleSwaps} swap(s) and re-applied`);
  // The accounts stay in the throw-away stack; nothing else reads mu.test op…/wk… addresses.
});
