import test from 'node:test';
import assert from 'node:assert/strict';
import { createLogger } from '../../src/log.js';
import { hashPassword, sha512Crypt, stats, verifyPassword } from '../../src/mailserver/password.js';
import { PATHS } from '../../src/mailserver/paths.js';
import { harness, mailboxActor, seededShell } from '../helpers.js';

/** Made with the image's glibc crypt(3) (perl); the forms of a hash are in docs/dms-notes.md F10. */
const VECTORS: Array<[string, string]> = [
  ['Hello world!', '$6$saltstring$svn8UoSVapNtMuq1ukKS4tPQd8iKwSMHWjl/O817G3uBnIFNjnQJuesI68u4OTLiBFdcbYEdFCoEOfaS35inz1'],
  ['Hello world!', '$6$rounds=10000$saltstringsaltst$OW1/O6BYHV6BcXZu8QVeXbDWra3Oeqh0sbHbbMCVNSnCM/UrjmM0Dp8vOuZeHBy/YTBmSK6H9qs/y3RnOaw5v.'],
  ['This is just a test', '$6$rounds=5000$toolongsaltstrin$lQ8jolhgVRVhY4b5pZKaysCLi0QBxGoNeKQzQ3glMhwllF7oGDZxUhx1yxdYcz/e1JSbq3y6JMxxl8audkUEm0'],
  ['', '$6$emptysalt$TrI.h19YNad.S.Xw2WEgON9ojBrkXYcCfZrEcOEa9k/Bp5Sw4dxhsyY0KdBJ5Vt2UbEFOMolXqrfnZHc1QRM..'],
  ['x'.repeat(200), '$6$rounds=1000$longpw$I.TraCRKGD9TZtf4DrHj0L3nZmFFJocAdREkU1zt1BvYUANyZsH6ttudkGMfb4hgXWVx329/4udSRHAV9Av4o0'],
  [` -lead 'q' "dq" $d \`b\` \\bs |pipe`, '$6$Sp3c1alChars.x/$KkPDklwRpKtu0iApLQhgW9WtBpDn2gS4zLvdQ8Cr3burhc/ZfyiMBYrULT2gkPaLppVbh.YcEscptPpW8Hyne1'],
];

const quiet = () => createLogger('error', () => undefined);

test('the reference vectors compute exactly', () => {
  for (const [pw, expected] of VECTORS) {
    const settings = expected.slice(0, expected.lastIndexOf('$'));
    assert.equal(sha512Crypt(pw, settings), expected, JSON.stringify(pw));
  }
});

test('vectors verify true with every accepted prefix; one changed character → false', () => {
  for (const [pw, stored] of VECTORS) {
    for (const prefix of ['', '{SHA512-CRYPT}', '{CRYPT}', '{sha512-crypt}']) {
      assert.equal(verifyPassword(pw, prefix + stored, quiet()), true, prefix + JSON.stringify(pw));
    }
    assert.equal(verifyPassword(pw + 'x', stored, quiet()), false);
    if (pw.length > 0) assert.equal(verifyPassword(pw.slice(0, -1) + (pw.endsWith('a') ? 'b' : 'a'), stored, quiet()), false);
    const last = stored.at(-1) === '.' ? '/' : '.';
    assert.equal(verifyPassword(pw, stored.slice(0, -1) + last, quiet()), false);
  }
});

test('hashPassword: {SHA512-CRYPT}$6$, 16-char salt, two calls differ, each verifies', () => {
  const a = hashPassword('Correct-Horse-9');
  const b = hashPassword('Correct-Horse-9');
  assert.match(a, /^\{SHA512-CRYPT\}\$6\$[./0-9A-Za-z]{16}\$[./0-9A-Za-z]{86}$/);
  assert.notEqual(a, b);
  assert.equal(verifyPassword('Correct-Horse-9', a, quiet()), true);
  assert.equal(verifyPassword('Correct-Horse-9', b, quiet()), true);
  assert.equal(verifyPassword('Correct-Horse-8', a, quiet()), false);
});

test('passwords with space, quotes, $, backtick, backslash, | and a leading - hash and verify', () => {
  for (const pw of ['with space inside', "it's-a-pass", 'dq"inside"pw', 'dollar$HOME$1x', 'back`tick`pass', 'back\\slash\\pw', 'pipe|in|the|pw', '-leading-dash-pw', '--help-me-please']) {
    const h = hashPassword(pw);
    assert.equal(verifyPassword(pw, h, quiet()), true, pw);
    assert.ok(!h.includes(pw));
  }
});

test('other schemes and unbounded rounds verify false and log one warning without the hash', () => {
  const lines: string[] = [];
  const log = createLogger('debug', (l) => lines.push(l));
  const stored = ['{BLF-CRYPT}$2y$05$abcdefghijklmnopqrstuuvwxyz0123456789ABCDEFGHIJKLMNOPQ', '{ARGON2ID}$argon2id$v=19$m=65536,t=3,p=1$c2FsdA$aGFzaA', '$5$salt$abc', '{PLAIN}secret-plain', '$6$rounds=900000000$salt$abc', 'garbage'];
  for (const s of stored) {
    lines.length = 0;
    assert.equal(verifyPassword('anything-at-all', s, log), false, s);
    assert.equal(lines.length, 1, s);
    const entry = JSON.parse(lines[0]!);
    assert.equal(entry.level, 'warn');
    assert.ok(!lines[0]!.includes(s.replace(/^\{[^}]*\}/, '').slice(0, 12)), lines[0]);
  }
});

test('each verification computes exactly one hash, also for unsupported schemes', () => {
  const before = stats.computations;
  verifyPassword('x', VECTORS[0]![1], quiet());
  verifyPassword('x', '{PLAIN}x', quiet());
  assert.equal(stats.computations - before, 2);
});

test('mailbox.verifyPassword: right, wrong, unknown, deactivated; one hash each; password never in argv', async () => {
  const sh = seededShell();
  const stored = hashPassword('Anna-Right-Pass-1');
  sh.files.set(PATHS.accounts, sh.files.get(PATHS.accounts)!.replace(/^anna@alpha\.test\|[^\n]*/m, `anna@alpha.test|${stored}`));
  sh.files.set(PATHS.deactivated, `tara@theta.test|${hashPassword('Tara-Old-Pass-12')}\n`);
  const h = harness(sh);
  const cases: Array<[string, string, boolean]> = [
    ['anna@alpha.test', 'Anna-Right-Pass-1', true],
    ['anna@alpha.test', 'Anna-Wrong-Pass-1', false],
    ['ghost@alpha.test', 'Anna-Right-Pass-1', false],
    ['tara@theta.test', 'Tara-Old-Pass-12', false],
  ];
  for (const [address, password, valid] of cases) {
    const before = stats.computations;
    const r = await h.run('mailbox.verifyPassword', mailboxActor(address), { address, password });
    assert.deepEqual(r, { valid }, `${address} ${password}`);
    assert.equal(stats.computations - before, 1, address);
  }
  for (const c of sh.calls) {
    for (const [, password] of cases) {
      assert.ok(!c.argv.some((a) => a.includes(password)), c.argv.join(' '));
      assert.ok(c.stdin === undefined || !c.stdin.includes(password));
    }
  }
  assert.ok(!h.lines.some((l) => l.includes('Anna-Right-Pass-1') || l.includes(stored)));
});

test('mailbox.verifyPassword times are close for wrong, unknown and deactivated', async () => {
  const sh = seededShell();
  sh.files.set(PATHS.accounts, sh.files.get(PATHS.accounts)!.replace(/^anna@alpha\.test\|[^\n]*/m, `anna@alpha.test|${hashPassword('Anna-Right-Pass-1')}`));
  const h = harness(sh);
  const time = async (address: string) => {
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < 5; i++) await h.run('mailbox.verifyPassword', mailboxActor(address), { address, password: 'Some-Wrong-Pass-1' });
    return Number(process.hrtime.bigint() - t0) / 5e6;
  };
  await time('anna@alpha.test');
  const known = await time('anna@alpha.test');
  const unknown = await time('ghost@alpha.test');
  const deactivated = await time('tara@theta.test');
  const ratio = (a: number, b: number) => Math.max(a, b) / Math.min(a, b);
  assert.ok(ratio(known, unknown) < 3 && ratio(known, deactivated) < 3, `${known} ${unknown} ${deactivated}`);
});
