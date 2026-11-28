import type { BanInfo, Fail2banSettings, Fail2banThresholds, JailThresholds, ThresholdKey } from '@mailadmin/contract';
import { TaskError, isTaskError } from '../http/errors.js';
import {
  BANS_PY, THRESHOLDS, f2b, groupBans, hasThresholdKeys, ipInside, isLoopback, jailsBanning, listJails, mergeIgnoreIp, mergeThresholds,
  ownThresholdKeys, paginate, parseBanRows, parseIgnoreList, permanentIgnores, readSectionThresholds, readThresholds, removeIgnoreIp,
  removeThresholds, filterBans,
} from '../mailserver/fail2ban.js';
import { readFile, terminated, withRetry, writeFileAtomic } from '../mailserver/files.js';
import { PATHS, RUNTIME, basename } from '../mailserver/paths.js';
import type { Handler, TaskContext } from './registry.js';

const PAGE_SIZE_DEFAULT = 50;

async function allBans(ctx: TaskContext): Promise<BanInfo[]> {
  const load = async () => {
    const r = await ctx.shell.exec(['python3', '-c', BANS_PY], { timeoutMs: 120_000 });
    if (r.exitCode !== 0) throw new TaskError('COMMAND_FAILED', 'fail2ban is not running in the mailserver', { applied: 'no' });
    return groupBans(parseBanRows(r.stdout));
  };
  return (await ctx.cache.bans.get(load)) as BanInfo[];
}

export const bansList: Handler<'fail2ban.bans.list'> = async (ctx, params) => {
  const bans = filterBans(await allBans(ctx), params.filter ?? {});
  return paginate(bans, params.page ?? 1, params.pageSize ?? PAGE_SIZE_DEFAULT);
};

async function runtimeIgnores(ctx: TaskContext): Promise<Map<string, string[]>> {
  const byEntry = new Map<string, string[]>();
  for (const jail of await listJails(ctx.shell)) {
    for (const entry of parseIgnoreList(await f2b(ctx.shell, ['get', jail, 'ignoreip']))) {
      if (isLoopback(entry)) continue;
      byEntry.set(entry, [...(byEntry.get(entry) ?? []), jail]);
    }
  }
  return byEntry;
}

export const ignoresList: Handler<'fail2ban.ignores.list'> = async (ctx) => {
  const runtime = await runtimeIgnores(ctx);
  const config = await readFile(ctx.shell, PATHS.fail2banUserConfig);
  return {
    runtime: [...runtime].map(([ip, jails]) => ({ ip, jails: jails.sort() })).sort((a, b) => (a.ip < b.ip ? -1 : 1)),
    permanent: permanentIgnores(config),
  };
};

/** The permanent list lives in the config volume and in the image's runtime copy. */
async function changePermanent(ctx: TaskContext, change: (text: string) => string): Promise<void> {
  for (const [path, backup] of [[PATHS.fail2banUserConfig, true], [RUNTIME.fail2banUserJail, false]] as const) {
    await withRetry(async () => {
      const text = await readFile(ctx.shell, path);
      const next = change(text ?? '');
      // Unchanged, or nothing to write into a file that does not exist: leave it.
      if (next === (text ?? '')) return;
      await writeFileAtomic(ctx.shell, path, next, { backupKeep: ctx.config.backupKeep, now: ctx.now(), expect: text, backup, log: ctx.log });
    });
  }
}

export const unban: Handler<'fail2ban.unban'> = async (ctx, params) => {
  const { ip, mode } = params;
  const jails = await listJails(ctx.shell);
  // Lasting modes: the exception comes first, so the IP is not banned again right away.
  if (mode === 'permanent') await changePermanent(ctx, (t) => mergeIgnoreIp(t, [ip]));
  if (mode !== 'once') for (const jail of jails) await f2b(ctx.shell, ['set', jail, 'addignoreip', ip]);

  const targets = ip.includes('/')
    ? (await allBansFresh(ctx)).filter((b) => ipInside(b.ip, ip)).map((b) => ({ ip: b.ip, jails: b.jails.map((j) => j.jail) }))
    : [{ ip, jails: await jailsBanning(ctx.shell, ip) }];
  const unbannedFrom = new Set<string>();
  for (const t of targets) {
    for (const jail of t.jails) {
      await f2b(ctx.shell, ['set', jail, 'unbanip', t.ip]);
      unbannedFrom.add(jail);
    }
  }
  return { unbannedFrom: [...unbannedFrom].sort() };
};

async function allBansFresh(ctx: TaskContext): Promise<BanInfo[]> {
  ctx.cache.bans.invalidate();
  return allBans(ctx);
}

export const ignoreRemove: Handler<'fail2ban.ignore.remove'> = async (ctx, params) => {
  const { ip, scope } = params;
  if (scope === 'permanent') {
    const config = await readFile(ctx.shell, PATHS.fail2banUserConfig);
    if (!permanentIgnores(config).includes(ip)) throw new TaskError('NOT_FOUND', 'The address is not in the permanent list');
    await changePermanent(ctx, (t) => removeIgnoreIp(t, ip));
  }
  const runtime = await runtimeIgnores(ctx);
  const jails = runtime.get(ip) ?? [];
  if (scope === 'runtime' && jails.length === 0) throw new TaskError('NOT_FOUND', 'The address is not ignored at runtime');
  for (const jail of jails) await f2b(ctx.shell, ['set', jail, 'delignoreip', ip]);
  return {};
};

/* ------------------------------------------------------------------ thresholds (since 1.2.0) */

/** A file name fail2ban would read from jail.d; anything else never reaches `cat`. */
const JAIL_FILE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}\.(conf|local)$/;

interface Layer {
  text: string | null;
  /** The user configuration in the config volume, standing where the image puts its copy. */
  user: boolean;
}

/**
 * The jail files in the order fail2ban reads them (jail.conf, jail.d/*.conf, jail.local,
 * jail.d/*.local, each directory sorted; a later value wins). The run-time copy
 * user-jail.local is replaced by its source, fail2ban-jail.cf: that is what the
 * configuration says, and what applies from the next time the container is created.
 */
async function jailLayers(ctx: TaskContext): Promise<Layer[]> {
  const listed = await ctx.shell.exec(['ls', '-1', RUNTIME.fail2banJailDir]);
  const names = listed.exitCode === 0 ? listed.stdout.split('\n').map((n) => n.trim()).filter((n) => JAIL_FILE.test(n)) : [];
  const userCopy = basename(RUNTIME.fail2banUserJail);
  const locals = [...new Set([...names.filter((n) => n.endsWith('.local')), userCopy])].sort();
  const read = async (path: string, user = false): Promise<Layer> => ({ text: await readFile(ctx.shell, path), user });
  const layers = [await read(RUNTIME.fail2banJailConf)];
  for (const n of names.filter((x) => x.endsWith('.conf')).sort()) layers.push(await read(`${RUNTIME.fail2banJailDir}/${n}`));
  layers.push(await read(RUNTIME.fail2banJailLocal));
  for (const n of locals) layers.push(n === userCopy ? await read(PATHS.fail2banUserConfig, true) : await read(`${RUNTIME.fail2banJailDir}/${n}`));
  return layers;
}

function fold(layers: Layer[], section: string): Partial<Fail2banThresholds> {
  return layers.reduce<Partial<Fail2banThresholds>>((acc, l) => ({ ...acc, ...readSectionThresholds(l.text, section) }), {});
}

function complete(values: Partial<Fail2banThresholds>): Fail2banThresholds {
  const { maxRetry, findTimeSeconds, banTimeSeconds } = values;
  if (maxRetry === undefined || findTimeSeconds === undefined || banTimeSeconds === undefined) {
    throw new TaskError('COMMAND_FAILED', "Could not read the image's fail2ban defaults from jail.conf and jail.local", { applied: 'no' });
  }
  return { maxRetry, findTimeSeconds, banTimeSeconds };
}

async function inForce(ctx: TaskContext, jail: string): Promise<Fail2banThresholds> {
  const out: Partial<Fail2banThresholds> = {};
  for (const t of THRESHOLDS) {
    const text = (await f2b(ctx.shell, ['get', jail, t.option])).trim();
    if (!/^-?\d{1,12}$/.test(text)) throw new TaskError('COMMAND_FAILED', `fail2ban gave no readable ${t.option} for jail ${jail}`, { applied: 'no' });
    out[t.field] = Number(text);
  }
  return out as Fail2banThresholds;
}

/** COMMAND_FAILED (applied: 'no') when fail2ban does not answer: the jails come first. */
async function readSettings(ctx: TaskContext): Promise<Fail2banSettings> {
  const jails = [...(await listJails(ctx.shell))].sort();
  const layers = await jailLayers(ctx);
  const userText = layers.find((l) => l.user)?.text ?? null;
  const image = complete(fold(layers.filter((l) => !l.user), 'DEFAULT'));
  const common: Fail2banThresholds = { ...image, ...readThresholds(userText) };
  const owned = layers.map((l) => ownThresholdKeys(l.text));
  const result: JailThresholds[] = [];
  for (const jail of jails) {
    const ownSet = new Set<ThresholdKey>(owned.flatMap((m) => m.get(jail) ?? []));
    const own = THRESHOLDS.filter((t) => ownSet.has(t.key)).map((t) => t.key);
    const configured = fold(layers, jail);
    const now = await inForce(ctx, jail);
    const inSync = THRESHOLDS.every(({ key, field }) => {
      const expected = own.includes(key) ? configured[field] : common[field];
      return expected === undefined || now[field] === expected;
    });
    result.push({ jail, ...now, own, inSync });
  }
  return { common, image, customized: hasThresholdKeys(userText), jails: result };
}

export const settingsGet: Handler<'fail2ban.settings.get'> = async (ctx) => readSettings(ctx);

/**
 * set and reset: read everything first (fail2ban down → nothing written), write the user
 * configuration and its run-time copy with backup, then the values per jail at run time
 * for every key the jail does not set itself. No reload: bans and run-time exceptions stay.
 */
async function changeThresholds(
  ctx: TaskContext,
  task: string,
  edit: (text: string) => string,
  values: (before: Fail2banSettings) => Fail2banThresholds,
): Promise<Fail2banSettings> {
  const before = await readSettings(ctx);
  await changePermanent(ctx, (text) => {
    const next = edit(text);
    return next === text ? text : terminated(next);
  });
  const target = values(before);
  const notApplied: string[] = [];
  try {
    for (const j of before.jails) {
      for (const t of THRESHOLDS) {
        if (j.own.includes(t.key)) continue;
        const r = await ctx.shell.exec(['fail2ban-client', 'set', j.jail, t.option, String(target[t.field])], { timeoutMs: 60_000 });
        if (r.exitCode !== 0) notApplied.push(`${j.jail} ${t.option}`);
      }
    }
    const after = await readSettings(ctx);
    ctx.log.audit('fail2ban thresholds changed', { task, reqId: ctx.reqId, before: before.common, after: after.common, notApplied });
    return after;
  } catch (err) {
    if (isTaskError(err) && err.code === 'COMMAND_FAILED') {
      ctx.log.audit('fail2ban thresholds changed', { task, reqId: ctx.reqId, before: before.common, after: target, notApplied, readBack: 'failed' });
      throw new TaskError(
        'COMMAND_FAILED',
        'The configuration is written, but fail2ban did not answer afterwards; the values apply from the next time the mailserver container is created',
        { applied: 'unknown' },
      );
    }
    throw err;
  }
}

export const settingsSet: Handler<'fail2ban.settings.set'> = async (ctx, params) => {
  const t: Fail2banThresholds = { maxRetry: params.maxRetry, findTimeSeconds: params.findTimeSeconds, banTimeSeconds: params.banTimeSeconds };
  return changeThresholds(ctx, 'fail2ban.settings.set', (text) => mergeThresholds(text, t), () => t);
};

export const settingsReset: Handler<'fail2ban.settings.reset'> = async (ctx) =>
  changeThresholds(ctx, 'fail2ban.settings.reset', removeThresholds, (before) => before.image);
