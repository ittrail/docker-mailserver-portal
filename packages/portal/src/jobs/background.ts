import type { Logger } from '../log.js';

/**
 * Work that runs after the response (the lookup and mail of "forgot password", notices).
 * A failure is logged, never thrown; `idle()` lets tests and shutdown wait for it.
 */
export class Background {
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly log: Logger) {}

  run(task: string, fn: () => Promise<unknown>): void {
    const p: Promise<void> = Promise.resolve()
      .then(fn)
      .then(
        () => undefined,
        (err: unknown) => this.log.error('background task failed', { task, error: err }),
      )
      .finally(() => this.pending.delete(p));
    this.pending.add(p);
  }

  get size(): number {
    return this.pending.size;
  }

  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }
}
