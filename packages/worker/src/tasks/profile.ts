import { isTaskError } from '../http/errors.js';
import { signProfile } from '../mailserver/certificate.js';
import type { Handler } from './registry.js';

/** Changes nothing on the mailserver, so it runs in read-only mode too (contract 1.2.0). */
export const profileSign: Handler<'profile.sign'> = async (ctx, params) => {
  try {
    const signed = await signProfile(ctx.shell, params.profile, ctx.now());
    ctx.log.info('profile signed', { reqId: ctx.reqId, bytes: Buffer.byteLength(params.profile, 'utf8') });
    return { signed };
  } catch (err) {
    if (isTaskError(err) && err.code === 'CONFLICT') ctx.log.warn('profile not signed', { reqId: ctx.reqId, reason: err.details?.reason });
    throw err;
  }
};
