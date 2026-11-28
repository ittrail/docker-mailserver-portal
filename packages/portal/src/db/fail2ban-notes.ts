import type { Db } from './db.js';

/** Why an IP or network is a permanent fail2ban exception: who, when, the note. */
export interface IgnoreNote {
  note: string;
  by: string;
  at: string;
}

export function setIgnoreNote(db: Db, ip: string, note: string, by: string, now: Date): void {
  db.prepare(
    `INSERT INTO fail2ban_notes (ip, note, by, at) VALUES (?, ?, ?, ?)
     ON CONFLICT (ip) DO UPDATE SET note = excluded.note, by = excluded.by, at = excluded.at`,
  ).run(ip, note, by, now.toISOString());
}

export function ignoreNotes(db: Db): Map<string, IgnoreNote> {
  const rows = db.prepare('SELECT ip, note, by, at FROM fail2ban_notes').all() as Array<{ ip: string; note: string; by: string; at: string }>;
  return new Map(rows.map((r) => [r.ip, { note: r.note, by: r.by, at: r.at }]));
}

export function removeIgnoreNote(db: Db, ip: string): void {
  db.prepare('DELETE FROM fail2ban_notes WHERE ip = ?').run(ip);
}
