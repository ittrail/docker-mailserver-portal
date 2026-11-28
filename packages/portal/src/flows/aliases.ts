/**
 * Aliases: add and remove single targets. The scope check (domain,
 * catch-all, protected) comes before any call to the worker.
 */
import { domainOf, isAliasSource, isCatchAll, isNewAddress, isSafeAddress, normalize, type AliasInfo } from '@mailadmin/contract';
import { assertScope, audited, FlowError, type AdminWho, type FlowDeps } from './common.js';

export interface AliasInput {
  local: string;
  catchAll: boolean;
  target: string;
}

export function aliasAddress(domain: string, input: Pick<AliasInput, 'local' | 'catchAll'>): string {
  return input.catchAll ? `@${domain}` : `${normalize(input.local)}@${domain}`;
}

export async function addAliasTarget(d: FlowDeps, who: AdminWho, domain: string, input: AliasInput): Promise<AliasInfo> {
  const alias = aliasAddress(domain, input);
  const target = normalize(input.target);
  return audited(
    d,
    who,
    'alias.add_target',
    alias,
    async () => {
      if (!input.catchAll && (!normalize(input.local) || !isSafeAddress(alias))) throw new FlowError(400, 'local', 'local');
      assertScope(who, 'alias.addTarget', { alias });
      if (!isSafeAddress(target)) throw new FlowError(400, 'target', 'target');
      if (!input.catchAll) {
        const existing = await d.worker.call('aliases.list', who.actor, { domain }, who.reqId);
        const known = existing.some((a) => a.alias === alias);
        const mailbox = known ? true : await d.worker.call('mailbox.get', who.actor, { address: alias }, who.reqId).then(() => true, () => false);
        if (!known && !mailbox && !isNewAddress(alias)) throw new FlowError(400, 'local', 'local');
      }
      return d.worker.call('alias.addTarget', who.actor, { alias, target }, who.reqId);
    },
    { domain, detail: () => target },
  );
}

export async function removeAliasTarget(d: FlowDeps, who: AdminWho, domain: string, rawAlias: string, rawTarget: string): Promise<AliasInfo | null> {
  const alias = normalize(rawAlias);
  const target = normalize(rawTarget);
  return audited(
    d,
    who,
    'alias.remove_target',
    alias,
    async () => {
      if (!isAliasSource(alias) || domainOf(alias) !== domain) throw new FlowError(400, 'alias', 'alias');
      assertScope(who, 'alias.removeTarget', { alias });
      if (!isSafeAddress(target)) throw new FlowError(400, 'target', 'target');
      return (await d.worker.call('alias.removeTarget', who.actor, { alias, target }, who.reqId)).alias;
    },
    { domain, detail: () => target },
  );
}

/** Whether this admin may change this alias line. */
export function mayEditAlias(who: AdminWho, alias: string): boolean {
  if (who.actor.kind === 'server_admin') return true;
  return !isCatchAll(alias) && !who.actor.protectedAddresses.includes(alias);
}
