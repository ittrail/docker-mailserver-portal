/**
 * DKIM renewal: create a pending key, discard it, switch to it. The switch
 * checks the pending key's DNS record at the moment of the request and asks the worker
 * only when it is green.
 */
import type { DkimState } from '@mailadmin/contract';
import { checkDkimKey, type CheckResult } from '../dns/check.js';
import { WorkerCallError } from '../worker/client.js';
import { assertScope, audited, type AdminWho, type FlowDeps } from './common.js';

/** Strings of at most `size` characters, as a DNS TXT record carries a long value. */
export function splitTxtValue(value: string, size = 255): string[] {
  const out: string[] = [];
  for (let i = 0; i < value.length; i += size) out.push(value.slice(i, i + size));
  return out;
}

/** `"…" "…"`: the split form many DNS interfaces want. */
export function quotedForm(value: string, size = 255): string {
  return splitTxtValue(value, size)
    .map((s) => `"${s}"`)
    .join(' ');
}

/** The value of a quoted form, joined back (zone-file brackets and line breaks allowed). */
export function joinQuoted(text: string): string {
  return [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, '$1')).join('');
}

export const RETIRED_KEEP_DAYS = 7;

/** From when the DNS record of a retired key may be removed. */
export function removableFrom(retiredAt: string): Date {
  return new Date(Date.parse(retiredAt) + RETIRED_KEEP_DAYS * 86400_000);
}

export async function createPendingKey(d: FlowDeps, who: AdminWho, domain: string): Promise<DkimState> {
  return audited(
    d,
    who,
    'dkim.create_pending',
    domain,
    () => {
      assertScope(who, 'dkim.createPending', { domain });
      return d.worker.call('dkim.createPending', who.actor, { domain }, who.reqId);
    },
    { domain, detail: (s) => s.pending?.selector ?? null },
  );
}

export async function discardPendingKey(d: FlowDeps, who: AdminWho, domain: string): Promise<DkimState> {
  return audited(
    d,
    who,
    'dkim.discard_pending',
    domain,
    () => {
      assertScope(who, 'dkim.discardPending', { domain });
      return d.worker.call('dkim.discardPending', who.actor, { domain }, who.reqId);
    },
    { domain },
  );
}

export type SwitchOutcome =
  | { kind: 'switched'; state: DkimState }
  | { kind: 'dns_not_green'; check: CheckResult }
  | { kind: 'rolled_back' }
  | { kind: 'no_pending' };

export async function switchKey(d: FlowDeps, who: AdminWho, domain: string): Promise<SwitchOutcome> {
  return audited(
    d,
    who,
    'dkim.switch',
    domain,
    async (): Promise<SwitchOutcome> => {
      assertScope(who, 'dkim.activatePending', { domain });
      const state = await d.worker.call('dkim.get', who.actor, { domain }, who.reqId);
      if (!state.pending) return { kind: 'no_pending' };
      const check = await checkDkimKey(domain, state.pending, d.dns, d.config);
      if (check.level !== 'green') return { kind: 'dns_not_green', check };
      try {
        return { kind: 'switched', state: await d.worker.call('dkim.activatePending', who.actor, { domain }, who.reqId) };
      } catch (err) {
        if (err instanceof WorkerCallError && err.code === 'COMMAND_FAILED' && err.details?.rolledBack === true) return { kind: 'rolled_back' };
        throw err;
      }
    },
    {
      domain,
      detail: (o) => (o.kind === 'dns_not_green' ? `dns_not_green:${o.check.reason}` : o.kind),
      outcome: (o) => (o.kind === 'switched' ? 'ok' : o.kind === 'rolled_back' ? 'failed' : 'refused'),
    },
  );
}
