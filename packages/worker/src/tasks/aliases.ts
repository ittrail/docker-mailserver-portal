import { domainVisibleTo, isCatchAll, isNewAddress, type AliasInfo } from '@mailadmin/contract';
import { TaskError } from '../http/errors.js';
import {
  classifyAliases, findAlias, lineWithTargetAdded, lineWithTargetRemoved, parseVirtual, serializeVirtual, withAliasLine, withNewAlias,
} from '../mailserver/aliases.js';
import { changeApplied, waitUntilApplied, type ApplyOptions } from '../mailserver/apply.js';
import { withRetry, writeFileAtomic } from '../mailserver/files.js';
import { PATHS } from '../mailserver/paths.js';
import { loadState, type MailState } from '../mailserver/state.js';
import type { Handler } from './registry.js';

export function classify(state: MailState): AliasInfo[] {
  return classifyAliases(state.virtualFile, new Set(state.active.keys()), new Set(state.deactivated.keys()), state.accountsFile);
}

export const aliasesList: Handler<'aliases.list'> = async (ctx, params) => {
  const state = await loadState(ctx.shell);
  return classify(state).filter((a) => domainVisibleTo(ctx.actor, a.domain) && (params.domain === undefined || a.domain === params.domain));
};

/** Aliases that list the address as a target; outside the actor's scope only as a count. */
export const aliasesPointingTo: Handler<'aliases.pointingTo'> = async (ctx, params) => {
  const state = await loadState(ctx.shell);
  const pointing = classify(state).filter((a) => a.targets.includes(params.address));
  const visible = pointing.filter((a) => domainVisibleTo(ctx.actor, a.domain));
  return { aliases: visible.map((a) => a.alias), outOfScopeCount: pointing.length - visible.length };
};

/**
 * Alias changes touch exactly one line of postfix-virtual.cf (or append one). Nothing is
 * added, sorted or cleaned up on the side.
 */
export function aliasWriteHandlers(apply: ApplyOptions) {
  async function commit(ctx: Parameters<Handler<'alias.addTarget'>>[0], change: (state: MailState) => string): Promise<MailState> {
    const { before, after } = await withRetry(async () => {
      const state = await loadState(ctx.shell);
      const next = change(state);
      await writeFileAtomic(ctx.shell, PATHS.virtual, next, { backupKeep: ctx.config.backupKeep, now: ctx.now(), expect: state.virtualText, log: ctx.log });
      return { before: state.virtualText, after: next };
    });
    await waitUntilApplied(() => changeApplied(ctx.shell, PATHS.virtual, before, after), apply);
    const state = await loadState(ctx.shell);
    // The result describes what was written, even if somebody changed the file again since.
    return { ...state, virtualText: after, virtualFile: parseVirtual(after) };
  }

  const addTarget: Handler<'alias.addTarget'> = async (ctx, params) => {
    const { alias, target } = params;
    const state = await commit(ctx, (s) => {
      const existing = findAlias(s.virtualFile, alias);
      if (existing) {
        if (existing.targets.includes(target)) throw new TaskError('CONFLICT', 'The target is already listed for this alias', { conflict: 'target' });
        return serializeVirtual(withAliasLine(s.virtualFile, alias, lineWithTargetAdded(existing, target)));
      }
      const onMailbox = s.active.has(alias) || s.deactivated.has(alias);
      if (!onMailbox && !isCatchAll(alias) && !isNewAddress(alias)) {
        throw new TaskError('INVALID_INPUT', "'alias' is not allowed for a new address (lower case letters, digits, '.', '_', '-')", { field: 'alias' });
      }
      return serializeVirtual(withNewAlias(s.virtualFile, alias, target));
    });
    return classify(state).find((a) => a.alias === alias)!;
  };

  const removeTarget: Handler<'alias.removeTarget'> = async (ctx, params) => {
    const { alias, target } = params;
    const state = await commit(ctx, (s) => {
      const existing = findAlias(s.virtualFile, alias);
      if (!existing) throw new TaskError('NOT_FOUND', 'No such alias');
      if (!existing.targets.includes(target)) throw new TaskError('NOT_FOUND', 'The alias does not list this target');
      return serializeVirtual(withAliasLine(s.virtualFile, alias, lineWithTargetRemoved(existing, target)));
    });
    return { alias: classify(state).find((a) => a.alias === alias) ?? null };
  };

  return { 'alias.addTarget': addTarget, 'alias.removeTarget': removeTarget };
}
