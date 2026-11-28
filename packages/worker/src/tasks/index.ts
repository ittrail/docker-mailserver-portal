import type { Handlers } from './registry.js';
import { statusGet } from './status.js';
import { domainsList } from './domains.js';
import { mailboxGet, mailboxVerifyPassword, mailboxesList } from './mailboxes.js';
import { aliasWriteHandlers, aliasesList, aliasesPointingTo } from './aliases.js';
import { mailboxWriteHandlers } from './mailbox-writes.js';
import { bansList, ignoreRemove, ignoresList, settingsGet, settingsReset, settingsSet, unban } from './fail2ban.js';
import { dkimActivatePending, dkimCreatePending, dkimDiscardPending, dkimGet } from './dkim.js';
import { profileSign } from './profile.js';

export interface HandlerOptions {
  /** How long a write waits for the mailserver to apply it (default 60 s). */
  applyTimeoutMs?: number;
  applyIntervalMs?: number;
  /** How long the quota read-back lets other mailboxes' limits settle (default 10 s). */
  applySettleMs?: number;
  /** A rollback's waits end this long after the task's first write (default 65 s). */
  applyRollbackMs?: number;
}

export function createHandlers(options: HandlerOptions = {}): Handlers {
  const apply = {
    timeoutMs: options.applyTimeoutMs,
    intervalMs: options.applyIntervalMs,
    settleMs: options.applySettleMs,
    rollbackMs: options.applyRollbackMs,
  };
  const mailboxWrites = mailboxWriteHandlers(apply);
  return {
    ...mailboxWrites,
    ...aliasWriteHandlers(apply),
    'status.get': statusGet,
    'domains.list': domainsList,
    'mailboxes.list': mailboxesList,
    'mailbox.get': mailboxGet,
    'mailbox.verifyPassword': mailboxVerifyPassword,
    'aliases.list': aliasesList,
    'aliases.pointingTo': aliasesPointingTo,
    'dkim.get': dkimGet,
    'dkim.createPending': dkimCreatePending,
    'dkim.discardPending': dkimDiscardPending,
    'dkim.activatePending': dkimActivatePending,
    'fail2ban.bans.list': bansList,
    'fail2ban.ignores.list': ignoresList,
    'fail2ban.unban': unban,
    'fail2ban.ignore.remove': ignoreRemove,
    'fail2ban.settings.get': settingsGet,
    'fail2ban.settings.set': settingsSet,
    'fail2ban.settings.reset': settingsReset,
    'profile.sign': profileSign,
  };
}
