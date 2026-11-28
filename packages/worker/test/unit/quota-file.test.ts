import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bytesToQuotaValue, imageQuotaLineFor, imageQuotaValueFor, isQuotaLine, parseQuotaFile, planQuotaFile, quotaValueToBytes, serializeQuotaFile,
  type QuotaFile, type QuotaPlan, type QuotaPlanInput,
} from '../../src/mailserver/quota-file.js';
import { PATHS } from '../../src/mailserver/paths.js';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const file = (...lines: string[]): QuotaFile => parseQuotaFile(lines.map((l) => l + '\n').join(''));
const text = (plan: QuotaPlan) => serializeQuotaFile(plan.file);

function input(over: Partial<QuotaPlanInput>): QuotaPlanInput {
  return { current: parseQuotaFile(''), active: [], own: new Map(), defaultBytes: null, protective: new Set(), ...over };
}

/**
 * The guarantee of planQuotaFile, as the image would see the result: for every active
 * mailbox the line the image's lookup takes is its own line with its own value, or nothing,
 * or a protective line of that very address carrying the server's default.
 */
function assertGuarantee(inp: QuotaPlanInput, plan: QuotaPlan, label = ''): void {
  for (const address of inp.active) {
    const hit = imageQuotaLineFor(plan.file, address);
    const own = inp.own.get(address);
    const where = `${label} ${address} in\n${text(plan)}`;
    if (own !== undefined) {
      assert.ok(hit && isQuotaLine(hit) && hit.address === address, `own line first: ${where}`);
      assert.equal(quotaValueToBytes(hit.value), own, `own value: ${where}`);
      if (inp.changed?.has(address)) assert.equal(hit.value, bytesToQuotaValue(own), `changed → whole M: ${where}`);
      assert.equal(plan.protective.has(address), false, `own is not protective: ${where}`);
    } else if (hit !== undefined) {
      assert.ok(isQuotaLine(hit) && hit.address === address, `only its own protective line: ${where}`);
      assert.ok(plan.protective.has(address), `marked protective: ${where}`);
      assert.equal(hit.value, bytesToQuotaValue(inp.defaultBytes), `protective carries the default: ${where}`);
    }
    // What the image writes into the userdb line, by its own rule (two fields split at ':').
    const value = imageQuotaValueFor(plan.file, address);
    if (own !== undefined) assert.equal(quotaValueToBytes(value!), own, where);
    else assert.ok(value === undefined || value === bytesToQuotaValue(inp.defaultBytes), where);
  }
  for (const address of plan.protective) assert.ok(inp.active.includes(address), `protective only for active mailboxes: ${address}`);
}

test('PATHS name the quota file and the record of protective lines next to the other state files', () => {
  assert.equal(PATHS.quotas, '/tmp/docker-mailserver/dovecot-quotas.cf');
  assert.equal(PATHS.quotaProtective, `${PATHS.stateDir}/quota-protective.json`);
});

test('F16: the eight rows of the table, through the image\'s lookup', () => {
  const rows: Array<[QuotaFile, string, string | undefined]> = [
    [file('frida@beta.test:5120M'), 'ida@beta.test', '5120M'],
    [file('frida@beta.test:5120M'), 'a@beta.test', '5120M'],
    [file('frida@beta.test:5120M'), 'gert@beta.test', undefined],
    [file('frida@beta.test:5120M', 'ida@beta.test:1024M'), 'ida@beta.test', '5120M'],
    [file('ida@beta.test:1024M', 'frida@beta.test:5120M'), 'ida@beta.test', '1024M'],
    [file('ida@beta.test:0', 'frida@beta.test:5120M'), 'ida@beta.test', '0'],
    [file('anna@betaXtest:300M'), 'anna@beta.test', '300M'],
    [file('IDA@beta.test:700M'), 'ida@beta.test', '700M'],
  ];
  for (const [f, address, value] of rows) {
    const hit = imageQuotaLineFor(f, address);
    assert.equal(hit === undefined ? undefined : (hit as { value: string }).value, value, `${address} in ${serializeQuotaFile(f)}`);
    assert.equal(imageQuotaValueFor(f, address), value);
  }
});

test('the image\'s lookup also hits comment lines, and takes a value only from a line of exactly two fields', () => {
  assert.equal(imageQuotaValueFor(file('# frida@beta.test:5120M'), 'ida@beta.test'), '5120M');
  assert.equal(imageQuotaValueFor(file('ida@beta.test::5M'), 'ida@beta.test'), undefined, 'three fields: no attribute');
  assert.equal(imageQuotaValueFor(file('ida@beta.test:5M:'), 'ida@beta.test'), '5M', 'a trailing colon makes no third field');
  assert.equal(imageQuotaValueFor(file('ida@beta.test:'), 'ida@beta.test'), undefined, 'one field: no attribute');
  // Only the first hit counts, even when it gives nothing.
  assert.equal(imageQuotaValueFor(file('ida@beta.test::5M', 'ida@beta.test:7M'), 'ida@beta.test'), undefined);
  // '+' and '-' are literal for grep; only the dot is a wildcard.
  assert.equal(imageQuotaValueFor(file('aab@x.test:7M'), 'a+b@x.test'), undefined);
  assert.equal(imageQuotaValueFor(file('a+b@x.test:7M'), 'a+b@x.test'), '7M');
});

test('parse and serialize round-trip every shape byte for byte', () => {
  const samples = ['', 'a@x.test:5M\n', 'a@x.test:5M', 'a@x.test:5M\r\nb@x.test:0\r\n', 'a@x.test:5M\n\nb@x.test:1G\n', 'a line without colon\n# comment: here\n', 'x@y.test::3M\n', '\n', '\n\n', 'a@x.test:5M\r\n'];
  for (const t of samples) assert.equal(serializeQuotaFile(parseQuotaFile(t)), t, JSON.stringify(t));
  const f = parseQuotaFile('A@X.test:5G\r\n# c\nno colon\nb@y.test::1M\n');
  assert.deepEqual(f.lines.map((l) => (isQuotaLine(l) ? `${l.address}=${l.value}` : 'other')), ['a@x.test=5G', 'other', 'other', 'other']);
});

test('quotaValueToBytes reads the forms the image accepts, and nothing else', () => {
  const cases: Array<[string, number | null | undefined]> = [
    ['5120M', 5 * GIB], ['5G', 5 * GIB], ['10240k', 10 * MIB], ['512B', 512], ['1T', 1024 * GIB], ['0', null], ['0M', null],
    ['5g', undefined], ['5 G', undefined], ['-1M', undefined], ['', undefined], ['1024', undefined], ['5MB', undefined], ['99999999999999T', undefined], [' 5M', undefined],
  ];
  for (const [v, want] of cases) assert.equal(quotaValueToBytes(v), want, JSON.stringify(v));
});

test('bytesToQuotaValue writes whole M; null and 0 are "0"', () => {
  assert.equal(bytesToQuotaValue(5 * GIB), '5120M');
  assert.equal(bytesToQuotaValue(10 * MIB), '10M');
  assert.equal(bytesToQuotaValue(null), '0');
  assert.equal(bytesToQuotaValue(0), '0');
  // A default that is not whole MiB still round-trips exactly.
  assert.equal(quotaValueToBytes(bytesToQuotaValue(20_000_000 - 640)), 20_000_000 - 640);
  assert.equal(bytesToQuotaValue(1536), '1536B');
  assert.equal(bytesToQuotaValue(3 * 1024 * 1000), '3000k');
});

test('plan: frida gets 5120 MiB while ida has none → ida gets a protective line first, 0 without a default, 20M with one', () => {
  for (const [defaultBytes, value] of [[null, '0'], [20 * MIB, '20M']] as const) {
    const inp = input({ active: ['frida@beta.test', 'ida@beta.test'], own: new Map([['frida@beta.test', 5120 * MIB]]), defaultBytes, changed: new Set(['frida@beta.test']) });
    const plan = planQuotaFile(inp);
    assert.equal(text(plan), `ida@beta.test:${value}\nfrida@beta.test:5120M\n`);
    assert.deepEqual([...plan.protective], ['ida@beta.test']);
    assertGuarantee(inp, plan);
  }
});

test('plan: ida gets 1024 MiB after frida has 5120 MiB → both resolve to their own; the protective line becomes ida\'s own', () => {
  const first = planQuotaFile(input({ active: ['frida@beta.test', 'ida@beta.test'], own: new Map([['frida@beta.test', 5120 * MIB]]), changed: new Set(['frida@beta.test']) }));
  const inp = input({
    current: first.file, protective: first.protective, active: ['frida@beta.test', 'ida@beta.test'],
    own: new Map([['frida@beta.test', 5120 * MIB], ['ida@beta.test', 1024 * MIB]]), changed: new Set(['ida@beta.test']),
  });
  const plan = planQuotaFile(inp);
  assert.equal(text(plan), 'ida@beta.test:1024M\nfrida@beta.test:5120M\n', 'the line keeps its place, only its value changes');
  assert.equal(plan.protective.size, 0);
  assertGuarantee(inp, plan);
  // And the other way round: frida's line was there first, ida's own line goes before it.
  const other = input({ current: file('frida@beta.test:5120M'), active: ['frida@beta.test', 'ida@beta.test'], own: new Map([['frida@beta.test', 5120 * MIB], ['ida@beta.test', 1024 * MIB]]), changed: new Set(['ida@beta.test']) });
  const p2 = planQuotaFile(other);
  assert.equal(text(p2), 'ida@beta.test:1024M\nfrida@beta.test:5120M\n');
  assertGuarantee(other, p2);
});

test('plan: removing frida\'s quota removes ida\'s protective line; the file is empty again', () => {
  const first = planQuotaFile(input({ active: ['frida@beta.test', 'ida@beta.test'], own: new Map([['frida@beta.test', 5120 * MIB]]), changed: new Set(['frida@beta.test']) }));
  const inp = input({ current: first.file, protective: first.protective, active: ['frida@beta.test', 'ida@beta.test'], own: new Map(), changed: new Set(['frida@beta.test']) });
  const plan = planQuotaFile(inp);
  assert.equal(text(plan), '');
  assert.equal(plan.protective.size, 0);
  assertGuarantee(inp, plan);
});

test('plan: the dot as wildcard, a.b@x.test and a-b@x.test, in both orders', () => {
  // a.b's pattern matches a-b's line; a-b's pattern does not match a.b's line.
  for (const own of [new Map([['a-b@x.test', 100 * MIB]]), new Map([['a.b@x.test', 200 * MIB]]), new Map([['a-b@x.test', 100 * MIB], ['a.b@x.test', 200 * MIB]])]) {
    for (const active of [['a.b@x.test', 'a-b@x.test'], ['a-b@x.test', 'a.b@x.test']]) {
      const inp = input({ active, own, changed: new Set(own.keys()) });
      const plan = planQuotaFile(inp);
      assertGuarantee(inp, plan);
    }
  }
  const p = planQuotaFile(input({ active: ['a.b@x.test', 'a-b@x.test'], own: new Map([['a-b@x.test', 100 * MIB]]), changed: new Set(['a-b@x.test']) }));
  assert.equal(text(p), 'a.b@x.test:0\na-b@x.test:100M\n');
  const q = planQuotaFile(input({ active: ['a.b@x.test', 'a-b@x.test'], own: new Map([['a.b@x.test', 200 * MIB]]), changed: new Set(['a.b@x.test']) }));
  assert.equal(text(q), 'a.b@x.test:200M\n', 'a-b needs no protection: nothing matches its pattern');
});

test('plan: a hand-written line in upper case for an existing mailbox is its own quota, kept as written', () => {
  const inp = input({ current: file('# set by hand', 'FRIDA@Beta.Test:5G'), active: ['frida@beta.test', 'ida@beta.test'], own: new Map([['frida@beta.test', 5 * GIB]]) });
  const plan = planQuotaFile(inp);
  assert.equal(text(plan), '# set by hand\nida@beta.test:0\nFRIDA@Beta.Test:5G\n', 'kept byte for byte; ida protected right before it');
  assertGuarantee(inp, plan);
  // Changing frida rewrites the line in whole M at its place.
  const changed = input({ ...inp, current: plan.file, protective: plan.protective, own: new Map([['frida@beta.test', 6 * GIB]]), changed: new Set(['frida@beta.test']) });
  const p2 = planQuotaFile(changed);
  assert.equal(text(p2), '# set by hand\nida@beta.test:0\nfrida@beta.test:6144M\n');
  assertGuarantee(changed, p2);
});

test('plan: lines it does not know stay where they are; a comment that would match is answered with a protective line before it', () => {
  const inp = input({ current: file('no colon here', '# frida@beta.test:5120M (old)', 'weird::line', 'ghost@nowhere.test:1G'), active: ['ida@beta.test', 'host@nowhere.test'] });
  const plan = planQuotaFile(inp);
  // host@nowhere.test is the end of ghost@nowhere.test, which is no mailbox but has a line.
  assert.equal(text(plan), 'no colon here\nida@beta.test:0\n# frida@beta.test:5120M (old)\nweird::line\nhost@nowhere.test:0\nghost@nowhere.test:1G\n');
  assertGuarantee(inp, plan);
});

test('plan: the line of a deactivated mailbox can take over an active one, and is answered too', () => {
  const inp = input({ current: file('frida@beta.test:5120M'), active: ['ida@beta.test'], own: new Map([['frida@beta.test', 5120 * MIB]]) });
  const plan = planQuotaFile(inp);
  assert.equal(text(plan), 'ida@beta.test:0\nfrida@beta.test:5120M\n');
  assertGuarantee(inp, plan);
});

test('plan: a protective line of a mailbox that is no longer active is removed, and its value follows a new default', () => {
  const base = planQuotaFile(input({ active: ['frida@beta.test', 'ida@beta.test'], own: new Map([['frida@beta.test', 5120 * MIB]]), changed: new Set(['frida@beta.test']) }));
  const gone = planQuotaFile(input({ current: base.file, protective: base.protective, active: ['frida@beta.test'], own: new Map([['frida@beta.test', 5120 * MIB]]) }));
  assert.equal(text(gone), 'frida@beta.test:5120M\n');
  const newDefault = planQuotaFile(input({ current: base.file, protective: base.protective, active: ['frida@beta.test', 'ida@beta.test'], own: new Map([['frida@beta.test', 5120 * MIB]]), defaultBytes: 30 * MIB }));
  assert.equal(text(newDefault), 'ida@beta.test:30M\nfrida@beta.test:5120M\n');
});

test('plan: nothing to do on an empty file → still empty; on an untouched file → the very same text, final newline or not', () => {
  const empty = planQuotaFile(input({ active: ['a@x.test', 'b@x.test'] }));
  assert.equal(text(empty), '');
  const t = 'a@x.test:10M\n# note\nb@y.test:20M';
  const same = planQuotaFile(input({ current: parseQuotaFile(t), active: ['a@x.test', 'b@y.test'], own: new Map([['a@x.test', 10 * MIB], ['b@y.test', 20 * MIB]]) }));
  assert.equal(text(same), t);
});

test('plan: a chain of suffixes (a, da, ida, rida, frida) ends shortest first where needed', () => {
  const all = ['a', 'da', 'ida', 'rida', 'frida'].map((l) => `${l}@beta.test`);
  const inp = input({ active: all, own: new Map([['frida@beta.test', 50 * MIB]]), changed: new Set(['frida@beta.test']) });
  const plan = planQuotaFile(inp);
  assert.equal(text(plan), 'a@beta.test:0\nda@beta.test:0\nida@beta.test:0\nrida@beta.test:0\nfrida@beta.test:50M\n');
  assertGuarantee(inp, plan);
});

/* ------------------------------------------------------------------ generated */

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Local parts and domains from a small alphabet, so that suffixes and dots collide often. */
function randomAddress(r: () => number): string {
  const len = 1 + Math.floor(r() * 4);
  let local = '';
  for (let i = 0; i < len; i++) {
    const pool = i === 0 || i === len - 1 ? 'aib' : 'aib.-';
    let c = pool[Math.floor(r() * pool.length)]!;
    if (c === '.' && local.endsWith('.')) c = 'a';
    local += c;
  }
  const domains = ['x.test', 'b.x.test', 'bax.test', 'ax.test', 'x-test.test'];
  return `${local}@${domains[Math.floor(r() * domains.length)]}`;
}

function pick<T>(r: () => number, items: readonly T[]): T {
  return items[Math.floor(r() * items.length)]!;
}

function shuffle<T>(r: () => number, items: T[]): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [items[i], items[j]] = [items[j]!, items[i]!];
  }
  return items;
}

test('generated: 300 random sets of 2 to 12 addresses; the guarantee holds and a second plan changes nothing', () => {
  for (let round = 0; round < 300; round++) {
    const r = rng(1000 + round);
    const n = 2 + Math.floor(r() * 11);
    const addresses = new Set<string>();
    while (addresses.size < n) addresses.add(randomAddress(r));
    const all = [...addresses];
    const active = all.filter(() => r() < 0.75);
    const defaultBytes = r() < 0.5 ? null : (10 + Math.floor(r() * 50)) * MIB;

    // What is in the file before: hand-written lines for some mailboxes (any case, M or G),
    // lines for addresses that are no mailbox, comments, and lines the image ignores.
    const lines: string[] = [];
    const own = new Map<string, number>();
    for (const a of all) {
      if (r() < 0.4) {
        const gib = r() < 0.3;
        const bytes = gib ? (1 + Math.floor(r() * 5)) * GIB : (10 + Math.floor(r() * 900)) * MIB;
        own.set(a, bytes);
        const spelled = r() < 0.2 ? a.toUpperCase() : a;
        lines.push(`${spelled}:${gib ? `${bytes / GIB}G` : `${bytes / MIB}M`}`);
      }
    }
    for (let k = Math.floor(r() * 3); k > 0; k--) {
      const stranger = randomAddress(r);
      if (!addresses.has(stranger)) lines.push(`${stranger}:${10 + Math.floor(r() * 90)}M`);
    }
    if (r() < 0.3) lines.push(`# ${pick(r, all)}:77M`);
    if (r() < 0.2) lines.push('');
    if (r() < 0.2) lines.push(`${pick(r, all)}::5M`);
    const current = parseQuotaFile(shuffle(r, lines).map((l) => l + '\n').join(''));

    // This call sets or removes the quota of some mailboxes.
    const changed = new Set(all.filter(() => r() < 0.35));
    for (const a of changed) {
      if (r() < 0.6) own.set(a, (10 + Math.floor(r() * 5000)) * MIB);
      else own.delete(a);
    }

    const inp: QuotaPlanInput = { current, active, own, defaultBytes, protective: new Set(), changed };
    const plan = planQuotaFile(inp);
    assertGuarantee(inp, plan, `round ${round}`);

    // Lines it does not manage are all still there, in their order.
    const others = (f: QuotaFile) => f.lines.filter((l) => !isQuotaLine(l)).map((l) => l.raw);
    assert.deepEqual(others(plan.file), others(current), `round ${round}: unknown lines kept in order`);
    // The lines of addresses that are no mailbox stay as written.
    for (const l of current.lines) {
      if (isQuotaLine(l) && !addresses.has(l.address)) assert.ok(plan.file.lines.some((m) => m.raw === l.raw), `round ${round}: ${l.raw} kept`);
    }

    // Planning again on the result, with what the worker would record, changes nothing.
    const again = planQuotaFile({ ...inp, current: plan.file, protective: plan.protective, changed: new Set() });
    assert.equal(text(again), text(plan), `round ${round}: second plan without changes`);
    assert.deepEqual([...again.protective].sort(), [...plan.protective].sort());
    const repeat = planQuotaFile({ ...inp, current: plan.file, protective: plan.protective });
    assert.equal(text(repeat), text(plan), `round ${round}: the same call again`);

    // A later call that changes others still keeps every active mailbox right.
    const later = new Set(all.filter(() => r() < 0.3));
    const own2 = new Map(own);
    for (const a of later) {
      if (r() < 0.5) own2.set(a, (10 + Math.floor(r() * 5000)) * MIB);
      else own2.delete(a);
    }
    const active2 = all.filter((a) => (active.includes(a) ? r() < 0.9 : r() < 0.3));
    const next: QuotaPlanInput = { current: plan.file, active: active2, own: own2, defaultBytes, protective: plan.protective, changed: later };
    assertGuarantee(next, planQuotaFile(next), `round ${round} (second call)`);
  }
});

test('generated: the plan is quick enough for a large server (2 000 mailboxes)', () => {
  const r = rng(7);
  const all = new Set<string>();
  while (all.size < 2000) all.add(`${Math.floor(r() * 100000).toString(36)}@d${Math.floor(r() * 30)}.test`);
  const active = [...all];
  const own = new Map(active.filter(() => r() < 0.3).map((a) => [a, 100 * MIB] as const));
  const started = Date.now();
  const inp = input({ active, own, changed: new Set(own.keys()) });
  const plan = planQuotaFile(inp);
  const ms = Date.now() - started;
  assertGuarantee(inp, plan);
  assert.ok(ms < 5000, `${ms} ms`);
});

/* ------------------------------------------------------------------ further cases */

test('parse: a line is the quota line of A only when the image\'s lookup for A can hit it — a blank before the colon makes it another line', () => {
  const f = file('ida@beta.test : 5G', 'ida@beta.test :5G', 'ida @beta.test:5G', ' bea@beta.test:1G', '\tgus@gamma.test:2G');
  assert.deepEqual(
    f.lines.map((l) => (isQuotaLine(l) ? `${l.address}=${l.value}` : 'other')),
    ['other', 'other', 'other', 'bea@beta.test=1G', 'gus@gamma.test=2G'],
  );
  // The image agrees: its lookup for ida hits none of the first three lines.
  assert.equal(imageQuotaLineFor(parseQuotaFile('ida@beta.test : 5G\nida@beta.test :5G\nida @beta.test:5G\n'), 'ida@beta.test'), undefined);
  assert.equal(serializeQuotaFile(f), 'ida@beta.test : 5G\nida@beta.test :5G\nida @beta.test:5G\n bea@beta.test:1G\n\tgus@gamma.test:2G\n');
});

test('parse: a UTF-8 BOM in front of the first line is not part of the address; the raw line keeps it', () => {
  for (const bom of ['\xef\xbb\xbf', '﻿']) {
    const t = `${bom}ida@beta.test:1G\nfrida@beta.test:5G\n`;
    const f = parseQuotaFile(t);
    const first = f.lines[0]!;
    assert.ok(isQuotaLine(first), JSON.stringify(bom));
    assert.deepEqual([first.address, first.value, first.raw], ['ida@beta.test', '1G', `${bom}ida@beta.test:1G`]);
    assert.equal(serializeQuotaFile(f), t);
    // ida's own line, first: nothing to protect, nothing moves.
    const plan = planQuotaFile(input({ current: f, active: ['ida@beta.test', 'frida@beta.test'], own: new Map([['ida@beta.test', GIB], ['frida@beta.test', 5 * GIB]]) }));
    assert.equal(text(plan), t);
  }
});

test('plan: an order that cannot exist (a hand line with a leading blank against an address with a dot in front) → COMMAND_FAILED applied no, naming only the count', () => {
  const inp = input({ current: file(' x@d.test:1G'), active: ['.x@d.test', 'x@d.test'], own: new Map([['x@d.test', GIB]]) });
  assert.throws(
    () => planQuotaFile(inp),
    (e: unknown) => {
      const err = e as { code?: string; details?: Record<string, unknown>; message: string };
      return err.code === 'COMMAND_FAILED' && err.details?.applied === 'no' && /cannot be ordered/.test(err.message) && /2 lines/.test(err.message) && !err.message.includes('x@d.test');
    },
  );
});
