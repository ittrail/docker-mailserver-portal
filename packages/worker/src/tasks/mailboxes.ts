import { domainOf, domainVisibleTo, type MailboxInfo } from '@mailadmin/contract';
import { TaskError } from '../http/errors.js';
import { hashOf } from '../mailserver/accounts.js';
import { verifyPassword } from '../mailserver/password.js';
import { loadState } from '../mailserver/state.js';
import { byAddress, mailboxInfo, sizes } from './common.js';
import { quotaView } from './quota.js';
import type { Handler } from './registry.js';

export const mailboxesList: Handler<'mailboxes.list'> = async (ctx, params) => {
  const state = await loadState(ctx.shell);
  const [quota, view] = await Promise.all([sizes(ctx, state), quotaView(ctx)]);
  const wanted = (address: string) => {
    const d = domainOf(address);
    return domainVisibleTo(ctx.actor, d) && (params.domain === undefined || d === params.domain);
  };
  const out: MailboxInfo[] = [];
  for (const a of state.active.keys()) if (wanted(a)) out.push(mailboxInfo(a, 'active', quota, state.virtualFile, view));
  for (const a of state.deactivated.keys()) if (wanted(a)) out.push(mailboxInfo(a, 'deactivated', quota, state.virtualFile, view));
  return out.sort(byAddress);
};

/**
 * Same work for a wrong password, an unknown address and a deactivated mailbox: the
 * state files are read either way and exactly one hash is computed.
 */
export const mailboxVerifyPassword: Handler<'mailbox.verifyPassword'> = async (ctx, params) => {
  const state = await loadState(ctx.shell);
  const line = state.active.get(params.address);
  const matches = verifyPassword(params.password, line ? hashOf(line) : null, ctx.log);
  return { valid: line !== undefined && matches };
};

export const mailboxGet: Handler<'mailbox.get'> = async (ctx, params) => {
  const state = await loadState(ctx.shell);
  if (state.active.has(params.address)) {
    const [quota, view] = await Promise.all([sizes(ctx, state), quotaView(ctx)]);
    return mailboxInfo(params.address, 'active', quota, state.virtualFile, view);
  }
  if (state.deactivated.has(params.address)) return mailboxInfo(params.address, 'deactivated', new Map(), state.virtualFile, await quotaView(ctx));
  throw new TaskError('NOT_FOUND', 'No such mailbox');
};
