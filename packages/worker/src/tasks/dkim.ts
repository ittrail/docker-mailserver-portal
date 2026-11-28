/**
 * DKIM keys per domain. The config volume (`opendkim/`) is the source of
 * truth; /etc/opendkim is the image's runtime copy that OpenDKIM reads. Signing changes
 * only on activatePending, which updates both, restarts OpenDKIM alone and checks that it
 * signs with the new key — or puts everything back.
 */
import type { DkimKey, DkimState } from '@mailadmin/contract';
import { TaskError } from '../http/errors.js';
import {
  KEY_TABLE, MILTER_SELFCHECK_PY, SIGNING_TABLE, activeKeyFor, bitsOfPublicKey, dnsValueFromTxtFile, isKeyEntry, isSigningEntry, keyTableWith,
  keysDirOf, nextSelector, parseDkimState, parseKeyTableFile, parseSigningTableFile, patternCoversDomain, runtimeKeyPath, selectorOfSignature,
  serializeTable, signingTableWith, type DkimStateFile,
} from '../mailserver/dkim.js';
import { ensurePrivateDir, pathExists, readFile, withRetry, writeFileAtomic, terminated } from '../mailserver/files.js';
import { PATHS, RUNTIME } from '../mailserver/paths.js';
import type { Handler, TaskContext } from './registry.js';

const RUNTIME_KEY_TABLE = `${RUNTIME.opendkimDir}/KeyTable`;
const RUNTIME_SIGNING_TABLE = `${RUNTIME.opendkimDir}/SigningTable`;

/** Prints the base64 DER public key of the private key in $1 (only the public part leaves). */
const PUBKEY_SCRIPT = 'openssl pkey -in "$1" -pubout -outform DER | base64 -w0';

async function mtimeIso(ctx: TaskContext, path: string): Promise<string | null> {
  const r = await ctx.shell.exec(['stat', '-c', '%Y', '--', path]);
  const s = r.stdout.trim();
  return r.exitCode === 0 && /^\d{1,12}$/.test(s) ? new Date(Number(s) * 1000).toISOString() : null;
}

async function keyInfo(ctx: TaskContext, domain: string, selector: string, fallbackCreatedAt?: string): Promise<DkimKey | null> {
  const dir = keysDirOf(domain);
  const priv = `${dir}/${selector}.private`;
  let dnsValue = '';
  let publicKey = '';
  const txt = await readFile(ctx.shell, `${dir}/${selector}.txt`);
  if (txt !== null) {
    try {
      ({ dnsValue, publicKey } = dnsValueFromTxtFile(txt));
    } catch {
      ctx.log.warn('DKIM .txt file without a public key', { reqId: ctx.reqId, domain, selector });
    }
  }
  if (publicKey === '' && (await pathExists(ctx.shell, priv))) {
    const r = await ctx.shell.exec(['sh', '-c', PUBKEY_SCRIPT, 'sh', priv]);
    const b64 = r.stdout.trim();
    if (r.exitCode === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      publicKey = b64;
      dnsValue = `v=DKIM1; h=sha256; k=rsa; p=${b64}`;
    }
  }
  const createdAt = (await mtimeIso(ctx, priv)) ?? fallbackCreatedAt ?? null;
  if (publicKey === '' && createdAt === null) return null;
  return {
    selector,
    bits: bitsOfPublicKey(publicKey) ?? 0,
    createdAt: createdAt ?? new Date(0).toISOString(),
    dnsName: `${selector}._domainkey.${domain}`,
    dnsValue,
    publicKey,
  };
}

async function readState(ctx: TaskContext): Promise<{ text: string | null; state: DkimStateFile }> {
  const text = await readFile(ctx.shell, PATHS.dkimState);
  return { text, state: parseDkimState(text) };
}

async function buildState(ctx: TaskContext, domain: string): Promise<DkimState> {
  const [keysText, signingText, { state }] = await Promise.all([readFile(ctx.shell, KEY_TABLE), readFile(ctx.shell, SIGNING_TABLE), readState(ctx)]);
  const keys = parseKeyTableFile(keysText ?? '').lines;
  const signing = parseSigningTableFile(signingText ?? '').lines;
  const active = activeKeyFor(domain, keys, signing);
  const own = state.domains[domain] ?? { pending: null, retired: [] };
  const retired: DkimState['retired'] = [];
  for (const r of own.retired) {
    const k = await keyInfo(ctx, domain, r.selector);
    if (k) retired.push({ ...k, retiredAt: r.retiredAt });
  }
  return {
    domain,
    active: active ? await keyInfo(ctx, domain, active.selector) : null,
    pending: own.pending ? await keyInfo(ctx, domain, own.pending.selector, own.pending.createdAt) : null,
    retired,
  };
}

async function writeState(ctx: TaskContext, change: (s: DkimStateFile) => void): Promise<void> {
  await ensurePrivateDir(ctx.shell, PATHS.stateDir);
  await withRetry(async () => {
    const { text, state } = await readState(ctx);
    change(state);
    await writeFileAtomic(ctx.shell, PATHS.dkimState, JSON.stringify(state, null, 2) + '\n', { backupKeep: ctx.config.backupKeep, now: ctx.now(), expect: text, log: ctx.log });
  });
}

async function selectorsInUse(ctx: TaskContext, domain: string, state: DkimStateFile): Promise<Set<string>> {
  const taken = new Set<string>();
  const keysText = await readFile(ctx.shell, KEY_TABLE);
  for (const k of parseKeyTableFile(keysText ?? '').lines) if (isKeyEntry(k) && k.domain === domain) taken.add(k.selector);
  const own = state.domains[domain];
  if (own?.pending) taken.add(own.pending.selector);
  for (const r of own?.retired ?? []) taken.add(r.selector);
  const ls = await ctx.shell.exec(['ls', '-1', '--', keysDirOf(domain)]);
  if (ls.exitCode === 0) for (const name of ls.stdout.split('\n')) taken.add(name.replace(/\.(private|txt)$/, ''));
  return taken;
}

export const dkimGet: Handler<'dkim.get'> = async (ctx, params) => buildState(ctx, params.domain);

export const dkimCreatePending: Handler<'dkim.createPending'> = async (ctx, params) => {
  const domain = params.domain;
  const { state } = await readState(ctx);
  if (state.domains[domain]?.pending) throw new TaskError('CONFLICT', 'The domain already has a pending DKIM key', { conflict: 'pending' });
  const selector = nextSelector(ctx.now(), await selectorsInUse(ctx, domain, state));
  const dir = keysDirOf(domain);
  const mk = await ctx.shell.exec(['mkdir', '-p', '--', dir]);
  if (mk.exitCode !== 0) throw new TaskError('COMMAND_FAILED', 'Could not create the key directory', { applied: 'no' });
  const gen = await ctx.shell.exec(
    ['opendkim-genkey', `--bits=${ctx.config.dkimKeyBits}`, '--subdomains', `--domain=${domain}`, `--selector=${selector}`, `--directory=${dir}`],
    { timeoutMs: 120_000 },
  );
  const files = [`${dir}/${selector}.private`, `${dir}/${selector}.txt`];
  const removeFiles = () => ctx.shell.exec(['rm', '-f', '--', ...files]).catch(() => undefined);
  if (gen.exitCode !== 0 || !(await pathExists(ctx.shell, files[0]!)) || !(await pathExists(ctx.shell, files[1]!))) {
    await removeFiles();
    throw new TaskError('COMMAND_FAILED', 'opendkim-genkey failed', { applied: 'no' });
  }
  try {
    await writeState(ctx, (s) => {
      const own = (s.domains[domain] ??= { pending: null, retired: [] });
      if (own.pending) throw new TaskError('CONFLICT', 'The domain already has a pending DKIM key', { conflict: 'pending' });
      own.pending = { selector, createdAt: ctx.now().toISOString() };
    });
  } catch (err) {
    await removeFiles();
    throw err;
  }
  return buildState(ctx, domain);
};

export const dkimDiscardPending: Handler<'dkim.discardPending'> = async (ctx, params) => {
  const domain = params.domain;
  const { state } = await readState(ctx);
  const pending = state.domains[domain]?.pending;
  if (!pending) throw new TaskError('NOT_FOUND', 'The domain has no pending DKIM key');
  const keysText = await readFile(ctx.shell, KEY_TABLE);
  const signingText = await readFile(ctx.shell, SIGNING_TABLE);
  const active = activeKeyFor(domain, parseKeyTableFile(keysText ?? '').lines, parseSigningTableFile(signingText ?? '').lines);
  if (active?.selector === pending.selector) throw new TaskError('CONFLICT', 'The pending key is the active key', { conflict: 'active' });
  // The state forgets the key first, so it never points at files that are gone.
  await writeState(ctx, (s) => {
    const own = s.domains[domain];
    if (own) own.pending = null;
  });
  const dir = keysDirOf(domain);
  const rm = await ctx.shell.exec(['rm', '-f', '--', `${dir}/${pending.selector}.private`, `${dir}/${pending.selector}.txt`]);
  if (rm.exitCode !== 0) ctx.log.warn('could not remove the discarded DKIM key files', { reqId: ctx.reqId, domain });
  return buildState(ctx, domain);
};

async function restartOpendkim(ctx: TaskContext): Promise<boolean> {
  const r = await ctx.shell.exec(['supervisorctl', 'restart', 'opendkim'], { timeoutMs: 60_000 });
  return r.exitCode === 0 && /started/i.test(r.stdout);
}

/** OpenDKIM runs and signs a message for the domain with `selector`. */
async function selfCheck(ctx: TaskContext, domain: string, selector: string): Promise<{ ok: boolean; why: string }> {
  const st = await ctx.shell.exec(['supervisorctl', 'status', 'opendkim']);
  if (!/\bRUNNING\b/.test(st.stdout)) return { ok: false, why: 'opendkim is not running' };
  const r = await ctx.shell.exec(['python3', '-c', MILTER_SELFCHECK_PY, domain], { timeoutMs: 30_000 });
  const out = r.stdout.trim();
  if (!out.startsWith('SIG ')) return { ok: false, why: `no signature (${out.slice(0, 20) || `exit ${r.exitCode}`})` };
  const s = selectorOfSignature(out.slice(4));
  return s === selector ? { ok: true, why: '' } : { ok: false, why: `signed with selector ${s ?? '?'}` };
}

export const dkimActivatePending: Handler<'dkim.activatePending'> = async (ctx, params) => {
  const domain = params.domain;
  const { state } = await readState(ctx);
  const pending = state.domains[domain]?.pending;
  if (!pending) throw new TaskError('NOT_FOUND', 'The domain has no pending DKIM key');
  const selector = pending.selector;
  const configKey = `${keysDirOf(domain)}/${selector}.private`;
  if (!(await pathExists(ctx.shell, configKey))) throw new TaskError('COMMAND_FAILED', 'The pending key file is missing', { applied: 'no' });

  const [keysText, signingText, rtKeysText, rtSigningText] = await Promise.all([
    readFile(ctx.shell, KEY_TABLE), readFile(ctx.shell, SIGNING_TABLE), readFile(ctx.shell, RUNTIME_KEY_TABLE), readFile(ctx.shell, RUNTIME_SIGNING_TABLE),
  ]);
  const keys = parseKeyTableFile(keysText ?? '');
  const signing = parseSigningTableFile(signingText ?? '');
  const previous = activeKeyFor(domain, keys.lines, signing.lines);
  const sigEntry = signing.lines.filter(isSigningEntry).find((l) => patternCoversDomain(l.pattern, domain));
  const currentName = sigEntry?.name ?? keys.lines.filter(isKeyEntry).find((k) => k.domain === domain)?.name ?? null;
  const newKeys = serializeTable(keyTableWith(keys, domain, selector, currentName));
  const newSigning = serializeTable(signingTableWith(signing, domain, selector));

  // 1. The key where OpenDKIM reads it, owned like the image does it at start.
  const rtDir = runtimeKeyPath(domain, selector).replace(/\/[^/]+$/, '');
  for (const argv of [
    ['install', '-d', '-o', 'opendkim', '-g', 'opendkim', '-m', '0700', '--', rtDir],
    ['install', '-o', 'opendkim', '-g', 'opendkim', '-m', '0600', '--', configKey, runtimeKeyPath(domain, selector)],
  ]) {
    const r = await ctx.shell.exec(argv);
    if (r.exitCode !== 0) throw new TaskError('COMMAND_FAILED', 'Could not install the key for OpenDKIM', { applied: 'no' });
  }

  // 2. Both tables, in the config volume (backed up) and in the runtime copy.
  const opts = (expect: string | null, backup: boolean) => ({ backupKeep: ctx.config.backupKeep, now: ctx.now(), expect, backup, log: ctx.log });
  const writes: Array<{ path: string; old: string | null; next: string; backup: boolean }> = [
    { path: KEY_TABLE, old: keysText, next: newKeys, backup: true },
    { path: SIGNING_TABLE, old: signingText, next: newSigning, backup: true },
    { path: RUNTIME_KEY_TABLE, old: rtKeysText, next: newKeys, backup: false },
    { path: RUNTIME_SIGNING_TABLE, old: rtSigningText, next: newSigning, backup: false },
  ];
  const done: typeof writes = [];
  const rollback = async (): Promise<boolean> => {
    let ok = true;
    for (const w of [...done].reverse()) {
      try {
        await writeFileAtomic(ctx.shell, w.path, terminated(w.old ?? ''), opts(w.next, false));
      } catch (err) {
        ok = false;
        ctx.log.error('DKIM rollback: could not restore a table', { reqId: ctx.reqId, path: w.path, err });
      }
    }
    return ok;
  };
  try {
    for (const w of writes) {
      await writeFileAtomic(ctx.shell, w.path, w.next, opts(w.old, w.backup));
      done.push(w);
    }
  } catch (err) {
    const restored = await rollback();
    if (err instanceof TaskError && err.code === 'MAILSERVER_UNAVAILABLE') throw err;
    throw new TaskError('COMMAND_FAILED', 'Could not write the DKIM tables; the previous tables are back', { applied: restored ? 'no' : 'unknown', rolledBack: restored });
  }

  // 3. Restart OpenDKIM only, and check that it signs with the new key.
  const restarted = await restartOpendkim(ctx);
  const check = restarted ? await selfCheck(ctx, domain, selector) : { ok: false, why: 'restart failed' };
  if (!check.ok) {
    ctx.log.warn('DKIM self-check failed; restoring the previous tables', { reqId: ctx.reqId, domain, why: check.why });
    const restored = await rollback();
    const back = restored && (await restartOpendkim(ctx));
    if (!back) ctx.log.error('DKIM rollback incomplete: check OpenDKIM by hand', { reqId: ctx.reqId, domain });
    throw new TaskError('COMMAND_FAILED', `The new DKIM key did not pass the self-check (${check.why}); ${back ? 'the previous key is active again' : 'the rollback is incomplete'}`, {
      rolledBack: back,
      applied: back ? 'no' : 'unknown',
    });
  }

  // 4. The state: no pending key; the previous one is retired (its files stay).
  await writeState(ctx, (s) => {
    const own = (s.domains[domain] ??= { pending: null, retired: [] });
    own.pending = null;
    if (previous && previous.selector !== selector && !own.retired.some((r) => r.selector === previous.selector)) {
      own.retired.push({ selector: previous.selector, retiredAt: ctx.now().toISOString() });
    }
  });
  return buildState(ctx, domain);
};
