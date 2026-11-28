/**
 * Every secret a test used or saw (new passwords, link tokens, session ids) is noted in
 * RESULTS_DIR/secrets-seen.txt, so the last security test can look for each one in the logs
 * of every container after the whole run. The browser suite writes to the same
 * file. Only this test volume holds it; it is removed with the stack.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ENV } from './env.js';

const FILE = path.join(ENV.resultsDir, 'secrets-seen.txt');

export function recordSecret(...values: string[]): void {
  const lines = values.filter((v) => v.length >= 8 && !v.includes('\n'));
  if (lines.length === 0) return;
  fs.mkdirSync(ENV.resultsDir, { recursive: true });
  fs.appendFileSync(FILE, lines.map((l) => `${l}\n`).join(''));
}

export function secretsSeen(): string[] {
  if (!fs.existsSync(FILE)) return [];
  return [...new Set(fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean))];
}

/** The token part of a portal link (`…/reset/<token>`, `…/recovery/confirm/<token>`). */
export function tokenOf(link: string): string {
  return new URL(link).pathname.split('/').pop() ?? '';
}
