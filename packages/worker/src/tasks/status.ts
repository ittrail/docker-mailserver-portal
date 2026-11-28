import type { MailserverQuota, SigningStatus } from '@mailadmin/contract';
import type { Handler, TaskContext } from './registry.js';
import { SIGNING_UNAVAILABLE, signingStatus } from '../mailserver/certificate.js';
import { readQuotaConfig } from '../mailserver/quota.js';
import { VERSION } from '../version.js';

/**
 * The signing part is cached for 300 s (contract: "may be up to five minutes old"). A
 * mailserver that is not running is answered without asking and without caching, so the
 * first status after a start is fresh.
 */
async function signing(ctx: TaskContext, running: boolean): Promise<SigningStatus> {
  if (!running) return { ...SIGNING_UNAVAILABLE };
  try {
    return { ...(await ctx.cache.signing.get(() => signingStatus(ctx.shell, ctx.now()))) };
  } catch {
    return { ...SIGNING_UNAVAILABLE };
  }
}

/** Like the signing part: 300 s cache, no exec and no caching while the mailserver is not running. */
async function quota(ctx: TaskContext, running: boolean): Promise<MailserverQuota> {
  if (!running) return { enabled: null, defaultBytes: null };
  try {
    const c = await ctx.cache.quotaConfig.get(() => readQuotaConfig(ctx.shell));
    return { enabled: c.enabled, defaultBytes: c.defaultBytes };
  } catch {
    return { enabled: null, defaultBytes: null };
  }
}

/** Never throws for an unavailable mailserver or certificate: that is what it reports. */
export const statusGet: Handler<'status.get'> = async (ctx) => {
  const st = await ctx.shell.status();
  return {
    worker: {
      version: VERSION,
      readOnly: ctx.config.readOnly,
      maxDeletesPerHour: ctx.config.maxDeletesPerHour,
      trashRetentionDays: ctx.config.trashRetentionDays,
    },
    mailserver: {
      container: ctx.config.container,
      reachable: st.reachable,
      running: st.running,
      version: st.running ? (st.version ?? null) : null,
      signing: await signing(ctx, st.running),
      quota: await quota(ctx, st.running),
    },
  };
};
