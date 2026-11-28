/**
 * Background jobs:
 * - once a UTC day, from DNS_CHECK_HOUR_UTC on, the DNS check of every domain (mailserver
 *   and portal-only) as the system actor; one domain failing does not stop the others;
 * - every hour, the cleanup: expired sessions, links that expired a day ago, rate-limit
 *   hits past the longest window, audit entries past AUDIT_RETENTION_DAYS.
 * A failing job logs and the process goes on. The timer never keeps the process alive.
 */
import { SYSTEM_ACTOR } from '../auth/actor.js';
import { listDomains } from '../db/domains.js';
import { pruneAudit } from '../db/audit.js';
import { pruneLinks } from '../policy/links.js';
import { pruneRateHits } from '../policy/ratelimit.js';
import { runDnsCheck } from '../flows/domains.js';
import { WorkerCallError } from '../worker/client.js';
import type { FlowDeps } from '../flows/common.js';

export interface CleanupResult {
  sessions: number;
  links: number;
  rateHits: number;
  audit: number;
}

function codeOf(err: unknown): string {
  return err instanceof WorkerCallError ? err.code : err instanceof Error ? err.name : 'unknown';
}

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;
  private lastDaily: string | null = null;
  private lastHourly: string | null = null;
  private running: Promise<void> | null = null;

  constructor(
    private readonly d: FlowDeps,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  start(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
    void this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Run whatever is due. Never throws; a second tick while one runs waits for it. */
  async tick(now: Date = this.clock()): Promise<void> {
    if (this.running) await this.running;
    this.running = this.runDue(now).finally(() => {
      this.running = null;
    });
    await this.running;
  }

  private async runDue(now: Date): Promise<void> {
    const hour = now.toISOString().slice(0, 13);
    if (this.lastHourly !== hour) {
      this.lastHourly = hour;
      try {
        const r = this.cleanup(now);
        this.d.log.info('cleanup done', { ...r });
      } catch (err) {
        this.d.log.error('cleanup failed', { error: err });
      }
    }
    const day = now.toISOString().slice(0, 10);
    if (this.lastDaily !== day && now.getUTCHours() >= this.d.config.dnsCheckHourUtc) {
      this.lastDaily = day;
      try {
        const r = await this.dailyDnsCheck(now);
        this.d.log.info('daily dns check done', { checked: r.checked.length, failed: r.failed.length });
      } catch (err) {
        this.d.log.error('daily dns check failed', { errorCode: codeOf(err) });
      }
    }
  }

  /** Every domain the mailserver or the portal knows, one by one. */
  async dailyDnsCheck(now: Date): Promise<{ checked: string[]; failed: string[] }> {
    const fromWorker = (await this.d.worker.call('domains.list', SYSTEM_ACTOR, {}, 'daily-dns')).map((i) => i.name);
    const names = [...new Set([...fromWorker, ...listDomains(this.d.db).map((p) => p.name)])].sort();
    const checked: string[] = [];
    const failed: string[] = [];
    for (const domain of names) {
      try {
        await runDnsCheck(this.d, SYSTEM_ACTOR, domain, now, 'daily-dns');
        checked.push(domain);
      } catch (err) {
        failed.push(domain);
        this.d.log.warn('dns check failed', { domain, errorCode: codeOf(err) });
      }
    }
    return { checked, failed };
  }

  cleanup(now: Date): CleanupResult {
    const c = this.d.config;
    const longest = Math.max(c.rlPasswordWindowSeconds, c.rlLinkWindowSeconds, c.setupWindowSeconds);
    return {
      sessions: this.d.sessions.pruneExpired(now),
      links: pruneLinks(this.d.db, now),
      rateHits: pruneRateHits(this.d.db, now, longest),
      audit: pruneAudit(this.d.db, now, c.auditRetentionDays),
    };
  }
}
