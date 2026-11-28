import { readFileSync } from 'node:fs';
import path from 'node:path';
import { isValidPasswordShape, normalize } from '@mailadmin/contract';

/** The built-in list (assets/common-passwords.txt), read once. */
const LIST_FILE = path.resolve(__dirname, '../../../assets/common-passwords.txt');
let common: Set<string> | undefined;

function list(): Set<string> {
  if (!common) {
    common = new Set(
      readFileSync(LIST_FILE, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l !== '' && !l.startsWith('#'))
        .map((l) => l.toLowerCase()),
    );
  }
  return common;
}

export function commonPasswordCount(): number {
  return list().size;
}

export type PasswordCheck = { ok: true } | { ok: false; reason: 'shape' | 'is_address' | 'common' };

/**
 * The rules for a new password: 12–128 printable ASCII characters, no space
 * at either edge, not the address or its local part (any case), not on the list of the
 * most common passwords (any case). No composition rules.
 */
export function checkNewPassword(password: string, address: string): PasswordCheck {
  if (!isValidPasswordShape(password)) return { ok: false, reason: 'shape' };
  const p = password.toLowerCase();
  const a = normalize(address);
  const local = a.split('@')[0] ?? '';
  if (p === a || p === local) return { ok: false, reason: 'is_address' };
  if (list().has(p)) return { ok: false, reason: 'common' };
  return { ok: true };
}
