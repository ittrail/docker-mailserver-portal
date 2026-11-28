import { TaskError } from '../http/errors.js';

const HOUR_MS = 60 * 60 * 1000;

/**
 * Sliding-window delete breaker: at most `maxPerHour` mailbox deletions in
 * any 60 minutes. `check()` before a delete, `record()` only after it succeeded.
 * The window lives in memory: a restart of the worker resets it.
 */
export class DeleteBreaker {
  private readonly times: number[] = [];

  constructor(
    private readonly maxPerHour: number,
    private readonly now: () => number = Date.now,
  ) {}

  private prune(): void {
    const cutoff = this.now() - HOUR_MS;
    // A record exactly one hour old still counts; it drops out once it is older.
    while (this.times.length > 0 && this.times[0]! < cutoff) this.times.shift();
  }

  check(): void {
    this.prune();
    if (this.times.length >= this.maxPerHour) {
      throw new TaskError('LIMIT_EXCEEDED', `At most ${this.maxPerHour} mailbox deletions per hour`, { limit: this.maxPerHour });
    }
  }

  record(): void {
    this.prune();
    this.times.push(this.now());
  }
}
