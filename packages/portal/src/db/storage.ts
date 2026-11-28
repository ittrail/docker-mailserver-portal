import { normalize } from '@mailadmin/contract';
import type { Db } from './db.js';

/** The storage budget of a domain. No row: the domain has none. */
export interface DomainBudget {
  domain: string;
  budgetBytes: number;
  setAt: string;
  setBy: string;
}

function row(r: Record<string, unknown>): DomainBudget {
  return { domain: String(r.domain), budgetBytes: Number(r.budget_bytes), setAt: String(r.set_at), setBy: String(r.set_by) };
}

export function getBudget(db: Db, domain: string): DomainBudget | null {
  const r = db.prepare('SELECT domain, budget_bytes, set_at, set_by FROM domain_storage WHERE domain = ?').get(normalize(domain));
  return r ? row(r as Record<string, unknown>) : null;
}

/** Sets the budget, or with null clears it. */
export function setBudget(db: Db, domain: string, budgetBytes: number | null, by: string, now: Date): void {
  const d = normalize(domain);
  if (budgetBytes === null) {
    db.prepare('DELETE FROM domain_storage WHERE domain = ?').run(d);
    return;
  }
  db.prepare(
    `INSERT INTO domain_storage (domain, budget_bytes, set_at, set_by) VALUES (?, ?, ?, ?)
     ON CONFLICT (domain) DO UPDATE SET budget_bytes = excluded.budget_bytes, set_at = excluded.set_at, set_by = excluded.set_by`,
  ).run(d, budgetBytes, now.toISOString(), normalize(by));
}

/** Every budget, by domain, sorted by domain. */
export function listBudgets(db: Db): Map<string, DomainBudget> {
  const rows = db.prepare('SELECT domain, budget_bytes, set_at, set_by FROM domain_storage ORDER BY domain').all() as Array<Record<string, unknown>>;
  return new Map(rows.map((r) => [String(r.domain), row(r)]));
}
