import type { SigningStatus } from '@mailadmin/contract';
import type { QuotaConfig } from '../mailserver/quota.js';

/**
 * Short-lived read caches (quota sizes 5 min, fail2ban bans 30 s, signing status 5 min,
 * quota configuration 5 min).
 * Every write task drops the first two, so a list read after a change never shows the old
 * state; no task changes the certificate.
 */
export class TtlCache<T> {
  private value: { at: number; data: T } | null = null;
  private inflight: Promise<T> | null = null;
  private generation = 0;

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  async get(load: () => Promise<T>): Promise<T> {
    if (this.value && this.now() - this.value.at < this.ttlMs) return this.value.data;
    if (this.inflight) return this.inflight;
    const gen = this.generation;
    const p = load().then(
      (data) => {
        // A result loaded across an invalidation is handed out once but not kept.
        if (gen === this.generation) this.value = { at: this.now(), data };
        return data;
      },
    ).finally(() => {
      if (this.inflight === p) this.inflight = null;
    });
    this.inflight = p;
    return p;
  }

  invalidate(): void {
    this.generation++;
    this.value = null;
    this.inflight = null;
  }
}

export const QUOTA_TTL_MS = 5 * 60 * 1000;
export const BANS_TTL_MS = 30 * 1000;
export const SIGNING_TTL_MS = 300 * 1000;

export class Caches {
  readonly quota: TtlCache<unknown>;
  readonly bans: TtlCache<unknown>;
  /** The signing part of status.get. Kept across writes: no task changes the certificate. */
  readonly signing: TtlCache<SigningStatus>;
  /** Whether quotas are on and the default (status.get, reading tasks). Kept across writes: no task changes it. */
  readonly quotaConfig: TtlCache<QuotaConfig>;

  constructor(now: () => number = Date.now) {
    this.quota = new TtlCache(QUOTA_TTL_MS, now);
    this.bans = new TtlCache(BANS_TTL_MS, now);
    this.signing = new TtlCache(SIGNING_TTL_MS, now);
    this.quotaConfig = new TtlCache(SIGNING_TTL_MS, now);
  }

  /** Drops what a write can change (quota, bans); not the signing status or the quota configuration. */
  invalidate(): void {
    this.quota.invalidate();
    this.bans.invalidate();
  }
}
