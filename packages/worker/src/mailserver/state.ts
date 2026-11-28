/**
 * The mailserver's account and alias state, read fresh on every call: the accounts
 * file, the worker's deactivated store and the virtual file.
 */
import { accounts, parseAccounts, type AccountLine, type AccountsFile } from './accounts.js';
import { parseVirtual, type VirtualFile } from './aliases.js';
import { readFile } from './files.js';
import { PATHS } from './paths.js';
import type { MailserverShell } from './shell.js';

export interface MailState {
  accountsText: string | null;
  accountsFile: AccountsFile;
  deactivatedText: string | null;
  deactivatedFile: AccountsFile;
  virtualText: string | null;
  virtualFile: VirtualFile;
  /** Active mailboxes by normalized address (first line wins). */
  active: Map<string, AccountLine>;
  /** Deactivated mailboxes; an address that is also active counts as active only. */
  deactivated: Map<string, AccountLine>;
}

function byAddress(file: AccountsFile): Map<string, AccountLine> {
  const map = new Map<string, AccountLine>();
  for (const a of accounts(file)) if (!map.has(a.address)) map.set(a.address, a);
  return map;
}

export async function loadState(shell: MailserverShell): Promise<MailState> {
  const [accountsText, deactivatedText, virtualText] = await Promise.all([
    readFile(shell, PATHS.accounts),
    readFile(shell, PATHS.deactivated),
    readFile(shell, PATHS.virtual),
  ]);
  const accountsFile = parseAccounts(accountsText ?? '');
  const deactivatedFile = parseAccounts(deactivatedText ?? '');
  const active = byAddress(accountsFile);
  const deactivated = byAddress(deactivatedFile);
  for (const address of active.keys()) deactivated.delete(address);
  return { accountsText, accountsFile, deactivatedText, deactivatedFile, virtualText, virtualFile: parseVirtual(virtualText ?? ''), active, deactivated };
}
