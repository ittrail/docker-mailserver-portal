/**
 * v0.3: a portal's database carried into one-off containers of this project that take the
 * portal's place (security/84-db-way-back, security/89-switch-off). The profile v03 portals
 * keep their database in a tmpfs, so a restart starts them afresh; these helpers copy the
 * database out of a running portal and start another image, or the same image with changed
 * settings, on the same addresses and names with that database in an anonymous /data volume.
 */
import assert from 'node:assert/strict';
import { createContainer, exec, inspect, putArchive } from './docker.js';
import { tar } from './tar.js';

/** Waits until `base`/healthz answers 2xx. */
export async function healthy(base: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(5000) });
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`${base} did not answer /healthz within ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** The database of a running portal, consistent (VACUUM INTO a file in its /tmp), as bytes. */
export async function copyDatabase(container: string): Promise<Buffer> {
  const script = [
    "const { DatabaseSync } = require('node:sqlite'); const fs = require('node:fs');",
    "const p = '/tmp/wayback-copy.sqlite'; fs.rmSync(p, { force: true });",
    "const db = new DatabaseSync((process.env.DATA_DIR || '/data') + '/mailadmin.sqlite'); db.exec(`VACUUM INTO '${p}'`); db.close();",
    "process.stdout.write(fs.readFileSync(p).toString('base64')); fs.rmSync(p);",
  ].join(' ');
  const r = await exec(container, ['node', '-e', script], { user: '1000' });
  assert.equal(r.exitCode, 0, `copying the database of ${container}: ${r.stderr.toString()}`);
  return Buffer.from(r.stdout.toString().trim(), 'base64');
}

/** Unpacked into /data (the anonymous volume, writable although the root file system is read-only). */
export function dataTar(db: Buffer): Buffer {
  return tar([{ name: 'mailadmin.sqlite', data: db, uid: 1000, gid: 1000, mode: 0o600 }]);
}

export interface InPlaceOptions {
  /** false: no network at all (the container only has to start or refuse to). Default true. */
  network?: boolean;
  /** Settings to set or replace in the copied environment, by name. */
  env?: Record<string, string>;
}

/**
 * A container `name` in the place of `source`: its configuration, networks, addresses and
 * names, but `image`, an anonymous /data volume instead of the tmpfs (the image declares
 * VOLUME /data) holding `db`, and no restart. Stop `source` before starting it.
 */
export async function inPlaceOf(source: string, name: string, image: string, db: Buffer, opts: InPlaceOptions = {}): Promise<void> {
  const network = opts.network ?? true;
  const info = await inspect(source);
  assert.ok(info, source);
  const nets = info.NetworkSettings.Networks as Record<string, { IPAMConfig?: { IPv4Address?: string } | null; IPAddress?: string; Aliases?: string[] | null }>;
  const tmpfs = { ...((info.HostConfig.Tmpfs ?? {}) as Record<string, string>) };
  delete tmpfs['/data'];
  const endpoints = Object.fromEntries(
    Object.entries(nets).map(([n, v]) => [n, { IPAMConfig: { IPv4Address: v.IPAMConfig?.IPv4Address || v.IPAddress }, Aliases: (v.Aliases ?? []).filter((a) => !/^[0-9a-f]{12}$/.test(a)) }]),
  );
  const changed = opts.env ?? {};
  const env = ((info.Config.Env ?? []) as string[]).filter((e) => !Object.hasOwn(changed, e.split('=')[0]!));
  env.push(...Object.entries(changed).map(([k, v]) => `${k}=${v}`));
  await createContainer(name, {
    ...info.Config,
    Image: image,
    Env: env,
    Hostname: undefined,
    HostConfig: { ...info.HostConfig, Tmpfs: tmpfs, NetworkMode: network ? Object.keys(nets)[0] : 'none', PortBindings: {}, Links: null, RestartPolicy: { Name: 'no' }, AutoRemove: false },
    NetworkingConfig: network ? { EndpointsConfig: endpoints } : undefined,
  });
  await putArchive(name, '/data', dataTar(db));
}
