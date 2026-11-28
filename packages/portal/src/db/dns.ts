import { normalize } from '@mailadmin/contract';
import type { Db } from './db.js';
import { dnsLight, type DnsLight, type DomainReport } from '../dns/check.js';

export type { DnsLight };

/** Keep the latest report of a domain (one row per domain). */
export function saveDnsReport(db: Db, report: DomainReport): void {
  db.prepare(
    `INSERT INTO dns_results (domain, checked_at, overall, report) VALUES (?, ?, ?, ?)
     ON CONFLICT (domain) DO UPDATE SET checked_at = excluded.checked_at, overall = excluded.overall, report = excluded.report`,
  ).run(normalize(report.domain), report.checkedAt, report.overall, JSON.stringify(report));
}

export function getDnsReport(db: Db, domain: string): DomainReport | null {
  const r = db.prepare('SELECT report FROM dns_results WHERE domain = ?').get(normalize(domain)) as { report: string } | undefined;
  return r ? (JSON.parse(r.report) as DomainReport) : null;
}

/**
 * The stored light of every checked domain: its state and the checks that failed, read
 * from the stored report (the `overall` column alone cannot tell "elsewhere" from "missing").
 */
export function dnsLights(db: Db): Map<string, DnsLight> {
  const rows = db.prepare('SELECT domain, report FROM dns_results').all() as Array<{ domain: string; report: string }>;
  const out = new Map<string, DnsLight>();
  for (const r of rows) {
    try {
      out.set(r.domain, dnsLight(JSON.parse(r.report) as DomainReport));
    } catch {
      // a row that does not parse is treated as never checked
    }
  }
  return out;
}
